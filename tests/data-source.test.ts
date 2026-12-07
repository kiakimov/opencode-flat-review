import assert from "node:assert/strict"
import { test } from "node:test"
import { ReviewDataSource, stableFiles, type ReviewTarget } from "../src/data-source.ts"
import type { FileDiffInfo } from "@opencode/client"
import { createDiagnostics, type DiagnosticEntry } from "../src/diagnostics.ts"

const row: FileDiffInfo = { file: "repo-a/src/Example.java", patch: "@@ -1 +1 @@\n-old\n+new\n", additions: 1, deletions: 1, status: "modified" }

function fixture(input: {
  provider?: string
  files?: FileDiffInfo[]
  status?: Omit<FileDiffInfo, "patch">[]
  diff?: (signal: AbortSignal) => Promise<{ data: FileDiffInfo[] }>
  failure?: unknown
  plugins?: unknown[]
} = {}) {
  const calls: Array<{ operation: string; input: unknown }> = []
  const record = (operation: string, value: unknown) => { calls.push({ operation, input: value }) }
  const client = {
    location: { get: async (value: unknown) => {
      record("location", value)
      return { project: { directory: "/remote/workspace" } }
    } },
    plugin: { list: async () => ({ data: input.plugins ?? [{ state: { status: "active" } }] }) },
    vcs: {
      get: async (value: unknown) => {
        record("get", value)
        return { data: { provider: input.provider ?? "arbitrary-custom-provider", branch: {} } }
      },
      status: async (value: unknown) => {
        record("status", value)
        return { data: input.status ?? input.files ?? [row] }
      },
      diff: async (value: unknown, options: { signal: AbortSignal }) => {
        record("diff", value)
        if (input.failure) throw input.failure
        return input.diff ? input.diff(options.signal) : { data: input.files ?? [row] }
      },
    },
  } as unknown as ReviewTarget["client"]
  const target: ReviewTarget = { client, serverID: "https://remote.example.invalid", directory: "/remote/workspace", connected: true }
  return { target, calls, client }
}

test("custom providers without branches use working mode and the owning session location", async () => {
  const { target, calls } = fixture()
  const source = new ReviewDataSource()
  assert.equal(source.state.provider, undefined)
  source.setTarget(target)
  await source.refresh()
  assert.equal(source.isWorkspace(target.serverID, target.directory), true)
  assert.equal(source.isWorkspace("another-server", target.directory), false)
  assert.equal(source.isWorkspace(target.serverID, "/another"), false)
  assert.equal(source.state.status, "ready")
  assert.equal(source.state.provider, "arbitrary-custom-provider")
  assert.equal(source.state.root, "/remote/workspace")
  assert.deepEqual(source.state.files, [row])
  assert.deepEqual(calls.find((call) => call.operation === "diff")?.input, {
    location: { directory: "/remote/workspace" }, mode: "working", context: 4, untracked: "files",
  })
  source.dispose()
})

test("successfully empty, failed, unavailable and unsupported results are distinct", async () => {
  for (const [options, expected] of [
    [{ files: [] }, "ready"],
    [{ failure: new Error("Provider failed") }, "error"],
    [{ failure: new Error("Unsupported", { cause: { status: 501 } }) }, "unsupported"],
  ] as const) {
    const source = new ReviewDataSource()
    const { target } = fixture(options as Parameters<typeof fixture>[0])
    source.setTarget(target)
    await source.refresh()
    assert.equal(source.state.status, expected)
    assert.deepEqual(source.state.files, [])
    source.dispose()
  }
  const f = fixture()
  f.client.vcs.get = async () => ({ location: { directory: "/remote/workspace" }, data: { branch: {} } })
  let now = 0
  const source = new ReviewDataSource(() => now)
  source.setTarget(f.target)
  await source.refresh()
  assert.equal(source.state.status, "loading")
  now = 10_001
  await source.refresh()
  assert.equal(source.state.status, "unavailable")
  assert.equal(f.calls.some((call) => call.operation === "diff"), false)
  source.dispose()
})

test("provider startup is loading, and a later refresh recovers without a branch", async () => {
  const f = fixture({ plugins: [{ id: "opencode-flat-review", state: { status: "active" } }] })
  const get = f.client.vcs.get
  f.client.vcs.get = async () => ({ location: { directory: "/remote/workspace" }, data: { branch: {} } })
  const source = new ReviewDataSource()
  source.setTarget(f.target)
  await source.refresh()
  assert.equal(source.state.status, "loading")
  assert.equal(source.state.provider, undefined)
  f.client.vcs.get = get
  await source.refresh()
  assert.equal(source.state.status, "ready")
  assert.equal(source.state.provider, "arbitrary-custom-provider")
  f.client.vcs.get = async () => ({ location: { directory: "/remote/workspace" }, data: { branch: {} } })
  await source.refresh()
  assert.equal(source.state.provider, undefined)
  source.dispose()
})

