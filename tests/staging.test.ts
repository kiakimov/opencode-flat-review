import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { parseStaging, readStaging, stagingCommand } from "../src/staging.ts"
import { actionClient } from "./action-fixture.ts"
import { defaultActionsJSON, parseActionsJSON } from "../src/actions.ts"

test("staged state requires index changes without remaining worktree changes", () => {
  const state = parseStaging("A  new.txt\0MM partial.txt\0 M unstaged.txt\0?? untracked.txt\0D  deleted.txt\0UU conflict.txt\0")
  assert.equal(state.files.get("new.txt")?.staged, true)
  assert.equal(state.files.get("deleted.txt")?.staged, true)
  for (const file of ["partial.txt", "unstaged.txt", "untracked.txt", "conflict.txt"]) {
    assert.equal(state.files.get(file)?.staged, false)
  }
  assert.equal(state.staged, false)
  assert.equal(parseStaging("M  only.txt\0").staged, true)
  assert.equal(parseStaging("").staged, false)
})

test("rename aliases, partial renames, copy sources and unusual names retain literal paths", () => {
  const state = parseStaging("R  new name\0old name\0RM partial new\0partial old\0 R moved\0source\0C  copy\0original\0?? \n'*.txt\0")
  assert.equal(state.files.get("new name"), state.files.get("old name"))
  assert.deepEqual(state.files.get("new name")?.unstagePaths, ["new name", "old name"])
  assert.deepEqual(state.files.get("partial new")?.stagePaths, ["partial new"])
  assert.deepEqual(state.files.get("moved")?.stagePaths, ["moved", "source"])
  assert.deepEqual(state.files.get("copy")?.unstagePaths, ["copy"])
  assert.equal(state.files.has("original"), false)
  assert.equal(state.files.has("\n'*.txt"), true)
  const reused = parseStaging("R  new\0old\0?? old\0")
  assert.equal(reused.files.get("old")?.staged, false)
  for (const output of ["M  no terminator", "broken\0", "R  no source\0", "R  new\0\0"]) {
    assert.throws(() => parseStaging(output))
  }
})

test("stage metadata uses an owned session, isolates repository failures and rejects truncated output", async () => {
  const f = actionClient([{ output: "A  file\0" }, { exit: 2, output: "Not Git" }, { output: "A  lost\0", truncated: true }])
  const result = await readStaging(f.client, "/workspace", ["/a", "/b", "/c", "/a"], new AbortController().signal)
  assert.equal("files" in result["/a"] && result["/a"].staged, true)
  assert.match("error" in result["/b"] ? result["/b"].error : "", /Not Git/)
  assert.match("error" in result["/c"] ? result["/c"].error : "", /truncated/)
  assert.equal(f.calls.length, 3)
  assert.ok(f.calls.every((call) => call.sessionID === "temporary-generation" &&
    call.command.includes("'--no-optional-locks' 'status' '--porcelain=v1' '-z' '--untracked-files=all'")))
  assert.equal(f.removed.length, 1)
  assert.deepEqual(f.created, [{ location: { directory: "/workspace" }, title: "Flat Review: stage status" }])
})

test("checkbox commands stage untracked paths literally and unstage an unborn checkout without deleting files", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "opencode/flat-review-stage-unit-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" })
  const run = (command: string) => execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" })
  git("init", "--quiet")
  for (const name of ["literal*.txt", "literal-other.txt", "quote'\n.txt"]) writeFileSync(join(directory, name), "preserve\n")
  let state = parseStaging(git("--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"))
  run(stagingCommand(directory, state.files.get("literal*.txt"), true))
  assert.equal(git("diff", "--cached", "--name-only"), "literal*.txt\n")
  state = parseStaging(git("--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"))
  run(stagingCommand(directory, state.files.get("literal*.txt"), false))
  assert.equal(git("diff", "--cached", "--name-only"), "")
  run(stagingCommand(directory, undefined, true))
  assert.equal(parseStaging(git("--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all")).staged, true)
  run(stagingCommand(directory, undefined, false))
  assert.equal(git("diff", "--cached", "--name-only"), "")
  for (const name of ["literal*.txt", "literal-other.txt", "quote'\n.txt"]) {
    assert.equal(readFileSync(join(directory, name), "utf8"), "preserve\n")
  }
  assert.throws(() => stagingCommand(directory, { staged: false, stagePaths: ["../outside"], unstagePaths: ["../outside"] }, true), /outside/)
})

test("Stage and Unstage presets are no longer duplicated in the configurable defaults", () => {
  const labels = parseActionsJSON(defaultActionsJSON).actions.map((action) => action.label)
  assert.ok(["Stage all", "Unstage all", "Stage file", "Unstage file"].every((label) => !labels.includes(label)))
})

test("whole-checkout staging excludes an embedded Git directory without adding a gitlink", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "opencode/flat-review-nested-stage-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const nested = join(directory, "nested*[repo]")
  mkdirSync(nested)
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" })
  git(directory, "init", "--quiet")
  git(nested, "init", "--quiet")
  writeFileSync(join(directory, "outer.txt"), "outer\n")
  writeFileSync(join(nested, "inner.txt"), "inner\n")
  git(nested, "add", ".")
  git(nested, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Nested fixture")
  const nestedIndex = readFileSync(join(nested, ".git/index"))
  const status = () => parseStaging(git(directory, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"))
  assert.deepEqual(status().excludedPaths, ["nested*[repo]"])
  execFileSync("/bin/sh", ["-c", stagingCommand(directory, undefined, true, status().excludedPaths)])
  assert.equal(git(directory, "diff", "--cached", "--name-only"), "outer.txt\n")
  assert.equal(status().staged, true)
  assert.deepEqual(readFileSync(join(nested, ".git/index")), nestedIndex)
})
