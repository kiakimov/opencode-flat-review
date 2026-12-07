import assert from "node:assert/strict"
import { test } from "node:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readRepositoryRoots, repositoryForFile } from "../src/file-actions.ts"
import { actionClient } from "./action-fixture.ts"
import { loadRepositoryBranches } from "../src/repositories.ts"

function fixture(repository?: string) {
  return actionClient([{ output: `/workspace\n\0${repository ? `${repository}\n` : ""}\0${repository ? "0" : "128"}\0` }])
}

test("repository actions resolve actual Git ownership in an isolated server helper without directory location requests", async () => {
  const f = fixture("/workspace/services/group/backend")
  const root = await repositoryForFile(f.client, "/workspace", "/workspace", "services/group/backend/src/Example.java", new AbortController().signal)
  assert.equal(root, "/workspace/services/group/backend")
  assert.equal(f.calls.length, 1)
  assert.match(f.calls[0].command, /'\/workspace\/services\/group\/backend\/src'/)
  assert.deepEqual(f.created, [{ location: { directory: "/workspace" }, title: "Flat Review: repository ownership" }])
  assert.equal(f.removed.length, 1)
  assert.equal(f.streams(), 0)
})

test("ordinary repositories resolve to themselves; non-Git or escaping targets cannot launch", async () => {
  const signal = new AbortController().signal
  assert.equal(await repositoryForFile(fixture("/workspace").client, "/workspace", "/workspace", "Example.java", signal), "/workspace")
  for (const repository of ["/outside", "/workspace-elsewhere", "/workspace/unrelated", undefined]) {
    await assert.rejects(repositoryForFile(fixture(repository).client, "/workspace", "/workspace", "x", signal), /No Git/)
  }
  const invalid = fixture("/workspace")
  await assert.rejects(repositoryForFile(invalid.client, "/workspace", "/workspace", "../x", signal), /outside/)
  assert.equal(invalid.calls.length, 0)
  assert.equal(invalid.created.length, 0)
})

test("repository discovery marks malformed or truncated batches unresolved and always removes read-only helpers", async () => {
  for (const outcome of [
    { output: "/workspace\n\0/workspace/repo\n\0" },
    { output: "/workspace\n\0/workspace/repo\n\0wrong\0" },
    { output: "/workspace\n\0/workspace/repo\n\x000\0extra\0" },
    { output: "/workspace\n\0/workspace/../escape\n\x000\0" },
    { output: "/workspace\n\0/workspace/repo\n\x000\0", truncated: true },
    { output: "unavailable", exit: 2 },
  ]) {
    const f = actionClient([outcome])
    assert.deepEqual([...await readRepositoryRoots(f.client, "/workspace", "/workspace", ["/workspace/repo"],
      new AbortController().signal)], [["/workspace/repo", undefined]])
    assert.equal(f.removed.length, 1)
    assert.equal(f.streams(), 0)
  }
})

test("cancelled repository discovery cleans its helper with an independent signal", async () => {
  const f = actionClient([{ hold: true }])
  const controller = new AbortController()
  const pending = readRepositoryRoots(f.client, "/workspace", "/workspace", ["/workspace/repo"], controller.signal)
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  await assert.rejects(pending)
  assert.equal(f.removed.length, 1)
  assert.equal(f.removed[0].signal?.aborted, false)
  assert.equal(f.streams(), 0)
})

test("metadata helpers stay in the original session directory when the checkout root is above it", async () => {
  const f = fixture("/workspace/repo")
  assert.equal(await repositoryForFile(f.client, "/workspace/repo/src", "/workspace",
    "repo/src/A.java", new AbortController().signal), "/workspace/repo")
  assert.deepEqual(f.created, [{ location: { directory: "/workspace/repo/src" }, title: "Flat Review: repository ownership" }])
  const branches = actionClient([{ output: "refs/heads/main\n\0" + "0\0" }])
  await loadRepositoryBranches(branches.client, "/workspace/repo/src", "/workspace", ["/workspace/repo"], new AbortController().signal)
  assert.deepEqual(branches.created, [{ location: { directory: "/workspace/repo/src" }, title: "Flat Review: repository branches" }])
})

