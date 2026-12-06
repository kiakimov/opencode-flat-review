import assert from "node:assert/strict"
import { test } from "node:test"
import type { FileDiffInfo, OpenCodeClient } from "@opencode/client"
import { FULL_CONTEXT, contextSegments, loadFileContext, visibleContext } from "../src/context.ts"
import { parsePatch } from "../src/diff.ts"
import { reviewQuote } from "../src/comments.ts"

const patch = "@@ -1,50 +1,50 @@\n" + Array.from({ length: 50 }, (_, index) =>
  index === 24 ? "-before\n+after\n" : ` line ${index + 1}\n`,
).join("")
const file: FileDiffInfo = { file: "repo/src/Foo.java", patch, additions: 1, deletions: 1, status: "modified" }

test("symmetric provider context is clipped independently above and below each change", () => {
  const parsed = parsePatch(patch).lines
  const numbers = (above: number, below: number) => visibleContext(parsed, above, below)
    .filter((line) => line.kind === "context").map((line) => line.next)
  assert.deepEqual(numbers(3, 3), [22, 23, 24, 26, 27, 28])
  assert.deepEqual(numbers(13, 3), [...Array.from({ length: 13 }, (_, index) => index + 12), 26, 27, 28])
  assert.deepEqual(numbers(3, 13), [22, 23, 24, ...Array.from({ length: 13 }, (_, index) => index + 26)])
  assert.deepEqual(visibleContext(parsed, 0, 0).filter((line) => line.kind !== "hunk").map((line) => line.text), ["-before", "+after"])
})

test("context clipping handles merged hunks and never invents missing provider lines", () => {
  const merged = parsePatch("@@ -1,12 +1,12 @@\n a\n b\n-old\n+new\n d\n e\n f\n g\n h\n i\n-old2\n+new2\n k\n l\n").lines
  const clipped = visibleContext(merged, 1, 1)
  assert.equal(clipped.filter((line) => line.kind === "hunk").length, 2)
  assert.deepEqual(clipped.filter((line) => line.kind === "context").map((line) => line.next), [2, 4, 9, 11])
  assert.equal(visibleContext(parsePatch("@@ -25 +25 @@\n-old\n+new\n").lines, 200, 200).length, 3)
})

test("fully exposed file boundaries have no context links, including all-added/deleted files", () => {
  for (const patch of [
    "@@ -1,3 +1,3 @@\n first\n-old\n+new\n last\n",
    "@@ -0,0 +1,2 @@\n+first\n+last\n",
    "@@ -1,2 +0,0 @@\n-first\n-last\n",
  ]) {
    const segments = contextSegments(parsePatch(patch).lines, 3, 3, 4, false)
    assert.equal(segments.length, 1)
    assert.equal(segments[0].moreAbove, false)
    assert.equal(segments[0].moreBelow, false)
  }
})

test("hidden lookahead exposes clipped edges and disappears after reaching EOF", () => {
  const parsed = parsePatch("@@ -1,7 +1,7 @@\n a\n b\n-old\n+new\n d\n e\n f\n g\n").lines
  const [clipped] = contextSegments(parsed, 3, 3, 4, false)
  assert.equal(clipped.moreAbove, false)
  assert.equal(clipped.moreBelow, true)
  assert.equal(clipped.lines.at(-1)?.next, 6)
  const [expanded] = contextSegments(parsed, 13, 13, 14, false)
  assert.equal(expanded.moreAbove, false)
  assert.equal(expanded.moreBelow, false)
  const middle = parsePatch("@@ -20,9 +20,9 @@\n a\n b\n c\n d\n-old\n+new\n e\n f\n g\n h\n").lines
  const [fragment] = contextSegments(middle, 3, 3, 4, false)
  assert.equal(fragment.moreAbove, true)
  assert.equal(fragment.moreBelow, true)
  assert.equal(fragment.lines[0].next, 21)
})

test("truncated previews keep the lower context link even without trailing context", () => {
  const parsed = parsePatch("@@ -0,0 +1,5 @@\n+1\n+2\n+3\n+4\n+5\n", 3)
  const [segment] = contextSegments(parsed.lines, 3, 3, 4, parsed.truncated)
  assert.equal(segment.moreAbove, false)
  assert.equal(segment.moreBelow, true)
})

test("comments quote only visible expanded context and mark hidden gaps", () => {
  const visible = visibleContext(parsePatch(patch).lines, 3, 3)
  const quote = reviewQuote(file, { sessionKey: "s", serverID: "server", directory: "/workspace", root: "/workspace" },
    { start: 22, end: 28, side: "additions" }, visible)
  assert.match(quote.text, /22: line 22/)
  assert.match(quote.text, /25: after/)
  assert.doesNotMatch(quote.text, /line 21|line 29|before/)
})

function clientFixture(rows = [{ ...file, file: "src/Foo.java" }], cold = false) {
  let closed = false
  let infoCalls = 0
  const requests: unknown[] = []
  const client = {
    event: { subscribe: () => (async function* () {
      try {
        yield { type: "server.connected" }
        yield { type: "plugin.updated", location: { directory: "/workspace/repo/src" } }
      } finally { closed = true }
    })() },
    location: { get: async () => ({ project: { directory: "/workspace/repo" } }) },
    vcs: {
      get: async () => ({ data: { provider: !cold || ++infoCalls > 1 ? "custom" : undefined, branch: {} } }),
      diff: async (input: unknown) => { requests.push(input); return { data: rows } },
    },
  } as unknown as Pick<OpenCodeClient, "location" | "vcs" | "event">
  return { client, requests, closed: () => closed, infoCalls: () => infoCalls }
}

