import type { FileDiffInfo, OpenCodeClient, VcsFileStatus } from "@opencode/client"
import { DEFAULT_CONTEXT, CONTEXT_LOOKAHEAD } from "./context.ts"

export interface ReviewTarget {
  serverID: string
  directory: string
  client: Pick<OpenCodeClient, "vcs" | "location" | "plugin">
  connected: boolean
}

export interface ReviewState {
  status: "loading" | "ready" | "unavailable" | "unsupported" | "disconnected" | "error"
  refreshing: boolean
  root?: string
  provider?: string
  files: readonly FileDiffInfo[]
  warnings: readonly string[]
  message?: string
}

/** Preserve row identity so polling does not remount unchanged, expanded diffs. */
export function stableFiles(previous: readonly FileDiffInfo[], next: readonly FileDiffInfo[]): readonly FileDiffInfo[] {
  const old = new Map(previous.map((file) => [file.file, file]))
  const rows = [...next].sort((a, b) => a.file.localeCompare(b.file, "en")).map((file) => {
    const saved = old.get(file.file)
    return saved && saved.patch === file.patch && saved.status === file.status &&
      saved.additions === file.additions && saved.deletions === file.deletions && saved.more === file.more ? saved : file
  })
  return rows.length === previous.length && rows.every((file, i) => file === previous[i]) ? previous : rows
}

/** Keep status-only files visible when the provider omits a patch or reaches its output limit. */
function completeFiles(status: readonly VcsFileStatus[], diffs: readonly FileDiffInfo[]) {
  const files = new Map(diffs.map((file) => [file.file, file]))
  for (const file of status) {
    if (!files.has(file.file)) files.set(file.file, { ...file, patch: "" })
  }
  return [...files.values()]
}

/** One cancellable refresh at a time; no filesystem access, provider registration, or Git commands. */
export class ReviewDataSource {
  #now: () => number
  #target?: ReviewTarget
  #generation = 0
  #started = 0
  #failures = 0
  #request?: { controller: AbortController; promise: Promise<void> }
  #listeners = new Set<(state: ReviewState) => void>()
  #state: ReviewState = {
    status: "loading", refreshing: false, files: [], warnings: [],
  }

  constructor(now: () => number = Date.now) { this.#now = now }

  get state() { return this.#state }

  /** Views must not act on cached rows during the routing turn before the next target is installed. */
  isWorkspace(serverID: string, directory: string) {
    return this.#target?.serverID === serverID && this.#target.directory === directory
  }

  /** Retry a transient read failure at most three times; manual refresh and new events remain available. */
  get canPoll() {
    return this.#state.status === "ready" || this.#state.status === "loading" ||
      (this.#state.status === "error" && this.#failures <= 3)
  }

  subscribe(listener: (state: ReviewState) => void) {
    this.#listeners.add(listener)
    listener(this.#state)
    return () => { this.#listeners.delete(listener) }
  }

  #publish(state: ReviewState) {
    this.#state = state
    for (const listener of this.#listeners) listener(state)
  }

  setTarget(target?: ReviewTarget) {
    const old = this.#target
    if (old?.serverID === target?.serverID && old?.directory === target?.directory &&
      old?.client === target?.client && old?.connected === target?.connected) return
    this.#generation++
    this.#request?.controller.abort()
    this.#request = undefined
    this.#target = target
    this.#started = this.#now()
    this.#failures = 0
    const sameWorkspace = old && target && old.serverID === target.serverID && old.directory === target.directory
    this.#publish({
      ...(sameWorkspace ? this.#state : { files: [], warnings: [] }),
      status: target?.connected ? "loading" : "disconnected",
      refreshing: false, message: undefined,
    })
    if (target?.connected) void this.refresh()
  }

  refresh(): Promise<void> {
    if (this.#request) return this.#request.promise
    const target = this.#target
    if (!target?.connected) return Promise.resolve()
    const generation = this.#generation
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)])
    const previous = this.#state
    this.#publish({ ...previous, refreshing: true })
    const promise = this.#load(target, signal).then(
      (state) => {
        if (generation !== this.#generation || controller.signal.aborted) return
        this.#failures = 0
        this.#publish({
          ...state,
          root: state.root ?? previous.root,
          files: state.status === "ready" ? stableFiles(previous.files, state.files) : previous.files,
        })
      },
      (error: unknown) => {
        if (generation !== this.#generation || controller.signal.aborted) return
        controller.abort()
        // The pinned public client's transport errors retain HTTP status in Error.cause.
        const cause = error instanceof Error ? error.cause : undefined
        const code = cause && typeof cause === "object" && "status" in cause ? cause.status : undefined
        const unsupported = code === 404 || code === 405 || code === 501
        this.#failures++
        this.#publish({
          ...previous,
          status: unsupported ? "unsupported" : "error",
          refreshing: false,
          message: `${error instanceof Error ? error.message : "The VCS request failed."} ` +
            (previous.files.length ? "Showing the last successful result. " : "") +
            (unsupported || this.#failures > 3 ? "Automatic retries paused; use Refresh to try again." :
              "A visible-panel retry will follow if Periodic refresh is enabled."),
        })
      },
    ).finally(() => {
      if (generation === this.#generation) this.#request = undefined
    })
    this.#request = { controller, promise }
    return promise
  }

  /** A command must not reuse a read that began before it finished. */
  async refreshAfterCommand(): Promise<void> {
    const generation = this.#generation
    await this.#request?.promise
    if (generation === this.#generation) await this.refresh()
  }

  async #load(target: ReviewTarget, signal: AbortSignal): Promise<ReviewState> {
    const location = { directory: target.directory }
    const options = { signal }
    const info = await target.client.vcs.get({ location }, options)
    if (!info.data.provider) {
      const plugins = await target.client.plugin.list({ location }, options)
      const loading = this.#now() - this.#started < 10_000
      const failed = plugins.data.some((plugin) => plugin.state.status === "failed")
      return {
        status: loading ? "loading" : "unavailable", refreshing: false,
        files: [], warnings: [],
        message: failed ? "A server plugin failed to load. Check the server's plugin diagnostics." :
          loading ? "Waiting for server providers to load." : "No VCS provider is selected for this workspace.",
      }
    }
    const [metadata, status, diff] = await Promise.all([
      target.client.location.get({ location }, options),
      target.client.vcs.status({ location }, options),
      target.client.vcs.diff({ location, mode: "working", context: DEFAULT_CONTEXT + CONTEXT_LOOKAHEAD, untracked: "files" }, options),
    ])
    const warnings: string[] = []
    if (status.data.some((file) => !diff.data.some((row) => row.file === file.file))) {
      warnings.push("Some files have no patch. The provider may have limited its output, or files changed during refresh.")
    }
    return {
      status: "ready", refreshing: false, root: metadata.project.directory,
      provider: info.data.provider,
      files: completeFiles(status.data, diff.data), warnings,
    }
  }

  /** Hidden panels stop work but retain their same-workspace rows and scroll anchors. */
  pause() {
    this.#generation++
    this.#request?.controller.abort()
    this.#request = undefined
  }

  dispose() {
    this.pause()
    this.#target = undefined
    this.#listeners.clear()
  }
}
