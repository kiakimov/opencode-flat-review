import assert from "node:assert/strict"
import { test } from "node:test"
import type { FileDiffInfo, OpenCodeClient } from "@opencode/client"
import { loadRepositoryBranches, repositoryGroups, repositoryPathParts, repositoryRelativePath, resolveRepositories } from "../src/repositories.ts"

test("grouping resolves deep repository roots, shares directory lookups and retains failed files", async () => {
  const requests: string[] = []
  const client = {
    location: { get: async ({ location }: { location: { directory: string } }) => {
      requests.push(location.directory)
      if (location.directory.endsWith("/missing")) throw new Error("Missing parent")
      const repository = location.directory.includes("/deep/") ? "/workspace/deep/team/repo" : "/workspace/other/repo"
      return { project: { id: repository, directory: repository } }
    } },
    project: { list: async () => [{ id: "/workspace/deep/team/repo", vcs: "git" }, { id: "/workspace/other/repo", vcs: "git" }] },
  } as unknown as Pick<OpenCodeClient, "location" | "project">
  const paths = ["deep/team/repo/src/A.java", "deep/team/repo/src/B.java", "other/repo/A.java", "missing/A.java"]
  const roots = await resolveRepositories(client, "/workspace", paths, new AbortController().signal)
  assert.equal(requests.length, 3)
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
  await assert.rejects(resolveRepositories({} as OpenCodeClient, "/workspace", ["file.java"], controller.signal))
})

test("grouped paths omit the discovered repository prefix without changing flat or unresolved paths", () => {
  const file = "services/team/repo/src/Example.java"
  assert.equal(repositoryRelativePath("/workspace", "/workspace/services/team/repo", file), "src/Example.java")
  assert.equal(repositoryRelativePath("/workspace", undefined, file), file)
  assert.equal(repositoryRelativePath("/workspace", "", file), file)
  assert.equal(repositoryRelativePath("/workspace", "/workspace/services/team/repo-extra", file), file)
  assert.equal(repositoryRelativePath("/workspace", "/workspace", "src/Example.java"), "src/Example.java")
})

test("directory discovery is bounded to four concurrent requests", async () => {
  let active = 0
  let peak = 0
  const client = {
    location: { get: async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => setImmediate(resolve))
      active--
      return { project: { id: "repo", directory: "/workspace/repo" } }
    } },
    project: { list: async () => [{ id: "repo", vcs: "git" }] },
  } as unknown as Pick<OpenCodeClient, "location" | "project">
  const files = Array.from({ length: 10 }, (_, index) => `repo/dir-${index}/file.java`)
  const repositories = await resolveRepositories(client, "/workspace", files, new AbortController().signal)
  assert.equal(peak, 4)
  assert.equal(Object.values(repositories).every((root) => root === "/workspace/repo"), true)
})

test("branch metadata is shared by checkout and never substitutes the default branch", async () => {
  const requests: string[] = []
  const client = {
    vcs: { get: async ({ location }: { location: { directory: string } }) => {
      requests.push(location.directory)
      return { data: { provider: "git", branch: location.directory.endsWith("/a") ?
        { current: "features/PR-1245", default: "main" } : { default: "main" } } }
    } },
  } as unknown as Pick<OpenCodeClient, "vcs" | "event">
  const branches = await loadRepositoryBranches(client, ["/workspace/a", "/workspace/b", "/workspace/a"], new AbortController().signal)
  assert.deepEqual(requests, ["/workspace/a", "/workspace/b"])
  assert.equal(branches["/workspace/a"], "features/PR-1245")
  assert.equal(branches["/workspace/b"], undefined)
})

test("one failed branch lookup does not lose other checkouts and cancellation rejects partial metadata", async () => {
  const controller = new AbortController()
  const client = {
    vcs: { get: async ({ location }: { location: { directory: string } }) => {
      if (location.directory.endsWith("/failed")) throw new Error("Unavailable branch")
      return { data: { provider: "git", branch: { current: "main" } } }
    } },
  } as unknown as Pick<OpenCodeClient, "vcs" | "event">
  const branches = await loadRepositoryBranches(client, ["/workspace/a", "/workspace/failed"], controller.signal)
  assert.equal(branches["/workspace/a"], "main")
  assert.equal(branches["/workspace/failed"], undefined)
  controller.abort()
  await assert.rejects(loadRepositoryBranches(client, ["/workspace/a"], controller.signal))
  const cancelled = new AbortController()
  const aborting = { vcs: { get: async () => {
    cancelled.abort()
    return { data: { provider: "git", branch: { current: "stale" } } }
  } } } as unknown as Pick<OpenCodeClient, "vcs" | "event">
  await assert.rejects(loadRepositoryBranches(aborting, ["/workspace/a"], cancelled.signal))
})

test("branch requests are bounded to four concurrent checkouts", async () => {
  let active = 0
  let peak = 0
  const client = {
    vcs: { get: async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => setImmediate(resolve))
      active--
      return { data: { provider: "git", branch: { current: "main" } } }
    } },
  } as unknown as Pick<OpenCodeClient, "vcs" | "event">
  const roots = Array.from({ length: 10 }, (_, index) => `/workspace/repo-${index}`)
  const branches = await loadRepositoryBranches(client, roots, new AbortController().signal)
  assert.equal(peak, 4)
  assert.equal(Object.values(branches).every((branch) => branch === "main"), true)
})

test("a checkout deadline does not cancel successful branches from the same batch", async (t) => {
  const deadlines: AbortController[] = []
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    assert.equal(milliseconds, 20_000)
    const controller = new AbortController()
    deadlines.push(controller)
    return controller.signal
  })
  const outer = new AbortController()
  const client = {
    vcs: { get: async ({ location }: { location: { directory: string } }, options: { signal: AbortSignal }) => {
      if (location.directory.endsWith("/slow")) {
        await new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })
        })
      }
      return { data: { provider: "git", branch: { current: "main" } } }
    } },
  } as unknown as Pick<OpenCodeClient, "vcs" | "event">
  const pending = loadRepositoryBranches(client, ["/workspace/fast", "/workspace/slow"], outer.signal)
  assert.equal(deadlines.length, 2)
  deadlines[1].abort(new Error("Checkout timed out"))
  const branches = await pending
  assert.equal(branches["/workspace/fast"], "main")
  assert.equal(branches["/workspace/slow"], undefined)
  assert.equal(outer.signal.aborted, false)
})

test("cold checkout branches await activation, ignore foreign events and release the subscription", async () => {
  let active = false
  let closed = 0
  let reads = 0
  const client = {
    vcs: { get: async () => {
      reads++
      return { data: active ? { provider: "git", branch: { current: "feature" } } : { branch: {} } }
    } },
    event: { subscribe: () => (async function* () {
      try {
        yield { type: "server.connected" }
        yield { type: "plugin.updated", location: { directory: "/workspace/other" } }
        active = true
        yield { type: "plugin.updated", location: { directory: "/workspace/a" } }
      } finally {
        closed++
      }
    })() },
  } as unknown as Pick<OpenCodeClient, "vcs" | "event">
  const branches = await loadRepositoryBranches(client, ["/workspace/a"], new AbortController().signal)
  assert.equal(branches["/workspace/a"], "feature")
  assert.equal(reads, 3)
  assert.equal(closed, 1)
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
