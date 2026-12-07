import assert from "node:assert/strict"
import { test } from "node:test"
import { createDiagnostics, diagnosticWriter, silentDiagnostics, type DiagnosticEntry } from "../src/diagnostics.ts"
import { ReviewDataSource, type ReviewTarget } from "../src/data-source.ts"

test("nested diagnostics retain their origin and omit payloads and error messages", async () => {
  const entries: DiagnosticEntry[] = []
  let sessionID = "original"
  const diagnostics = createDiagnostics((entry) => entries.push(entry), () => ({ sessionID }))
  const failure = new Error("private shell output", { cause: { status: 503 } })
  await assert.rejects(diagnostics.run("refresh", async (trace) => {
    sessionID = "replacement"
    await trace.run("vcs.diff", async () => { throw failure })
  }), (error) => error === failure)
  const started = entries.filter((entry) => entry.fields.phase === "start")
  assert.equal(started.length, 2)
  assert.equal(started[1].fields.traceID, started[0].fields.traceID)
  assert.equal(started[1].fields.parentID, started[0].fields.spanID)
  assert.equal(entries.every((entry) => entry.fields.sessionID === "original"), true)
  assert.equal(JSON.stringify(entries).includes("private shell output"), false)
  assert.equal(entries.at(-1)?.fields.httpStatus, 503)
})

test("diagnostics report slow and aborted work without completing an uncooperative request", async (t) => {
  const entries: DiagnosticEntry[] = []
  let slow!: () => void
  let cleared = 0
  t.mock.method(globalThis, "setTimeout", (callback: () => void, delay: number) => {
    assert.equal(delay, 5_000)
    slow = callback
    return 1
  })
  t.mock.method(globalThis, "clearTimeout", () => { cleared++ })
  const controller = new AbortController()
  let finish!: (value: string) => void
  let completed = false
  const pending = createDiagnostics((entry) => entries.push(entry)).run("location.get", () =>
    new Promise<string>((resolve) => { finish = resolve }), {}, controller.signal).then((value) => {
      completed = true
      return value
    })
  slow()
  controller.abort(new DOMException("private reason", "TimeoutError"))
  await Promise.resolve()
  assert.equal(completed, false)
  assert.deepEqual(entries.map((entry) => entry.fields.phase), ["start", "slow", "abort"])
  finish("unchanged result")
  assert.equal(await pending, "unchanged result")
  assert.equal(entries.at(-1)?.fields.aborted, true)
  assert.equal(cleared, 1)
  assert.equal(JSON.stringify(entries).includes("private reason"), false)
})

test("disabled or failing diagnostics do not change results or errors", async () => {
  const failure = new Error("original failure")
  const broken = createDiagnostics(() => { throw new Error("sink failure") })
  assert.equal(await broken.run("read", async () => 42), 42)
  assert.equal(await createDiagnostics(() => {}, () => { throw failure }).run("read", async () => 42), 42)
  await assert.rejects(broken.run("read", async () => { throw failure }), (error) => error === failure)
  assert.equal(await silentDiagnostics.run("read", async () => 42), 42)
  assert.equal(silentDiagnostics.measure("parse", () => 42), 42)
})

test("disabled diagnostics do not evaluate statistics, read the clock, allocate spans or start timers", async (t) => {
  const unexpected = () => { throw new Error("Disabled diagnostics must not do work") }
  t.mock.method(performance, "now", unexpected)
  t.mock.method(crypto, "randomUUID", unexpected)
  t.mock.method(globalThis, "setTimeout", unexpected)
  silentDiagnostics.event("summary", unexpected)
  assert.equal(await silentDiagnostics.run("request", async () => 42, unexpected), 42)
  assert.equal(silentDiagnostics.measure("preview", () => 43, unexpected), 43)
})

test("enabled diagnostics evaluate lazy fields only for emitted records", async (t) => {
  const entries: DiagnosticEntry[] = []
  const diagnostics = createDiagnostics((entry) => entries.push(entry))
  let reads = 0
  const fields = () => { reads++; return { count: 28 } }
  t.mock.method(performance, "now", () => 0)
  diagnostics.measure("fast", () => 42, fields)
  assert.equal(reads, 0)
  diagnostics.event("summary", fields)
  assert.equal(reads, 1)
  assert.equal(entries[0].fields.count, 28)
})

