import assert from "node:assert/strict"
import { test } from "node:test"
import type { OpenCodeClient } from "@opencode/client"
import { repositoryForFile } from "../src/file-actions.ts"

function fixture(repository: string, vcs: string | null = "git") {
  const requests: string[] = []
  const client = {
    location: { get: async (input: { location: { directory: string } }) => {
      requests.push(input.location.directory)
      return { project: { id: "native-repository", directory: repository } }
    } },
    project: { list: async () => [{ id: "native-repository", vcs: vcs ?? undefined }] },
  } as unknown as Pick<OpenCodeClient, "location" | "project">
  return { client, requests }
}

test("repository actions resolve deep paths through public discovery, not the first segment", async () => {
  const { client, requests } = fixture("/workspace/services/group/backend")
  const root = await repositoryForFile(client, "/workspace", "services/group/backend/src/Example.java", new AbortController().signal)
  assert.equal(root, "/workspace/services/group/backend")
  assert.deepEqual(requests, ["/workspace/services/group/backend/src"])
})

test("ordinary repositories resolve to themselves; non-Git or escaping targets cannot launch", async () => {
  assert.equal(await repositoryForFile(fixture("/workspace").client, "/workspace", "Example.java", new AbortController().signal), "/workspace")
  await assert.rejects(repositoryForFile(fixture("/outside").client, "/workspace", "x", new AbortController().signal), /No Git/)
  await assert.rejects(repositoryForFile(fixture("/workspace-elsewhere").client, "/workspace", "x", new AbortController().signal), /No Git/)
  await assert.rejects(repositoryForFile(fixture("/workspace", "hg").client, "/workspace", "x", new AbortController().signal), /No Git/)
  await assert.rejects(repositoryForFile(fixture("/workspace", null).client, "/workspace", "x", new AbortController().signal), /No Git/)
  await assert.rejects(repositoryForFile(fixture("/workspace").client, "/workspace", "../x", new AbortController().signal), /outside/)
})