test("provider startup diagnostics expose existing plugin states and the loading deadline without extra reads", async () => {
  const f = fixture({ plugins: [{ state: { status: "active" } }, { state: { status: "failed" } }] })
  f.client.vcs.get = async () => ({ location: { directory: "/remote/workspace" }, data: { branch: {} } })
  const entries: DiagnosticEntry[] = []
  let now = 0
  const source = new ReviewDataSource(() => now, createDiagnostics((entry) => entries.push(entry)))
  source.setTarget(f.target)
  await source.refresh()
  now = 10_001
  await source.refresh()
  const pending = entries.filter((entry) => entry.fields.operation === "provider.pending")
  assert.equal(pending.length, 2)
  assert.equal(pending[0].fields.loading, true)
  assert.equal(pending[0].fields.failed, true)
  assert.equal(pending[0].fields.plugins, 2)
  assert.equal(pending[0].fields.pluginStates, '{"active":1,"failed":1}')
  assert.equal(pending[1].fields.loading, false)
  assert.equal(pending[1].fields.sinceTargetMs, 10_001)
  assert.equal(f.calls.some((call) => call.operation === "diff"), false)
  source.dispose()
})

test("overlapping refreshes share one request and unchanged files preserve identity", async () => {
  let finish!: (value: { data: FileDiffInfo[] }) => void
  const wait = new Promise<{ data: FileDiffInfo[] }>((resolve) => { finish = resolve })
  const f = fixture({ diff: () => wait })
  const source = new ReviewDataSource()
  source.setTarget(f.target)
  const first = source.refresh()
  assert.equal(source.refresh(), first)
  finish({ data: [row] })
  await first
  const files = source.state.files
  await source.refresh()
  assert.equal(source.state.files, files)
  assert.equal(f.calls.filter((call) => call.operation === "diff").length, 2)
  source.dispose()
})

test("manual refresh coalesced with an existing read keeps its metadata resampling reason", async () => {
  let finish!: (value: { data: FileDiffInfo[] }) => void
  const f = fixture({ diff: () => new Promise((resolve) => { finish = resolve }) })
  const source = new ReviewDataSource()
  source.setTarget(f.target)
  await Promise.resolve()
  const pending = source.refresh("manual")
  finish({ data: [row] })
  await pending
  assert.deepEqual(source.state.refreshReasons, ["target", "manual"])
  assert.equal(f.calls.filter((call) => call.operation === "diff").length, 1)
  source.dispose()
})

test("post-command read provenance distinguishes mutations from read-only generation metadata", async () => {
  const f = fixture()
  const source = new ReviewDataSource()
  source.setTarget(f.target)
  await source.refresh()
  await source.refreshAfterCommand()
  assert.deepEqual(source.state.refreshReasons, ["post-command"])
  await source.refreshAfterCommand("post-command-read")
  assert.deepEqual(source.state.refreshReasons, ["post-command-read"])
  source.dispose()
})

test("post-command refresh waits for an older read then starts a new one", async () => {
  let finish!: (value: { data: FileDiffInfo[] }) => void
  let reads = 0
  const f = fixture({ diff: () => ++reads === 1 ?
    new Promise((resolve) => { finish = resolve }) : Promise.resolve({ data: [{ ...row, patch: "after command" }] }) })
  const source = new ReviewDataSource()
  source.setTarget(f.target)
  await Promise.resolve()
  const postCommand = source.refreshAfterCommand()
  assert.equal(reads, 1)
  finish({ data: [row] })
  await postCommand
  assert.equal(reads, 2)
  assert.equal(source.state.files[0].patch, "after command")
  source.dispose()
})

test("post-command refresh does not read a replacement workspace after an older read finishes", async () => {
  let finish!: (value: { data: FileDiffInfo[] }) => void
  const old = fixture({ diff: () => new Promise((resolve) => { finish = resolve }) })
  const current = fixture()
  const source = new ReviewDataSource()
  source.setTarget(old.target)
  await Promise.resolve()
  const postCommand = source.refreshAfterCommand()
  source.setTarget({ ...current.target, directory: "/new-workspace" })
  await source.refresh()
  const count = current.calls.length
  finish({ data: [row] })
  await postCommand
  assert.equal(current.calls.length, count)
  source.dispose()
})

