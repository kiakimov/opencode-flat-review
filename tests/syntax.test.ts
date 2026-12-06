import assert from "node:assert/strict"
import { test } from "node:test"
import { highlightPatch, syntaxLanguage } from "../src/syntax.ts"
import { parsePatch, sourceText } from "../src/diff.ts"

test("full language bundle resolves extensions, aliases and known extensionless names", () => {
  for (const file of ["Example.java", "app.yaml", "app.yml", "data.json", "app.ts", "app.py", "main.rs", "page.html", "config.toml", "Dockerfile",
    "script.ps1", "main.ex", "script.pl", "main.tf", "types.proto", "query.gql", "main.mjs", "header.hpp"]) {
    assert.ok(syntaxLanguage(`repo/${file}`), file)
  }
  assert.equal(syntaxLanguage("repo/FILE.JAVA"), "java")
  assert.equal(syntaxLanguage("repo/unknown.custom-format"), undefined)
})

test("Java, YAML and JSON highlight semantic roles without changing any source text", () => {
  for (const [file, text, role] of [
    ["Example.java", "    public class Example {}", "keyword"],
    ["app.yml", "enabled: true # comment", "constant"],
    ["data.json", '{"name": "<script>", "count": 42}', "string"],
    ["app.py", 'def greet(): return "hello"', "keyword"],
  ]) {
    const lines = parsePatch(`@@ -0,0 +1 @@\n+${text}\n`).lines
    const source = lines[1]
    const parts = highlightPatch(file, lines).get(source)!
    assert.equal(parts.map((part) => part.text).join(""), text)
    assert.ok(parts.some((part) => part.role === role), file)
  }
})

test("multiline Java comments retain state on each side without leaking across hunks", () => {
  const lines = parsePatch("@@ -1,3 +1,3 @@\n-/* old\n+String value = \"new\";\n shared\n-*/\n+return;\n@@ -99,0 +100 @@\n+public class Next {}\n").lines
  const tokens = highlightPatch("Example.java", lines)
  const shared = lines.find((line) => line.text === " shared")!
  assert.equal(tokens.get(shared)?.some((part) => part.role === "comment"), false)
  const removed = lines.find((line) => line.text === "-*/")!
  assert.ok(tokens.get(removed)?.some((part) => part.role === "comment"))
  const next = lines.find((line) => line.text === "+public class Next {}")!
  assert.ok(tokens.get(next)?.some((part) => part.role === "keyword"))
})

test("YAML block strings, blank lines, tabs, Unicode and literal HTML survive token splitting", () => {
  const text = ["message: |", "  Hello <script>alert('x')</script>", "", "  Привет & goodbye", "\t"]
  const lines = parsePatch(`@@ -0,0 +1,${text.length} @@\n${text.map((line) => `+${line}\n`).join("")}`).lines
  const tokens = highlightPatch("app.yaml", lines)
  for (const line of lines.filter((line) => line.next !== undefined)) {
    assert.equal(tokens.get(line)?.map((part) => part.text).join(""), sourceText(line))
  }
  assert.ok(tokens.get(lines[2])?.some((part) => part.role === "string"))
})

test("unknown formats and oversized blocks fall back without losing source text", () => {
  const lines = parsePatch("@@ -0,0 +1 @@\n+untouched source\n").lines
  assert.equal(highlightPatch("example.unknown-format", lines).size, 0)
  const large = parsePatch(`@@ -0,0 +1 @@\n+${"x".repeat(20_001)}\n`).lines
  assert.equal(highlightPatch("Example.java", large).size, 0)
  const block = parsePatch(`@@ -0,0 +1,10 @@\n${Array.from({ length: 10 }, () => `+${"x".repeat(11_000)}\n`).join("")}`).lines
  assert.equal(highlightPatch("Example.java", block).size, 0)
})

test("intraline spans preserve syntax roles and every source character, including literal HTML", () => {
  const before = '  "description": "Existing label reads; packageId is correlation",'
  const after = '  "description": "Existing label reads and refunds <script>alert(1)</script>; packageId is correlation",'
  const lines = parsePatch(`@@ -4 +4 @@\n-${before}\n+${after}\n`).lines
  const tokens = highlightPatch("data.json", lines)
  for (const line of lines.filter((line) => line.old !== undefined || line.next !== undefined)) {
    const parts = tokens.get(line)!
    assert.equal(parts.map((part) => part.text).join(""), sourceText(line))
    const plain = highlightPatch("data.json", parsePatch(`@@ -0,0 +1 @@\n+${sourceText(line)}\n`).lines)
    const originalParts = [...plain.values()][0]
    const roles = (parts: typeof originalParts) => parts.flatMap((part) => [...part.text].map((text) => ({ text, role: part.role })))
    assert.deepEqual(roles(parts), roles(originalParts))
  }
  const added = lines.find((line) => line.kind === "added")!
  assert.ok(tokens.get(added)!.some((part) => part.changed && part.role === "string"))
  assert.match(tokens.get(added)!.filter((part) => part.changed).map((part) => part.text).join(""), /<script>alert\(1\)<\/script>/)
})

test("plain-text replacements get emphasis even when no syntax language is registered", () => {
  const lines = parsePatch("@@ -7 +8 @@\n-before text\n+after text\n").lines
  const tokens = highlightPatch("file.unknown-format", lines)
  assert.equal(tokens.size, 2)
  for (const [line, parts] of tokens) {
    assert.equal(parts.map((part) => part.text).join(""), sourceText(line))
    assert.equal(parts.some((part) => part.changed), true)
    assert.equal(parts.some((part) => part.role), false)
  }
})
