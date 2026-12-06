import assert from "node:assert/strict"
import { test } from "node:test"
import type { FileDiffInfo } from "@opencode/client"
import { clickLines, isLineSelected, linePoint, lineRange, reviewQuote, selectLines, toggleLine } from "../src/comments.ts"
import { parsePatch } from "../src/diff.ts"

const file: FileDiffInfo = {
  file: "repo-a/src/Example.java", additions: 2, deletions: 1, status: "modified",
  patch: "diff --git a/src/Example.java b/src/Example.java\n@@ -42,2 +42,3 @@\n context\n-removed\n+added\n+second\n",
}
const context = { sessionKey: "server\nsession-a", serverID: "server", directory: "/workspace", root: "/workspace" }

test("Shift-select normalizes reverse ranges and switching diff side starts a new selection", () => {
  const first = selectLines(undefined, "additions", 44, false)
  const range = selectLines(first, "additions", 42, true)
  assert.deepEqual(lineRange(range), { start: 42, end: 44, side: "additions" })
  assert.deepEqual(lineRange(selectLines(range, "deletions", 43, true)), { start: 43, end: 43, side: "deletions" })
  assert.throws(() => selectLines(undefined, "additions", 0, false))
})

test("line points retain a real source side for added, removed and unchanged rows", () => {
  assert.deepEqual(linePoint({ text: "+new", kind: "added", next: 10 }, "deletions"), { side: "additions", line: 10 })
  assert.deepEqual(linePoint({ text: "-old", kind: "removed", old: 20 }, "additions"), { side: "deletions", line: 20 })
  assert.deepEqual(linePoint({ text: " same", kind: "context", old: 10, next: 11 }, "deletions"), { side: "deletions", line: 10 })
  assert.equal(linePoint({ text: "@@", kind: "hunk" }, "additions"), undefined)
})

test("extending into context retains the previous side when that row has it", () => {
  const first = selectLines(undefined, "deletions", 10, false)
  const point = linePoint({ text: " same", kind: "context", old: 15, next: 16 }, first.side)!
  assert.deepEqual(lineRange(selectLines(first, point.side, point.line, true)), { start: 10, end: 15, side: "deletions" })
})

test("Command toggles individual lines and quotes only marked rows with explicit gaps", () => {
  let selection = toggleLine(undefined, "additions", 42)
  selection = toggleLine(selection, "additions", 44)
  assert.equal(isLineSelected(selection, 42), true)
  assert.equal(isLineSelected(selection, 43), false)
  assert.equal(isLineSelected(selection, 44), true)
  const preview = parsePatch(file.patch).lines.filter((line) => isLineSelected(selection, line.next))
  assert.equal(reviewQuote(file, context, lineRange(selection!), preview).text, "42: context\n…\n44: second")
  selection = toggleLine(selection, "additions", 42)
  assert.equal(isLineSelected(selection, 42), false)
  assert.equal(toggleLine(selection, "additions", 44), undefined)
})

test("toggling inside a Shift block splits and rejoins it without expanding the whole range", () => {
  const block = selectLines(selectLines(undefined, "deletions", 1, false), "deletions", 1_000_000_000, true)
  const split = toggleLine(block, "deletions", 500)!
  assert.equal(split.ranges?.length, 2)
  assert.equal(isLineSelected(split, 499), true)
  assert.equal(isLineSelected(split, 500), false)
  assert.equal(isLineSelected(split, 501), true)
  const merged = toggleLine(split, "deletions", 500)!
  assert.deepEqual(merged.ranges, [{ start: 1, end: 1_000_000_000 }])
  assert.deepEqual(lineRange(selectLines(merged, "deletions", 510, true)), { start: 500, end: 510, side: "deletions" })
  assert.deepEqual(toggleLine(merged, "additions", 5), { anchor: 5, end: 5, side: "additions" })
})

test("click modifiers control reset, individual toggles, deselection and Shift blocks", () => {
  let selection = clickLines(undefined, "additions", 10, false, false)
  assert.equal(clickLines(selection, "additions", 10, false, false), undefined)
  selection = clickLines(selection, "additions", 12, false, true)
  assert.equal(isLineSelected(selection, 10), true)
  assert.equal(isLineSelected(selection, 11), false)
  assert.equal(isLineSelected(selection, 12), true)
  selection = clickLines(selection, "additions", 15, true, false)
  assert.deepEqual(lineRange(selection!), { start: 12, end: 15, side: "additions" })
  selection = clickLines(selection, "additions", 13, false, false)
  assert.deepEqual(lineRange(selection!), { start: 13, end: 13, side: "additions" })
  assert.equal(clickLines(selection, "additions", 13, false, false), undefined)
  selection = clickLines(selection, "additions", 20, false, false)
  assert.deepEqual(lineRange(selection!), { start: 20, end: 20, side: "additions" })
})

test("deleted-line comments quote original code, not replacement lines or a filesystem read", () => {
  const quote = reviewQuote(file, context, { start: 43, end: 43, side: "deletions" })
  assert.equal(quote.text, "43: removed")
  assert.match(quote.source.label, /repo-a\/src\/Example.java:43 \(original\)/)
  assert.doesNotMatch(quote.text, /added|second|@@|diff --git/)
  const added = reviewQuote(file, context, { start: 43, end: 44, side: "additions" })
  assert.equal(added.text, "43: added\n44: second")
  assert.match(added.source.label, /\(modified\)/)
})

test("file comments work without a text patch and identical basenames retain repository identity", () => {
  const one = reviewQuote({ ...file, patch: "" }, context)
  const two = reviewQuote({ ...file, file: "repo-b/src/Example.java" }, context)
  assert.equal(one.text, "File: repo-a/src/Example.java")
  assert.notEqual(one.source.label, two.source.label)
  assert.match(one.source.subject, /"\/workspace"/)
})

test("unavailable/mixed-side ranges are rejected and missing context is explicitly separated", () => {
  assert.throws(() => reviewQuote(file, context, { start: 1, end: 2, side: "additions" }), /no longer/)
  assert.throws(() => reviewQuote(file, context, { start: 43, end: 44, side: "deletions", endSide: "additions" }), /one side/)
  const partial = { ...file, patch: "@@ -1 +1 @@\n first\n@@ -10 +10 @@\n last\n" }
  assert.equal(reviewQuote(partial, context, { start: 1, end: 10, side: "additions" }).text, "1: first\n…\n10: last")
})

test("very long comment excerpts are bounded and explicitly marked", () => {
  const large = { ...file, patch: "@@ -0,0 +1 @@\n+" + "x".repeat(50_000) + "\n" }
  const quote = reviewQuote(large, context, { start: 1, end: 1, side: "additions" })
  assert.ok(quote.text.length < 20_100)
  assert.match(quote.text, /Excerpt truncated/)
})
