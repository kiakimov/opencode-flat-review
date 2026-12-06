import { diffWordsWithSpace } from "diff"
import { sourceText, type DiffLine } from "./diff.ts"

/** Match native word-line emphasis: one interval from the first to last changed token per side. */
export function changedFragments(lines: readonly DiffLine[]): Map<DiffLine, { start: number; end: number }> {
  const result = new Map<DiffLine, { start: number; end: number }>()
  const deadline = Date.now() + 25
  let removed: DiffLine[] = []
  let added: DiffLine[] = []
  const flush = () => {
    // shortcut: pair replacement rows by position; add similarity matching if reordered blocks need finer emphasis.
    for (let index = 0; index < Math.min(removed.length, added.length); index++) {
      if (Date.now() >= deadline) break
      const before = sourceText(removed[index])
      const after = sourceText(added[index])
      // Cosmetic work is bounded; expensive/long pairs keep their ordinary full-row background.
      if (before.length > 1_000 || after.length > 1_000) continue
      const changes = diffWordsWithSpace(before, after, { timeout: 5, maxEditLength: 200 })
      if (!changes) continue
      for (const [line, side] of [[removed[index], "removed"], [added[index], "added"]] as const) {
        let offset = 0
        let start = -1
        let end = 0
        for (const change of changes) {
          if (side === "removed" ? change.added : change.removed) continue
          if (change[side]) {
            if (start < 0) start = offset
            end = offset + change.value.length
          }
          offset += change.value.length
        }
        if (start >= 0) result.set(line, { start, end })
      }
    }
    removed = []
    added = []
  }
  for (const line of lines) {
    if (line.kind === "removed") removed.push(line)
    else if (line.kind === "added") added.push(line)
    else if (line.text !== "\\ No newline at end of file") flush()
  }
  flush()
  return result
}
