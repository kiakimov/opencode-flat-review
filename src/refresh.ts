/** Global events affect the current workspace too; an optional absent location is not a foreign location. */
export function isReviewEvent(event: { type: string; location?: { directory: string } }, directory: string) {
  if (event.location && event.location.directory !== directory) return false
  return ["filesystem.changed", "plugin.updated", "config.updated", "vcs.branch.updated", "session.idle"].includes(event.type)
}

/** Invalid edits must not turn a polling timer into a rapid refresh loop. */
export function pollingIntervalMs(value: string): number | undefined {
  const seconds = Number(value)
  const milliseconds = seconds * 1_000
  return Number.isInteger(seconds) && seconds >= 1 && milliseconds <= 2_147_483_647 ? milliseconds : undefined
}

/** Unchanged working patches do not require a helper session on every refresh. */
export function stagingRefreshDue(previous: readonly FileDiffInfo[] | undefined, next: readonly FileDiffInfo[], sampledAt: number, now: number) {
  return previous !== next || now - sampledAt >= 30_000
}

/** Keep refresh scheduling decisions shared with tests; ownership completion starts its own metadata reads. */
export function metadataRefreshPlan(
  reasons: readonly string[], ownershipReady: boolean, branchesDue: boolean, stagingDue: boolean,
) {
  const retryOwnership = reasons.includes("manual")
  const afterMutation = reasons.includes("post-command")
  const waitForOwnership = retryOwnership || !ownershipReady
  return {
    retryOwnership,
    waitForOwnership,
    branches: !waitForOwnership && (branchesDue || afterMutation ||
      reasons.includes("focus") || reasons.includes("event:vcs.branch.updated")),
    staging: !waitForOwnership && (stagingDue || afterMutation),
  }
}
import type { FileDiffInfo } from "@opencode/client"