test("cleanup spans detach from an aborted parent without false cleanup cancellation", async () => {
  const entries: DiagnosticEntry[] = []
  const controller = new AbortController()
  await createDiagnostics((entry) => entries.push(entry)).run("request", async (trace) => {
    controller.abort()
    await trace.run("events.close", async () => {}, {}, null)
  }, {}, controller.signal)
  const cleanup = entries.filter((entry) => entry.fields.operation === "events.close")
  assert.deepEqual(cleanup.map((entry) => entry.fields.phase), ["start", "end"])
  assert.equal(cleanup.at(-1)?.fields.aborted, false)
  assert.equal(cleanup.at(-1)?.fields.outcome, "success")
})

test("synchronous diagnostics only log slow work and preserve its return value", (t) => {
  const entries: DiagnosticEntry[] = []
  let now = 0
  t.mock.method(performance, "now", () => now)
  const diagnostics = createDiagnostics((entry) => entries.push(entry))
  assert.equal(diagnostics.measure("fast", () => 42), 42)
  assert.equal(entries.length, 0)
  assert.equal(diagnostics.measure("highlight", () => { now += 30; return 43 }), 43)
  assert.equal(entries[0].event, "slow.sync")
  assert.equal(entries[0].fields.operation, "highlight")
  assert.equal(entries[0].fields.elapsedMs, 30)
})

test("desktop diagnostics batch writes, bound backlog, and stop on disposal", async (t) => {
  const scheduled: (() => void)[] = []
  t.mock.method(globalThis, "setTimeout", (callback: () => void, delay: number) => {
    assert.equal(delay, 250)
    scheduled.push(callback)
    return scheduled.length
  })
  t.mock.method(globalThis, "clearTimeout", () => {})
  const sent: (readonly DiagnosticEntry[])[] = []
  let finish!: () => void
  const writer = diagnosticWriter((entries) => {
    sent.push(entries)
    return new Promise<void>((resolve) => { finish = resolve })
  })
  const entry = { event: "event", fields: { operation: "read" } }
  for (let index = 0; index < 600; index++) writer.write(entry)
  assert.equal(scheduled.length, 1)
  scheduled.shift()!()
  await Promise.resolve()
  assert.equal(sent[0].length, 101)
  assert.equal(sent[0].at(-1)?.fields.operation, "diagnostics.dropped")
  assert.equal(sent[0].at(-1)?.fields.count, 100)
  writer.write(entry)
  assert.equal(scheduled.length, 0)
  writer.dispose()
  finish()
  await new Promise((resolve) => setImmediate(resolve))
  writer.write(entry)
  assert.equal(scheduled.length, 0)
})

test("a failing desktop sink does not retry the failed batch", async (t) => {
  const scheduled: (() => void)[] = []
  t.mock.method(globalThis, "setTimeout", (callback: () => void) => { scheduled.push(callback); return scheduled.length })
  t.mock.method(globalThis, "clearTimeout", () => {})
  let writes = 0
  const writer = diagnosticWriter(async () => { writes++; throw new Error("unavailable") })
  writer.write({ event: "event", fields: { operation: "read" } })
  scheduled.shift()!()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(writes, 1)
  assert.equal(scheduled.length, 0)
  writer.dispose()
})

test("refresh diagnostics distinguish provider, parallel reads and coalescing without extra API calls", async () => {
  const entries: DiagnosticEntry[] = []
  const calls: string[] = []
  const target = {
    serverID: "server", directory: "/workspace", connected: true,
    client: {
      vcs: {
        get: async () => { calls.push("get"); return { data: { provider: "git" } } },
        status: async () => { calls.push("status"); return { data: [] } },
        diff: async () => { calls.push("diff"); return { data: [] } },
      },
      location: { get: async () => { calls.push("location"); return { project: { directory: "/workspace" } } } },
    },
  } as unknown as ReviewTarget
  const source = new ReviewDataSource(Date.now, createDiagnostics((entry) => entries.push(entry)))
  source.setTarget(target)
  await source.refresh("manual")
  assert.equal(source.state.status, "ready")
  assert.deepEqual(calls, ["get", "location", "status", "diff"])
  assert.equal(entries.some((entry) => entry.fields.operation === "refresh.coalesced" && entry.fields.reason === "manual"), true)
  for (const operation of ["vcs.get", "location.get", "vcs.status", "vcs.diff"]) {
    assert.equal(entries.some((entry) => entry.fields.operation === operation && entry.fields.phase === "end"), true)
  }
  source.dispose()
})
