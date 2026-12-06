import assert from "node:assert/strict"
import { test } from "node:test"
import { performance } from "node:perf_hooks"
import { parsePatch, absoluteFile, numberColumnDigits, sourceText } from "../src/diff.ts"

test("unified patches hide file transport headers but retain context, hunks and old/new line numbers", () => {
  const { lines, truncated } = parsePatch(
    "diff --git a/Test.java b/Test.java\n--- a/Test.java\n+++ b/Test.java\n@@ -42,2 +42,3 @@ method\n context\n-removed\n+added\n+second\n\\ No newline at end of file\n@@ -80,0 +82 @@\n+last\n",
  )
  assert.equal(truncated, false)
  assert.equal(lines[0].kind, "hunk")
  assert.equal(lines.some((line) => /^(diff --git |index |--- |\+\+\+ )/.test(line.text)), false)
  assert.deepEqual(lines.filter((line) => line.kind === "context"), [{ text: " context", kind: "context", old: 42, next: 42 }])
  assert.deepEqual(lines.filter((line) => line.kind === "removed"), [{ text: "-removed", kind: "removed", old: 43 }])
  assert.deepEqual(lines.filter((line) => line.kind === "added").map((line) => line.next), [43, 44, 82])
  assert.equal(lines.at(-2)?.kind, "hunk")
})

test("hidden headers do not consume the visible-line budget", () => {
  const { lines, truncated } = parsePatch(
    "diff --git a/x b/x\nindex 000..111\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1,2 @@\n+one\n+two\n",
    3,
  )
  assert.equal(lines.length, 3)
  assert.equal(lines[0].kind, "hunk")
  assert.equal(lines[2].text, "+two")
  assert.equal(truncated, false)
})

test("added, deleted and renamed file patches keep the provider's semantics", () => {
  assert.deepEqual(parsePatch("@@ -0,0 +1 @@\n+new\n").lines.at(-1), { text: "+new", kind: "added", next: 1 })
  assert.deepEqual(parsePatch("@@ -1 +0,0 @@\n-old\n").lines.at(-1), { text: "-old", kind: "removed", old: 1 })
  assert.deepEqual(parsePatch("similarity index 100%\nrename from old.java\nrename to new.java\n").lines, [])
  assert.deepEqual(parsePatch("similarity index 100%\ncopy from old.java\ncopy to new.java\n").lines, [])
  assert.equal(parsePatch("Binary files a/a.png and b/a.png differ\n").lines[0].kind, "meta")
})

test("source lines starting with diff headers are not mistaken for patch metadata", () => {
  const { lines } = parsePatch("@@ -1 +1 @@\n---old\n+++new\n")
  assert.equal(lines[1].old, 1)
  assert.equal(lines[2].next, 1)
})

test("rendering very large patches is explicitly bounded", () => {
  const patch = "@@ -0,0 +1,100000 @@\n" + "+line\n".repeat(100_000)
  const parsed = parsePatch(patch, 200)
  assert.equal(parsed.lines.length, 200)
  assert.equal(parsed.truncated, true)
})

test("local file actions reject escaping, absolute, malformed and Windows paths", () => {
  assert.equal(absoluteFile("/workspace", "repo-a/src/Пример.java"), "/workspace/repo-a/src/Пример.java")
  for (const file of ["../secret", "a/../../secret", "/etc/passwd", "C:/secret", "a\\..\\secret", "a\0b", "", "a//b"]) {
    assert.equal(absoluteFile("/workspace", file), undefined, file)
  }
  assert.equal(absoluteFile(undefined, "a"), undefined)
})

test("gutter width is shared across files and patch signs never remove source indentation", () => {
  const file = { file: "a", patch: "@@ -1,2 +1,2 @@\n a\n b\n", additions: 0, deletions: 0, status: "modified" as const }
  assert.equal(numberColumnDigits([file], 200), 3)
  assert.equal(numberColumnDigits([file, { ...file, file: "b", patch: "@@ -9990,1 +9990,1 @@\n a\n" }], 200), 5)
  assert.equal(sourceText({ text: "-    return value;", kind: "removed", old: 50 }), "    return value;")
  assert.equal(sourceText({ text: "++literal", kind: "added", next: 51 }), "+literal")
})

test("bounded parsing across 500 files: record CPU time, not an unmeasured GUI performance claim", (t) => {
  const patch = "@@ -1,10000 +1,10000 @@\n" + " context\n".repeat(10_000)
  const start = performance.now()
  let lines = 0
  for (let i = 0; i < 500; i++) lines += parsePatch(patch, 200).lines.length
  assert.equal(lines, 100_000)
  t.diagnostic(`500 bounded previews / 100,000 lines parsed in ${(performance.now() - start).toFixed(1)} ms; excludes DOM/layout.`)
})