test("switching workspaces aborts and drops obsolete responses even when a provider ignores cancellation", async () => {
  let finish!: (value: { data: FileDiffInfo[] }) => void
  let oldSignal: AbortSignal | undefined
  const old = fixture({ diff: (signal) => {
    oldSignal = signal
    return new Promise((resolve) => { finish = resolve })
  } })
  const current = fixture({ files: [{ ...row, file: "repo-b/Other.java" }] })
  const source = new ReviewDataSource()
  source.setTarget(old.target)
  const pending = source.refresh()
  // Allow the initial info read to start its parallel status and diff requests.
  await Promise.resolve()
  source.setTarget({ ...current.target, serverID: "other-server", directory: "/another/workspace" })
  assert.equal(source.state.provider, undefined)
  await source.refresh()
  finish({ data: [row] })
  await pending
  assert.equal(oldSignal?.aborted, true)
  assert.deepEqual(source.state.files.map((file) => file.file), ["repo-b/Other.java"])
  source.setTarget({ ...current.target, connected: false })
  assert.equal(source.state.status, "disconnected")
  // This is a different workspace, so cached rows still must not leak.
  assert.deepEqual(source.state.files, [])
  source.dispose()
})

test("missing patches remain visible and are never presented as a clean workspace", async () => {
  const source = new ReviewDataSource()
  const f = fixture({ files: [], status: [row] })
  source.setTarget(f.target)
  await source.refresh()
  assert.equal(source.state.status, "ready")
  assert.equal(source.state.files.length, 1)
  assert.equal(source.state.files[0].patch, "")
  assert.equal(source.state.warnings.length, 1)
  source.dispose()
})

test("content identity is not inferred from additions and deletions", () => {
  const first = [row]
  assert.equal(stableFiles(first, [{ ...row }]), first)
  const next = stableFiles(first, [{ ...row, patch: "@@ -1 +1 @@\n-old\n+different\n" }])
  assert.notEqual(next, first)
  assert.notEqual(next[0], row)
})

test("hiding and reopening the same workspace retains row identity without fetching while paused", async () => {
  const f = fixture()
  const source = new ReviewDataSource()
  source.setTarget(f.target)
  await source.refresh()
  const files = source.state.files
  const count = f.calls.length
  source.pause()
  assert.equal(f.calls.length, count)
  assert.equal(source.state.files, files)
  source.setTarget(f.target)
  await source.refresh()
  assert.equal(source.state.files, files)
  source.dispose()
})

test("transient failures retain the last successful rows and root; automatic retries are bounded and recoverable", async () => {
  const f = fixture()
  const source = new ReviewDataSource()
  source.setTarget(f.target)
  await source.refresh()
  const files = source.state.files
  const root = source.state.root
  const diff = f.client.vcs.diff
  f.client.vcs.diff = async () => { throw new Error("Transient VCS failure") }
  await source.refresh()
  assert.equal(source.state.status, "error")
  assert.equal(source.state.files, files)
  assert.equal(source.state.root, root)
  assert.equal(source.state.provider, "arbitrary-custom-provider")
  assert.equal(source.canPoll, true)
  for (let retry = 0; retry < 3; retry++) await source.refresh()
  assert.equal(source.canPoll, false)
  assert.match(source.state.message!, /retries paused/)
  f.client.vcs.diff = diff
  await source.refresh()
  assert.equal(source.state.status, "ready")
  assert.equal(source.state.files, files)
  assert.equal(source.canPoll, true)
  source.dispose()
})

test("same-workspace disconnection and client renewal preserve cached rows and their identity", async () => {
  const f = fixture()
  const source = new ReviewDataSource()
  source.setTarget(f.target)
  await source.refresh()
  const files = source.state.files
  const root = source.state.root
  source.setTarget({ ...f.target, connected: false })
  assert.equal(source.state.status, "disconnected")
  assert.equal(source.state.files, files)
  assert.equal(source.state.root, root)
  assert.equal(source.state.provider, "arbitrary-custom-provider")
  const renewed = fixture()
  source.setTarget({ ...f.target, client: renewed.client })
  assert.equal(source.state.status, "loading")
  assert.equal(source.state.files, files)
  await source.refresh()
  assert.equal(source.state.files, files)
  source.dispose()
})

test("a failed parallel read aborts its still-running siblings", async () => {
  const f = fixture({ failure: new Error("Diff failed") })
  let aborted = false
  f.client.vcs.status = async (_, options) => {
    options?.signal?.addEventListener("abort", () => { aborted = true }, { once: true })
    return new Promise(() => {})
  }
  const source = new ReviewDataSource()
  source.setTarget(f.target)
  await source.refresh()
  assert.equal(source.state.status, "error")
  assert.equal(aborted, true)
  source.dispose()
})

test("dispose aborts outstanding work and never notifies subscribers afterwards", async () => {
  let finish!: (value: { data: FileDiffInfo[] }) => void
  const f = fixture({ diff: () => new Promise((resolve) => { finish = resolve }) })
  const source = new ReviewDataSource()
  let calls = 0
  source.subscribe(() => { calls++ })
  source.setTarget(f.target)
  const pending = source.refresh()
  await Promise.resolve()
  source.dispose()
  const count = calls
  finish({ data: [row] })
  await pending
  assert.equal(calls, count)
})
