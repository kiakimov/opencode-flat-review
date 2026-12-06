import assert from "node:assert/strict"
import { test } from "node:test"
import { changedFragments } from "../src/intraline.ts"
import { parsePatch, sourceText } from "../src/diff.ts"

const pair = (before: string, after: string) => parsePatch(`@@ -1 +1 @@\n-${before}\n+${after}\n`).lines
const emphasis = (before: string, after: string) => [...changedFragments(pair(before, after))]
  .map(([line, { start, end }]) => ({ side: line.kind, text: sourceText(line).slice(start, end) }))

test("native word-line examples emphasize versions, words and an inserted refund description", () => {
  assert.deepEqual(emphasis("rolloDatabaseTag=RLPR-21435.834", "rolloDatabaseTag=RLPR-21153.841"), [
    { side: "removed", text: "21435.834" }, { side: "added", text: "21153.841" },
  ])
  assert.deepEqual(emphasis("integrationsSdkVersion=4.1.38", "integrationsSdkVersion=4.1.42"), [
    { side: "removed", text: "38" }, { side: "added", text: "42" },
  ])
  assert.deepEqual(emphasis("coverage purchases and reads; packageId is correlation",
    "coverage purchases, reads and backing refunds; packageId is correlation"), [
    { side: "removed", text: "reads" }, { side: "added", text: ", reads and backing refunds" },
  ])
  assert.deepEqual(emphasis("CANCELED: provider coverage was cancelled. A read error never implies REJECTED.",
    "CANCELED: provider coverage was cancelled; REFUNDED: backing coverage refund is confirmed complete. A read error never implies REJECTED."), [
    { side: "added", text: "; REFUNDED: backing coverage refund is confirmed complete" },
  ])
})

test("one interval includes unchanged tokens between multiple edits, but not common prefixes or suffixes", () => {
  assert.deepEqual(emphasis("start red unchanged blue end", "start green unchanged yellow end"), [
    { side: "removed", text: "red unchanged blue" }, { side: "added", text: "green unchanged yellow" },
  ])
  assert.deepEqual(emphasis("same", "same"), [])
  assert.deepEqual(emphasis("before tail", "tail"), [{ side: "removed", text: "before " }])
})

test("replacement pairing stays inside change blocks and does not invent partners for pure additions or deletions", () => {
  const lines = parsePatch("@@ -1,3 +1,4 @@\n-old one\n-old two\n+new one\n+new two\n+unpaired extra\n shared\n@@ -9 +10 @@\n-only removed\n@@ -20,0 +21 @@\n+only added\n").lines
  const changes = changedFragments(lines)
  assert.equal(changes.size, 4)
  assert.deepEqual([...changes].map(([line, range]) => sourceText(line).slice(range.start, range.end)), ["old", "new", "old", "new"])
  assert.equal(lines.filter((line) => /only|unpaired|shared/.test(line.text)).some((line) => changes.has(line)), false)
})

test("a missing-final-newline marker does not split a replacement pair", () => {
  const lines = parsePatch("@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n").lines
  assert.equal(changedFragments(lines).size, 2)
})

test("Unicode, tabs, whitespace and empty lines retain exact source offsets", () => {
  for (const [before, after] of [["🙂 Привет\told", "🙂 Привет\tnew"], ["a  b", "a\tb"], ["", "new"], ["old", ""]]) {
    const lines = pair(before, after)
    const changes = changedFragments(lines)
    for (const [line, { start, end }] of changes) {
      assert.ok(start >= 0 && end <= sourceText(line).length && start < end)
      assert.equal(sourceText(line).slice(0, start) + sourceText(line).slice(start, end) + sourceText(line).slice(end), sourceText(line))
    }
    assert.ok(changes.size > 0)
  }
})

test("long or high-edit-distance pairs fall back to full-row colors", () => {
  assert.equal(changedFragments(pair("x".repeat(1_001), "y")).size, 0)
  const before = Array.from({ length: 110 }, (_, index) => `a${index}`).join(" ")
  const after = Array.from({ length: 110 }, (_, index) => `b${index}`).join(" ")
  assert.equal(changedFragments(pair(before, after)).size, 0)
})

test("an exhausted patch budget skips cosmetic comparisons without changing source", (t) => {
  const lines = pair("old", "new")
  const snapshot = structuredClone(lines)
  let calls = 0
  t.mock.method(Date, "now", () => calls++ === 0 ? 0 : 100)
  assert.equal(changedFragments(lines).size, 0)
  assert.deepEqual(lines, snapshot)
})
