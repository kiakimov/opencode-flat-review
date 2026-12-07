import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { isReviewEvent, metadataRefreshPlan, pollingIntervalMs, stagingRefreshDue } from "../src/refresh.ts"

test("global and selected-workspace events refresh, including explicit undefined location", () => {
  assert.equal(isReviewEvent({ type: "plugin.updated" }, "/workspace"), true)
  assert.equal(isReviewEvent({ type: "config.updated", location: undefined }, "/workspace"), true)
  assert.equal(isReviewEvent({ type: "filesystem.changed", location: { directory: "/workspace" } }, "/workspace"), true)
  assert.equal(isReviewEvent({ type: "filesystem.changed", location: { directory: "/other" } }, "/workspace"), false)
  assert.equal(isReviewEvent({ type: "session.created" }, "/workspace"), false)
})

test("polling accepts whole seconds without allowing invalid or overflowing timers", () => {
  for (const [value, expected] of [["1", 1_000], ["5", 5_000], ["60", 60_000], ["2147483", 2_147_483_000]] as const) {
    assert.equal(pollingIntervalMs(value), expected)
  }
  for (const value of ["", " ", "0", "-1", "0.5", "1.5", "NaN", "Infinity", "invalid", "2147484", "1e100"]) {
    assert.equal(pollingIntervalMs(value), undefined, value)
  }
})

test("periodic refresh is opt-in and independent of event and focus refresh", () => {
  const gui = readFileSync(new URL("../src/gui.tsx", import.meta.url), "utf8")
  assert.match(gui, /pollingEnabled: false,\s+pollingIntervalSeconds: "5",\s+refreshOnEvents: true/)
  assert.match(gui, /pollingEnabled: Schema.Boolean,\s+pollingIntervalSeconds: Schema.String,\s+refreshOnEvents: Schema.Boolean/)
  assert.match(gui, /interval: prefs.value.pollingEnabled \? pollingIntervalMs\(prefs.value.pollingIntervalSeconds\) : undefined/)
  assert.match(gui, /events: prefs.value.refreshOnEvents/)
  assert.match(gui, /if \(!target.events\) return\s+if \(isReviewEvent\(details, target.directory\)\) refresh\(`event:\$\{details.type\}`\)/)
  assert.match(gui, /target.interval !== undefined && target.connected \? setInterval\([\s\S]*?\}, target.interval\) : undefined/)
  assert.match(gui, /const focus = \(\) => \{ if \(target.events\) refresh\("focus"\) \}/)
  assert.match(gui, /a.interval === b.interval && a.events === b.events/)
  assert.match(gui, /label="Periodic refresh" checked=\{ctx.stores.preferences.value.pollingEnabled\}/)
  assert.match(gui, /label="Refresh on events and focus" checked=\{ctx.stores.preferences.value.refreshOnEvents\}/)
  assert.match(gui, /label="Refresh interval \(seconds\)" value=\{ctx.stores.preferences.value.pollingIntervalSeconds\}/)
  assert.doesNotMatch(gui, /autoRefresh|target\.auto/)
})

test("unchanged snapshots sample staging every thirty seconds, changed snapshots immediately", () => {
  const files: [] = []
  assert.equal(stagingRefreshDue(files, files, 1_000, 6_000), false)
  assert.equal(stagingRefreshDue(files, files, 1_000, 30_999), false)
  assert.equal(stagingRefreshDue(files, files, 1_000, 31_000), true)
  assert.equal(stagingRefreshDue(files, [], 1_000, 1_001), true)
  assert.equal(stagingRefreshDue(undefined, files, 1_000, 1_001), true)
})

test("metadata policy avoids repeated unchanged helper reads and preserves explicit refreshes and ownership gating", () => {
  assert.deepEqual(metadataRefreshPlan(["polling"], true, false, false), {
    retryOwnership: false, waitForOwnership: false, branches: false, staging: false,
  })
  assert.equal(metadataRefreshPlan(["event:filesystem.changed"], true, false, false).branches, false)
  assert.equal(metadataRefreshPlan(["polling"], true, true, true).branches, true)
  assert.equal(metadataRefreshPlan(["focus"], true, false, false).branches, true)
  assert.equal(metadataRefreshPlan(["event:vcs.branch.updated"], true, false, false).branches, true)
  assert.equal(metadataRefreshPlan(["post-command"], true, false, false).staging, true)
  assert.equal(metadataRefreshPlan(["post-command-read"], true, false, false).staging, false)
  const manual = metadataRefreshPlan(["polling", "manual"], true, false, false)
  assert.equal(manual.retryOwnership, true)
  assert.equal(manual.waitForOwnership, true)
  assert.equal(manual.branches, false)
  assert.equal(manual.staging, false)
  assert.equal(metadataRefreshPlan(["post-command"], false, true, true).waitForOwnership, true)
})