test("large ownership batches share one helper, preserve successful chunks and bound quoted request length", async () => {
  const directories = Array.from({ length: 450 }, (_, index) => `/workspace/repo/dir-${index}`)
  const frames = (count: number) => "/workspace\n\0" + ("/workspace/repo\n\0" + "0\0").repeat(count)
  const f = actionClient([{ output: frames(200), truncated: true }, { output: frames(200) }, { output: frames(50) }])
  const result = await readRepositoryRoots(f.client, "/workspace", "/workspace", directories, new AbortController().signal)
  assert.equal(f.created.length, 1)
  assert.equal(f.removed.length, 1)
  assert.equal(f.calls.length, 3)
  assert.equal([...result.values()].filter(Boolean).length, 250)
  assert.equal(result.get(directories[0]), undefined)
  assert.equal(result.get(directories.at(-1)!), "/workspace/repo")
  const longPaths = Array.from({ length: 80 }, (_, index) => `/workspace/repo/${index}-${"雪".repeat(900)}`)
  const output = (command: string) => frames([...command.matchAll(/'\/workspace\/repo\/[^']*'/g)].length)
  const bounded = actionClient(Array.from({ length: 80 }, () => ({ output })))
  assert.equal((await readRepositoryRoots(bounded.client, "/workspace", "/workspace", longPaths,
    new AbortController().signal)).size, 80)
  assert.ok(bounded.calls.length > 1)
  assert.ok(bounded.calls.every((call) => call.command.split("\n# Flat Review")[0].length <= 32_000))
  const invalidAction = actionClient([{ output: frames(1), truncated: true }])
  await assert.rejects(repositoryForFile(invalidAction.client, "/workspace", "/workspace", "repo/A.java",
    new AbortController().signal), /No Git/)
})

test("real ownership batches handle nested checkouts, linked worktrees, deleted parents, literal paths and symlink boundaries", async (t) => {
  const parent = join(tmpdir(), "opencode")
  mkdirSync(parent, { recursive: true })
  const temporary = realpathSync(mkdtempSync(join(parent, "flat-review-ownership-")))
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const workspace = join(temporary, "workspace")
  const first = join(workspace, "deep", "repo '雪\n")
  const nested = join(first, "nested")
  const outside = join(temporary, "outside")
  const linked = join(workspace, "linked")
  for (const directory of [first, nested, outside]) {
    mkdirSync(directory, { recursive: true })
    execFileSync("git", ["init", "--quiet", "-b", "main", directory])
  }
  execFileSync("git", ["-C", first, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--quiet", "--allow-empty", "-m", "Fixture"])
  execFileSync("git", ["-C", first, "worktree", "add", "--quiet", "--detach", linked])
  execFileSync("git", ["-C", first, "tag", "main"])
  symlinkSync(outside, join(workspace, "escape"))
  const directories = [join(first, "deleted", "parents"), nested, linked, workspace, join(workspace, "escape")]
  const f = actionClient([{ output: (command) => execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" }) }])
  const result = await readRepositoryRoots(f.client, workspace, workspace, directories, new AbortController().signal)
  assert.deepEqual([...result.values()], [first, nested, linked, undefined, undefined])
  assert.equal(f.calls.length, 1)
  assert.equal(existsSync(join(workspace, ".git")), false)
  const branchClient = actionClient([{ output: (command) => execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" }) }])
  assert.deepEqual(Object.values(await loadRepositoryBranches(branchClient.client, workspace, workspace, [first, nested, linked],
    new AbortController().signal)), ["main", "main", undefined])
  const alias = join(temporary, "alias")
  symlinkSync(workspace, alias)
  const aliased = actionClient([{ output: (command) => execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" }) }])
  assert.equal((await readRepositoryRoots(aliased.client, alias, alias, [join(alias, "linked")],
    new AbortController().signal)).get(join(alias, "linked")), join(alias, "linked"))
})