test("file context uses its parent location, working mode and actual checkout path mapping", async () => {
  const f = clientFixture()
  const result = await loadFileContext(f.client, "/workspace", file, 13, new AbortController().signal)
  assert.equal(result.file, "repo/src/Foo.java")
  assert.deepEqual(f.requests, [{ location: { directory: "/workspace/repo/src" }, mode: "working", context: 13, untracked: "files" }])
  assert.equal(f.closed(), true)
})

test("a cold scoped provider is awaited through events and subscriptions are cleaned up", async () => {
  const f = clientFixture(undefined, true)
  await loadFileContext(f.client, "/workspace", file, 13, new AbortController().signal)
  assert.equal(f.infoCalls(), 2)
  assert.equal(f.closed(), true)
})

test("missing/changed patches and invalid context are errors, never a false empty preview", async () => {
  const missing = clientFixture([])
  await assert.rejects(loadFileContext(missing.client, "/workspace", file, 13, new AbortController().signal), /changed|unavailable/)
  assert.equal(missing.closed(), true)
  const changed = clientFixture([{ ...file, file: "src/Foo.java", additions: 2 }])
  await assert.rejects(loadFileContext(changed.client, "/workspace", file, 13, new AbortController().signal), /changed/)
  await assert.rejects(loadFileContext(clientFixture().client, "/workspace", file, 1_000, new AbortController().signal), /Invalid/)
})

test("Show all requests full provider context and exposes more than the ordinary preview limit", async () => {
  const patch = "@@ -1,3005 +1,3005 @@\n" + Array.from({ length: 3005 }, (_, index) =>
    index === 4 ? "-before\n+after\n" : ` line ${index + 1}\n`,
  ).join("")
  const f = clientFixture([{ ...file, file: "src/Foo.java", patch }])
  const loaded = await loadFileContext(f.client, "/workspace", file, FULL_CONTEXT, new AbortController().signal)
  assert.deepEqual(f.requests, [{ location: { directory: "/workspace/repo/src" }, mode: "working", context: FULL_CONTEXT, untracked: "files" }])
  const parsed = parsePatch(loaded.patch, Infinity)
  const [segment] = contextSegments(parsed.lines, FULL_CONTEXT, FULL_CONTEXT, FULL_CONTEXT, parsed.truncated)
  assert.equal(segment.lines.at(-1)?.next, 3005)
  assert.equal(segment.moreAbove, false)
  assert.equal(segment.moreBelow, false)
  assert.equal(f.closed(), true)
})

test("Show all accepts whole added/deleted files and missing-final-newline metadata", async () => {
  for (const [patch, additions, deletions] of [
    ["@@ -0,0 +1,2 @@\n+first\n+last\n\\ No newline at end of file\n", 2, 0],
    ["@@ -1,2 +0,0 @@\n-first\n-last\n", 0, 2],
  ] as const) {
    const base = { ...file, patch, additions, deletions }
    const f = clientFixture([{ ...base, file: "src/Foo.java" }])
    assert.equal((await loadFileContext(f.client, "/workspace", base, FULL_CONTEXT, new AbortController().signal)).patch, patch)
    assert.equal(f.closed(), true)
  }
})

test("full provider context can expose one complete direction without revealing the opposite end", () => {
  const patch = "@@ -1,3005 +1,3005 @@\n" + Array.from({ length: 3005 }, (_, index) =>
    index === 69 || index === 99 ? "-before\n+after\n" : ` line ${index + 1}\n`,
  ).join("")
  const lines = parsePatch(patch, Infinity).lines
  const [above] = contextSegments(lines, FULL_CONTEXT, 3, FULL_CONTEXT, false)
  assert.equal(above.lines[0].next, 1)
  assert.equal(above.lines.at(-1)?.next, 103)
  assert.equal(above.moreAbove, false)
  assert.equal(above.moreBelow, true)
  const [below] = contextSegments(lines, 3, FULL_CONTEXT, FULL_CONTEXT, false)
  assert.equal(below.lines[0].next, 67)
  assert.equal(below.lines.at(-1)?.next, 3005)
  assert.equal(below.moreAbove, true)
  assert.equal(below.moreBelow, false)
  assert.equal(visibleContext(lines, FULL_CONTEXT, 13).at(-1)?.next, 113)
  assert.equal(visibleContext(lines, 13, FULL_CONTEXT).find((line) => line.next !== undefined)?.next, 57)
})

test("Show all rejects partial, omitted, mismatched and still-separated provider patches", async () => {
  for (const patch of [
    "@@ -20,2 +20,2 @@\n-old\n+new\n tail\n",
    "@@ -1,3 +1,3 @@\n-old\n+new\n tail\n",
    "@@ -0,0 +0,0 @@\n",
    "@@ -1 +1 @@\n-old\n+new\n@@ -8 +8 @@\n context\n",
    "@@ -1,2 +1,2 @@\n only context\n tail\n",
    "@@ -1,9007199254740992 +1 @@\n-old\n+new\n",
  ]) {
    const f = clientFixture([{ ...file, file: "src/Foo.java", patch }])
    await assert.rejects(loadFileContext(f.client, "/workspace", file, FULL_CONTEXT, new AbortController().signal), /complete file patch/)
    assert.equal(f.closed(), true)
  }
  const incomplete = clientFixture([{ ...file, file: "src/Foo.java", more: true }])
  await assert.rejects(loadFileContext(incomplete.client, "/workspace", file, FULL_CONTEXT, new AbortController().signal), /complete file patch/)
  assert.equal(incomplete.closed(), true)
})
