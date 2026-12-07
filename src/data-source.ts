import type { FileDiffInfo, OpenCodeClient, VcsFileStatus } from "@opencode/client"
import { DEFAULT_CONTEXT, CONTEXT_LOOKAHEAD } from "./context.ts"
import { silentDiagnostics, type Diagnostics } from "./diagnostics.ts"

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
  /** Reasons joined by the completed read, including a manual request coalesced with an event refresh. */
  refreshReasons?: readonly string[]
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
  #diagnostics: Diagnostics
  #target?: ReviewTarget
  #generation = 0
  #started = 0
  #failures = 0
  #request?: { controller: AbortController; promise: Promise<void>; reasons: Set<string> }
  #listeners = new Set<(state: ReviewState) => void>()
  #state: ReviewState = {
    status: "loading", refreshing: false, files: [], warnings: [],
  }

  constructor(now: () => number = Date.now, diagnostics: Diagnostics = silentDiagnostics) {
    this.#now = now
    this.#diagnostics = diagnostics
  }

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
    this.#diagnostics.event("review.state", { status: state.status, refreshing: state.refreshing, files: state.files.length })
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
    if (target?.connected) void this.refresh("target")
  }

  refresh(reason = "unspecified"): Promise<void> {
    if (this.#request) {
      this.#request.reasons.add(reason)
      this.#diagnostics.event("refresh.coalesced", { reason })
      return this.#request.promise
    }
    const target = this.#target
    if (!target?.connected) return Promise.resolve()
    const generation = this.#generation
    const reasons = new Set([reason])
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)])
    const previous = this.#state
    this.#publish({ ...previous, refreshing: true })
    const promise = this.#diagnostics.run("refresh", (trace) => this.#load(target, signal, trace),
      { reason, serverID: target.serverID, directory: target.directory }, signal).then(
      (state) => {
        if (generation !== this.#generation || controller.signal.aborted) return
        this.#failures = 0
        this.#publish({
          ...state,
          refreshReasons: [...reasons],
          root: state.root ?? previous.root,
          files: state.status === "ready" ? this.#diagnostics.measure("files.reconcile", () => stableFiles(previous.files, state.files),
            { files: state.files.length }) : previous.files,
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
    this.#request = { controller, promise, reasons }
    return promise
  }

  /** A command must not reuse a read that began before it finished. */
  async refreshAfterCommand(reason = "post-command"): Promise<void> {
    const generation = this.#generation
    await this.#request?.promise
    if (generation === this.#generation) await this.refresh(reason)
  }

  async #load(target: ReviewTarget, signal: AbortSignal, trace: Diagnostics): Promise<ReviewState> {
    const location = { directory: target.directory }
    const options = { signal }
    const info = await trace.run("vcs.get", () => target.client.vcs.get({ location }, options))
    trace.event("provider.result", { provider: info.data.provider ?? "none" })
    if (!info.data.provider) {
      const plugins = await trace.run("plugin.list", () => target.client.plugin.list({ location }, options))
      const sinceTargetMs = this.#now() - this.#started
      const loading = sinceTargetMs < 10_000
      const failed = plugins.data.some((plugin) => plugin.state.status === "failed")
      trace.event("provider.pending", () => {
        const states: Record<string, number> = {}
        for (const plugin of plugins.data) states[plugin.state.status] = (states[plugin.state.status] ?? 0) + 1
        return { plugins: plugins.data.length, pluginStates: JSON.stringify(states), failed, loading, sinceTargetMs }
      })
      return {
        status: loading ? "loading" : "unavailable", refreshing: false,
        files: [], warnings: [],
        message: failed ? "A server plugin failed to load. Check the server's plugin diagnostics." :
          loading ? "Waiting for server providers to load." : "No VCS provider is selected for this workspace.",
      }
    }
    const [metadata, status, diff] = await Promise.all([
      trace.run("location.get", () => target.client.location.get({ location }, options)),
      trace.run("vcs.status", () => target.client.vcs.status({ location }, options)),
      trace.run("vcs.diff", () => target.client.vcs.diff({ location, mode: "working", context: DEFAULT_CONTEXT + CONTEXT_LOOKAHEAD, untracked: "files" }, options)),
    ])
    trace.event("refresh.result", () => ({ statusFiles: status.data.length, diffFiles: diff.data.length,
      patchChars: diff.data.reduce((sum, file) => sum + file.patch.length, 0) }))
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
    this.#diagnostics.event("refresh.pause", { inFlight: !!this.#request })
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
