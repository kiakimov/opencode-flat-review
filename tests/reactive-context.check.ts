import assert from "node:assert/strict"
import { createMemo, createRoot, createSignal } from "solid-js"
import { createLatest } from "@opencode/plugin/gui"
import type { FileDiffInfo, OpenCodeClient } from "@opencode/client"
import { contextSegments, matchesContext } from "../src/context.ts"
import { parsePatch } from "../src/diff.ts"

// Use Solid's browser runtime: its Node/SSR runtime deliberately does not run reactive updates.
const client = { vcs: {} } as OpenCodeClient
const base: FileDiffInfo = { file: "Example.java", patch: "", additions: 1, deletions: 1, status: "modified" }
const patch = (radius: number) => {
  const first = Math.max(1, 21 - radius)
  const last = Math.min(42, 21 + radius)
  return `@@ -${first},${last - first + 1} +${first},${last - first + 1} @@\n` +
    Array.from({ length: last - first + 1 }, (_, index) =>
      first + index === 21 ? "-before\n+after\n" : ` line ${first + index}\n`,
    ).join("")
}
base.patch = patch(4)
let dispose!: () => void
let setRadius!: (radius: number) => void
let preview!: () => ReturnType<typeof contextSegments>
let latest!: { readonly latest?: { target: Parameters<typeof matchesContext>[0] } }
const requests: number[] = []
createRoot((stop) => {
  dispose = stop
  const [radius, updateRadius] = createSignal(3)
  setRadius = updateRadius
  const target = createMemo(() => ({ key: "session", base, client, root: "/workspace", radius: radius() + 1 }))
  const detail = createLatest(target, async (current) => {
    requests.push(current.radius)
    return { target: current, file: { ...base, patch: patch(current.radius) } }
  })
  latest = detail
  preview = createMemo(() => {
    const loaded = detail.latest
    const file = loaded && matchesContext(loaded.target, target()) ? loaded.file : base
    const parsed = parsePatch(file.patch)
    return contextSegments(parsed.lines, radius(), radius(), target().radius, parsed.truncated)
  })
})
try {
  await new Promise((resolve) => setImmediate(resolve))
  assert.notEqual(latest.latest!.target.client, client, "createLatest must actually wrap the client for this regression")
  assert.equal(preview()[0].lines[0].next, 18)
  assert.equal(preview()[0].lines.at(-1)?.next, 24)
  for (const radius of [13, 23, 33]) {
    setRadius(radius)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(preview()[0].lines[0].next, Math.max(1, 21 - radius))
    assert.equal(preview()[0].lines.at(-1)?.next, Math.min(42, 21 + radius))
    assert.equal(preview()[0].moreAbove, radius < 20)
    assert.equal(preview()[0].moreBelow, radius < 21)
  }
  assert.deepEqual(requests, [4, 14, 24, 34])
  const current = { key: "session", base, client, root: "/workspace" }
  assert.equal(matchesContext(latest.latest!.target, current), true)
  assert.equal(matchesContext(latest.latest!.target, { ...current, client: {} as OpenCodeClient }), false)
  assert.equal(matchesContext(latest.latest!.target, { ...current, key: "another session" }), false)
  assert.equal(matchesContext(latest.latest!.target, { ...current, root: "/elsewhere" }), false)
  assert.equal(matchesContext(latest.latest!.target, { ...current, base: { ...base, patch: "changed" } }), false)
} finally {
  dispose()
}
