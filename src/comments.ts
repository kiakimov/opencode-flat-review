import type { FileDiffInfo } from "@opencode/client"
import type { ComposerQuote, LineRange } from "@opencode/plugin/gui"
import { parsePatch, type DiffLine } from "./diff.ts"

export interface LineSelection {
  anchor: number
  end: number
  side: "additions" | "deletions"
  ranges?: readonly Pick<LineRange, "start" | "end">[]
}

export interface CommentContext {
  sessionKey: string
  serverID: string
  directory: string
  root: string
}

/** Keep original coordinates when extending a deletion selection into unchanged context. */
export function linePoint(line: DiffLine, preferred: LineSelection["side"]): { side: LineSelection["side"]; line: number } | undefined {
  const number = preferred === "deletions" ? line.old : line.next
  const fallback = preferred === "deletions" ? line.next : line.old
  if (number !== undefined) return { side: preferred, line: number }
  if (fallback !== undefined) return { side: preferred === "deletions" ? "additions" : "deletions", line: fallback }
  return undefined
}

/** Shift-selection stays on one diff side so deleted lines never become current-file coordinates. */
export function selectLines(previous: LineSelection | undefined, side: LineSelection["side"], line: number, extend: boolean): LineSelection {
  if (!Number.isSafeInteger(line) || line < 1) throw new Error("Select a source line.")
  return { anchor: extend && previous?.side === side ? previous.anchor : line, end: line, side }
}

export function lineRange(selection: LineSelection): LineRange {
  const ranges = selection.ranges ?? [{ start: Math.min(selection.anchor, selection.end), end: Math.max(selection.anchor, selection.end) }]
  return { start: Math.min(...ranges.map((range) => range.start)), end: Math.max(...ranges.map((range) => range.end)), side: selection.side }
}

export function isLineSelected(selection: LineSelection | undefined, line: number | undefined): boolean {
  if (!selection || line === undefined) return false
  return selection.ranges ? selection.ranges.some((range) => line >= range.start && line <= range.end) :
    line >= Math.min(selection.anchor, selection.end) && line <= Math.max(selection.anchor, selection.end)
}

/** Split or merge intervals without allocating every line in a potentially very large Shift range. */
export function toggleLine(previous: LineSelection | undefined, side: LineSelection["side"], line: number): LineSelection | undefined {
  const point = selectLines(undefined, side, line, false)
  if (!previous || previous.side !== side) return point
  const ranges = previous.ranges ?? [lineRange(previous)]
  const selected = isLineSelected(previous, line)
  const changed: Pick<LineRange, "start" | "end">[] = []
  for (const range of ranges) {
    if (line < range.start || line > range.end) changed.push({ start: range.start, end: range.end })
    else {
      if (range.start < line) changed.push({ start: range.start, end: line - 1 })
      if (line < range.end) changed.push({ start: line + 1, end: range.end })
    }
  }
  if (!selected) changed.push({ start: line, end: line })
  if (!changed.length) return undefined
  changed.sort((a, b) => a.start - b.start)
  const merged: Pick<LineRange, "start" | "end">[] = []
  for (const range of changed) {
    const last = merged.at(-1)
    if (last && last.end + 1 >= range.start) last.end = Math.max(last.end, range.end)
    else merged.push(range)
  }
  return { ...point, ranges: merged }
}

/** Ordinary clicks move the comment; Command toggles rows; Shift selects an anchored block. */
export function clickLines(previous: LineSelection | undefined, side: LineSelection["side"], line: number, extend: boolean, additive: boolean): LineSelection | undefined {
  if (extend) return selectLines(previous, side, line, true)
  if (additive) return toggleLine(previous, side, line)
  if (previous?.side === side && lineRange(previous).start === line && lineRange(previous).end === line) return undefined
  return selectLines(undefined, side, line, false)
}

/** Quote the reviewed snapshot, not a later filesystem read or the wrong side of a deletion. */
export function reviewQuote(file: FileDiffInfo, context: CommentContext, selection?: LineRange, preview?: readonly DiffLine[]): Omit<ComposerQuote, "commentID"> {
  let text = `File: ${file.file}`
  let label = file.file
  if (selection) {
    if (!Number.isSafeInteger(selection.start) || !Number.isSafeInteger(selection.end) ||
      selection.start < 1 || selection.end < selection.start || selection.endSide && selection.endSide !== selection.side) {
      throw new Error("Select a range on one side of the diff.")
    }
    const side = selection.side === "deletions" ? "original" : "modified"
    const lines = (preview ?? parsePatch(file.patch, 2_000).lines).flatMap((line) => {
      const number = side === "original" ? line.old : line.next
      return number !== undefined && number >= selection.start && number <= selection.end ? [{ number, text: line.text.slice(1) }] : []
    })
    if (lines[0]?.number !== selection.start || lines.at(-1)?.number !== selection.end) {
      throw new Error("The selected lines are no longer in this preview. Select them again.")
    }
    label += `:${selection.start}${selection.end === selection.start ? "" : `–${selection.end}`} (${side})`
    const excerpt: string[] = []
    let previous: number | undefined
    let size = 0
    for (const line of lines) {
      if (previous !== undefined && line.number !== previous + 1) excerpt.push("…")
      const entry = `${line.number}: ${line.text}`
      excerpt.push(entry.slice(0, Math.max(0, 20_000 - size)))
      size += entry.length + 1
      if (size >= 20_000) {
        excerpt.push("[Excerpt truncated]")
        break
      }
      previous = line.number
    }
    text = excerpt.join("\n")
  }
  return {
    type: "quote",
    text,
    source: {
      label,
      icon: "review",
      subject: `uncommitted review of ${JSON.stringify(label)} in ${JSON.stringify(context.root)} ` +
        `(session directory ${JSON.stringify(context.directory)}, server ${JSON.stringify(context.serverID)})`,
    },
  }
}
