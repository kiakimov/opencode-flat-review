import assert from "node:assert/strict"
import { test } from "node:test"
import type { FileDiffInfo, OpenCodeClient } from "@opencode/client"
import { loadRepositoryBranches, repositoryGroups, repositoryPathParts, repositoryRelativePath, resolveRepositories } from "../src/repositories.ts"
import { actionClient } from "./action-fixture.ts"

test("grouping resolves deep repository roots, shares directory lookups and retains failed files", async () => {
  const f = actionClient([{ output: "/workspace\n\0/workspace/deep/team/repo\n\0" + "0\0/workspace/other/repo\n\0" + "0\0\0" + "128\0" }])
  const paths = ["deep/team/repo/src/A.java", "deep/team/repo/src/B.java", "other/repo/A.java", "missing/A.java"]
  const roots = await resolveRepositories(f.client, "/workspace", "/workspace", paths, new AbortController().signal)
  assert.equal(f.calls.length, 1)
  assert.equal(f.created.length, 1)
  const files = paths.map((file) => ({ file } as FileDiffInfo))
  const groups = repositoryGroups(files, roots)
  assert.deepEqual([...groups.keys()], ["/workspace/deep/team/repo", "/workspace/other/repo", ""])
  assert.equal(groups.get("/workspace/deep/team/repo")?.length, 2)
  assert.deepEqual(groups.get(""), ["missing/A.java"])
  assert.equal([...groups.values()].flat().length, files.length)
})

test("cancelled grouping cannot complete with partial memberships", async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(resolveRepositories({} as OpenCodeClient, "/workspace", "/workspace", ["file.java"], controller.signal))
})

test("grouped paths omit the discovered repository prefix without changing flat or unresolved paths", () => {
  const file = "services/team/repo/src/Example.java"
  assert.equal(repositoryRelativePath("/workspace", "/workspace/services/team/repo", file), "src/Example.java")
  assert.equal(repositoryRelativePath("/workspace", undefined, file), file)
  assert.equal(repositoryRelativePath("/workspace", "", file), file)
  assert.equal(repositoryRelativePath("/workspace", "/workspace/services/team/repo-extra", file), file)
  assert.equal(repositoryRelativePath("/workspace", "/workspace", "src/Example.java"), "src/Example.java")
})

test("many source directories use one bounded shell batch and no per-directory API requests", async () => {
  const files = Array.from({ length: 28 }, (_, index) => `repo/dir-${index}/file.java`)
  const f = actionClient([{ output: "/workspace\n\0" + files.map(() => "/workspace/repo\n\0" + "0\0").join("") }])
  const repositories = await resolveRepositories(f.client, "/workspace", "/workspace", files, new AbortController().signal)
  assert.equal(f.calls.length, 1)
  assert.equal(f.created.length, 1)
  assert.equal(f.removed.length, 1)
  assert.equal(Object.values(repositories).every((root) => root === "/workspace/repo"), true)
})

test("empty or unsafe file lists never start an ownership helper", async () => {
  const f = actionClient()
  assert.deepEqual(await resolveRepositories(f.client, "/workspace", "/workspace", [], new AbortController().signal), {})
  assert.deepEqual(await resolveRepositories(f.client, "/workspace", "/workspace", ["../escape"], new AbortController().signal), { "../escape": undefined })
  assert.equal(f.created.length, 0)
})

test("ownership helper failures publish an honest unresolved map rather than leaving old memberships current", async () => {
  const f = actionClient()
  f.client.session.create = async () => { throw new Error("Helper unavailable") }
  assert.deepEqual(await resolveRepositories(f.client, "/workspace", "/workspace", ["repo/A.java"],
    new AbortController().signal), { "repo/A.java": undefined })
})

test("branch metadata is shared by checkout and detached HEAD never substitutes a default branch", async () => {
  const f = actionClient([{ output: "refs/heads/features/PR-1245\n\0" + "0\0\0" + "1\0" }])
  const branches = await loadRepositoryBranches(f.client, "/workspace", "/workspace",
    ["/workspace/a", "/workspace/b", "/workspace/a"], new AbortController().signal)
  assert.equal(f.calls.length, 1)
  assert.equal(f.created.length, 1)
  assert.equal(f.removed.length, 1)
  assert.equal(branches["/workspace/a"], "features/PR-1245")
  assert.equal(branches["/workspace/b"], undefined)
})

