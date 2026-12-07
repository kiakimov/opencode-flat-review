import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import type { spawn } from "node:child_process"
import { test } from "node:test"
import { launchLocalAction } from "../src/local-actions.ts"

const configuration = JSON.stringify([{ label: "Local app", command: ["app", "{repository}", "{path}"], local: true }])
const input = { action: 0, configuration, repository: "/repo", file: "/repo/A File.java", message: "", description: "", prompt: "" }
function starter(fail = false) {
  const calls: unknown[][] = []
  let unreferenced = false
  const start = ((...args: unknown[]) => {
    calls.push(args)
    const child = Object.assign(new EventEmitter(), {
      unref: () => { unreferenced = true },
      kill: () => { throw Error("Never kill an external app") },
    })
    void Promise.resolve().then(() => fail ? child.emit("error", Error("ENOENT")) : child.emit("spawn"))
    return child
  }) as unknown as typeof spawn
  return { start, calls, unreferenced: () => unreferenced }
}
test("only explicit local:true uses main's trusted JSON and literal argv", async () => {
  const f = starter()
  await launchLocalAction({ ...input, command: "injected" } as typeof input, configuration, new AbortController().signal, f.start)
  assert.deepEqual(f.calls, [["app", ["/repo", "/repo/A File.java"], { cwd: "/repo", detached: true, stdio: "ignore", shell: false }]])
  assert.equal(f.unreferenced(), true)
})
test("local launch rejects stale settings, session-only entries, invalid indexes/paths and cancellation", async () => {
  const f = starter()
  await assert.rejects(launchLocalAction(input, "[]", new AbortController().signal, f.start), /settings changed/)
  const sessionOnly = JSON.stringify([{ label: "Session", command: ["app"] }])
  await assert.rejects(launchLocalAction({ ...input, configuration: sessionOnly }, sessionOnly, new AbortController().signal, f.start), /not configured/)
  for (const action of [-1, 0.5, 1]) await assert.rejects(launchLocalAction({ ...input, action }, configuration, new AbortController().signal, f.start))
  await assert.rejects(launchLocalAction({ ...input, file: "/outside/A" }, configuration, new AbortController().signal, f.start))
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(launchLocalAction(input, configuration, controller.signal, f.start))
  assert.equal(f.calls.length, 0)
  await assert.rejects(launchLocalAction(input, configuration, new AbortController().signal, starter(true).start), /Could not start/)
})

test("local prompt substitution stays literal and rejects missing or invalid input before spawning", async () => {
  const configuration = JSON.stringify([{ label: "Create branch", command: ["git", "switch", "-c", "{prompt}"], local: true }])
  const prompt = `feature/'$(printf injected) {message}`
  const f = starter()
  await launchLocalAction({ ...input, configuration, prompt }, configuration, new AbortController().signal, f.start)
  assert.deepEqual(f.calls, [["git", ["switch", "-c", prompt], { cwd: "/repo", detached: true, stdio: "ignore", shell: false }]])
  for (const prompt of ["", " "]) {
    await assert.rejects(launchLocalAction({ ...input, configuration, prompt }, configuration, new AbortController().signal, f.start),
      /Prompt is required/)
  }
  await assert.rejects(launchLocalAction({ ...input, configuration, prompt: "bad\0input" }, configuration, new AbortController().signal, f.start),
    /NUL/)
  assert.equal(f.calls.length, 1)
})
