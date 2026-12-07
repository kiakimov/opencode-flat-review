import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { batch, createMemo, createRoot, createSignal } from "solid-js"
import { createLatest } from "@opencode/plugin/gui"
import type { FileDiffInfo } from "@opencode/client"
import { ReviewDataSource, type ReviewTarget } from "../src/data-source.ts"
import { metadataRefreshPlan } from "../src/refresh.ts"

// Keep this DOM-free regression tied to the panel's ownership gates and single refresh entry point.
const gui = readFileSync(new URL("../src/gui.tsx", import.meta.url), "utf8")
assert.match(gui, /source.subscribe\(\(next\) => batch\(/)
assert.match(gui, /metadataReady\(\) && branchRoots\(\) !== "\[\]"/)
assert.match(gui, /paths: current.paths, attempt: current.attempt/)
assert.doesNotMatch(gui, /source.refresh\("manual"\)\.then/)
assert.match(gui, /if \(plan.waitForOwnership\) \{[\s\S]*?setBranchQueued\(false\)[\s\S]*?setStagingQueued\(false\)/)
assert.match(gui, /if \(plan.staging\) requestStaging/)

const row: FileDiffInfo = { file: "repo/A.java", status: "modified", patch: "", additions: 1, deletions: 1 }
let finishRead!: () => void
const target = {
  serverID: "server", directory: "/workspace", connected: true,
  client: {
    vcs: {
      get: async () => ({ data: { provider: "git" } }),
      status: async () => ({ data: [row] }),
      diff: () => new Promise((resolve) => { finishRead = () => resolve({ data: [row] }) }),
    },
    location: { get: async () => ({ project: { directory: "/workspace" } }) },
  },
} as unknown as ReviewTarget
const source = new ReviewDataSource()
const ownership: ((roots?: string) => void)[] = []
let branchReads = 0
let indexReads = 0
let ownershipReads = 0
let currentRoots!: () => string
let dispose!: () => void
const settle = () => new Promise((resolve) => setImmediate(resolve))

createRoot((stop) => {
  dispose = stop
  const [state, setState] = createSignal(source.state)
  const [attempt, setAttempt] = createSignal(0)
  const paths = createMemo(() => JSON.stringify(state().files.map((file) => file.file)))
  const root = createMemo(() => state().root)
  const membership = createLatest(() => !!root() && { paths: paths(), attempt: attempt() }, (current) => {
    ownershipReads++
    return new Promise<{ paths: string; attempt: number; roots: string }>((resolve) => {
      ownership.push((roots = '["/workspace/repo"]') => resolve({ ...current, roots }))
    })
  })
  const ready = createMemo(() => !!membership.latest && !membership.loading &&
    membership.latest.paths === paths() && membership.latest.attempt === attempt())
  const roots = createMemo(() => membership.latest?.roots ?? "[]")
  currentRoots = roots
  const [branchRevision, setBranchRevision] = createSignal(0)
  const [indexRevision, setIndexRevision] = createSignal(0)
  createLatest(() => ready() && roots() !== "[]" && { roots: roots(), revision: branchRevision() },
    async () => { branchReads++ })
  createLatest(() => ready() && roots() !== "[]" && { roots: roots(), revision: indexRevision() },
    async () => { indexReads++ })
  source.subscribe((next) => batch(() => {
    setState(next)
    if (next.status !== "ready" || next.refreshing) return
    const plan = metadataRefreshPlan(next.refreshReasons ?? [], ready(), false, false)
    if (plan.retryOwnership) setAttempt((value) => value + 1)
    if (plan.waitForOwnership) return
    if (plan.branches) setBranchRevision((value) => value + 1)
    if (plan.staging) setIndexRevision((value) => value + 1)
  }))
})

try {
  source.setTarget(target)
  await settle()
  finishRead()
  await source.refresh()
  await settle()
  assert.equal(ownershipReads, 1)
  assert.equal(branchReads, 0)
  ownership.shift()!()
  await settle()
  assert.equal(branchReads, 1)
  assert.equal(indexReads, 1)

  const manual = source.refresh("manual")
  await settle()
  assert.equal(ownershipReads, 1, "manual retry must wait for the working-tree read")
  finishRead()
  await manual
  await settle()
  assert.equal(ownershipReads, 2)
  assert.equal(branchReads, 1, "the previous ownership result must not start another metadata pass")
  ownership.shift()!()
  await settle()
  assert.equal(branchReads, 2)
  assert.equal(indexReads, 2)

  const event = source.refresh("focus")
  assert.equal(source.refresh("manual"), event)
  await settle()
  finishRead()
  await event
  await settle()
  ownership.shift()!()
  await settle()
  assert.equal(ownershipReads, 3)
  assert.equal(branchReads, 3)
  assert.equal(indexReads, 3)

  const mutation = source.refreshAfterCommand()
  await settle()
  finishRead()
  await mutation
  await settle()
  assert.equal(ownershipReads, 3)
  assert.equal(branchReads, 4)
  assert.equal(indexReads, 4, "unchanged patches still need a forced post-mutation index read")
  const periodic = source.refresh("polling")
  await settle()
  finishRead()
  await periodic
  await settle()
  assert.equal(branchReads, 4, "unchanged automatic refresh must not create another branch helper")
  assert.equal(indexReads, 4)
  const failedOwnership = source.refresh("manual")
  await settle()
  finishRead()
  await failedOwnership
  await settle()
  ownership.shift()!("[]")
  await settle()
  assert.equal(currentRoots(), "[]", "a failed current batch must remove stale actionable ownership")
  assert.equal(indexReads, 4)
  const retry = source.refresh("manual")
  await settle()
  finishRead()
  await retry
  await settle()
  ownership.shift()!()
  await settle()
  assert.equal(branchReads, 5)
  assert.equal(indexReads, 5, "a later successful ownership retry must resume index reads exactly once")
} finally {
  source.dispose()
  dispose()
}
