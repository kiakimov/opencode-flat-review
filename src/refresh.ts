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
import type { FileDiffInfo } from "@opencode/client"
