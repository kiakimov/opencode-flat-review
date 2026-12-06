import assert from "node:assert/strict"
import { test } from "node:test"
import { pruneExpansion, setExpanded, viewForWorkspace } from "../src/expansion.ts"

test("identically named files expand independently and remain expanded through refresh", () => {
  let state = setExpanded(new Map(), ["a/Example.java", "b/Example.java"], true)
  state = setExpanded(state, ["a/Example.java"], false)
  assert.equal(state.get("a/Example.java"), false)
  assert.equal(state.get("b/Example.java"), true)
  assert.equal(pruneExpansion(state, ["a/Example.java", "b/Example.java"]), state)
})

test("expand/collapse all affects only filtered files and removed files lose their state", () => {
  let state = setExpanded(new Map(), ["a", "b", "c"], true)
  state = setExpanded(state, ["a", "b"], false)
  assert.equal(state.get("c"), true)
  assert.deepEqual([...pruneExpansion(state, ["b", "c"])], [["b", false], ["c", true]])
})

test("the same expansion operation controls file and repository levels without changing filtered-out groups", () => {
  const files = ["repo-a/src/A.java", "repo-b/B.java"]
  const repositories = ["/workspace/repo-a", "/workspace/repo-b"]
  let fileExpansion = new Map<string, boolean>()
  let repositoryExpansion = new Map([["/workspace/filtered-out", true]])
  for (const open of [false, true]) {
    fileExpansion = setExpanded(fileExpansion, files, open)
    repositoryExpansion = setExpanded(repositoryExpansion, repositories, open)
    assert.equal(files.every((file) => fileExpansion.get(file) === open), true)
    assert.equal(repositories.every((repository) => repositoryExpansion.get(repository) === open), true)
    assert.equal(repositoryExpansion.get("/workspace/filtered-out"), true)
  }
})

test("view state follows workspace identity, not reconnecting client identity", () => {
  const workspace = JSON.stringify(["remote-server", "/workspace"])
  const saved = { workspace, query: "Example", actionsCollapsed: true, expansion: new Map([["a/Example.java", true]]),
    repositoryExpansion: new Map([["/workspace/a", false]]) }
  assert.equal(viewForWorkspace(saved, workspace), saved)
  const other = viewForWorkspace(saved, JSON.stringify(["other-server", "/workspace"]))
  assert.equal(other.query, "")
  assert.equal(other.actionsCollapsed, false)
  assert.equal(other.expansion.size, 0)
  assert.equal(other.repositoryExpansion.size, 0)
  assert.equal(viewForWorkspace(saved, JSON.stringify(["remote-server", "/other"])).expansion.size, 0)
  const initial = viewForWorkspace(undefined, workspace)
  assert.equal(initial.query, "")
  assert.equal(initial.actionsCollapsed, false)
  assert.equal(initial.expansion.size, 0)
  assert.equal(initial.repositoryExpansion.size, 0)
})