test("one failed branch lookup does not lose other checkouts and cancellation rejects partial metadata", async () => {
  const controller = new AbortController()
  const f = actionClient([{ output: "refs/heads/main\n\0" + "0\0\0" + "128\0" }])
  const branches = await loadRepositoryBranches(f.client, "/workspace", "/workspace", ["/workspace/a", "/workspace/failed"], controller.signal)
  assert.equal(branches["/workspace/a"], "main")
  assert.equal(branches["/workspace/failed"], undefined)
  controller.abort()
  await assert.rejects(loadRepositoryBranches(f.client, "/workspace", "/workspace", ["/workspace/a"], controller.signal))
})

test("branch reads need one shell batch and no VCS provider activation for any checkout", async () => {
  const roots = Array.from({ length: 10 }, (_, index) => `/workspace/repo-${index}`)
  const f = actionClient([{ output: roots.map(() => "refs/heads/main\n\0" + "0\0").join("") }])
  const branches = await loadRepositoryBranches(f.client, "/workspace", "/workspace", roots, new AbortController().signal)
  assert.equal(f.calls.length, 1)
  assert.equal(Object.values(branches).every((branch) => branch === "main"), true)
  assert.equal(f.streams(), 0)
})

test("the branch batch deadline releases waiting and cleans the helper without cancelling the caller", async (t) => {
  const original = AbortSignal.timeout
  const deadline = new AbortController()
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    return milliseconds === 20_000 ? deadline.signal : original(milliseconds)
  })
  const outer = new AbortController()
  const f = actionClient([{ hold: true }])
  const pending = loadRepositoryBranches(f.client, "/workspace", "/workspace", ["/workspace/a"], outer.signal)
  await new Promise((resolve) => setImmediate(resolve))
  deadline.abort(new Error("Batch timed out"))
  const branches = await pending
  assert.equal(branches["/workspace/a"], undefined)
  assert.equal(outer.signal.aborted, false)
  assert.equal(f.removed.length, 1)
  assert.equal(f.removed[0].signal?.aborted, false)
  assert.equal(f.streams(), 0)
})

test("malformed, truncated and failed branch batches leave unavailable metadata rather than partial guesses", async () => {
  for (const outcome of [
    { output: "main\n\0" },
    { output: "main\n\0wrong\0" },
    { output: "main\n\0" + "0\0", truncated: true },
    { exit: 2 },
  ]) {
    const f = actionClient([outcome])
    assert.deepEqual(await loadRepositoryBranches(f.client, "/workspace", "/workspace", ["/workspace/a"], new AbortController().signal), {
      "/workspace/a": undefined,
    })
    assert.equal(f.removed.length, 1)
  }
  const empty = actionClient()
  assert.deepEqual(await loadRepositoryBranches(empty.client, "/workspace", "/workspace", [], new AbortController().signal), {})
  assert.equal(empty.created.length, 0)
})

test("flat directory emphasis uses the discovered repository segment without rewriting paths", () => {
  assert.deepEqual(repositoryPathParts("/workspace", "/workspace/deep/team/repo", "deep/team/repo/src/A.java"),
    ["deep/team/", "repo", "/src/"])
  assert.deepEqual(repositoryPathParts("/workspace", "/workspace/repo", "repo/A.java"), ["", "repo", "/"])
  assert.deepEqual(repositoryPathParts("/workspace", undefined, "repo/src/A.java"), ["repo/src/", "", ""])
  assert.deepEqual(repositoryPathParts("/workspace", "/workspace/repo", "repo-other/A.java"), ["repo-other/", "", ""])
  assert.deepEqual(repositoryPathParts("/workspace/repo", "/workspace/repo", "src/A.java"), ["src/", "", ""])
  assert.deepEqual(repositoryPathParts("/workspace/repo", "/workspace/repo", "A.java"), ["", "", ""])
})
