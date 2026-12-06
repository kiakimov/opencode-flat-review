import { Option, Schema } from "effect"
import type { FileDiffInfo, OpenCodeEvent } from "@opencode/client"
import type { SessionScreen } from "@opencode/plugin/gui"
import { isLineSelected, lineRange, type LineSelection } from "./comments.ts"
import type { DiffLine } from "./diff.ts"

/** A plugin-owned quote and its reviewed block, retained independently of the current selection. */
export interface ReviewNotice {
  id: string
  file: string
  directory: string
  root: string
  patch: string
  selection?: LineSelection
  text: string
  subject: string
}

/** Window-local draft state survives panel/filter/group changes and plugin reloads, not an app-window reload. */
export interface NoticeState {
  sessions: Record<string, { items: ReviewNotice[]; lastSequence: number }>
}

/** Capture only numbered rows emitted by our quote formatter, including its context gaps and excerpt limit. */
export function captureNoticeSelection(selection: LineSelection, text: string): LineSelection | undefined {
  const numbers = new Set<number>()
  for (const row of text.split("\n")) {
    const match = /^(\d+): /.exec(row)
    if (!match) continue
    const number = Number(match[1])
    if (Number.isSafeInteger(number) && isLineSelected(selection, number)) numbers.add(number)
  }
  const sorted = [...numbers].sort((a, b) => a - b)
  if (!sorted.length) return undefined
  const ranges: { start: number; end: number }[] = []
  for (const number of sorted) {
    const previous = ranges.at(-1)
    if (previous && previous.end + 1 === number) previous.end = number
    else ranges.push({ start: number, end: number })
  }
  return { anchor: sorted[0], end: sorted.at(-1)!, side: selection.side, ranges }
}

export function noticesForFile(notices: readonly ReviewNotice[], file: Pick<FileDiffInfo, "file" | "patch">, directory: string, root: string | undefined): ReviewNotice[] {
  return notices.filter((notice) => notice.file === file.file && notice.directory === directory &&
    notice.root === root && notice.patch === file.patch)
}

export function noticeForLine(notices: readonly ReviewNotice[], line: Pick<DiffLine, "old" | "next">): ReviewNotice | undefined {
  return notices.find((notice) => notice.selection && isLineSelected(notice.selection, notice.selection.side === "deletions" ? line.old : line.next))
}

export function overlapsNotice(selection: LineSelection, notices: readonly ReviewNotice[]): boolean {
  const ranges = selection.ranges ?? [lineRange(selection)]
  return notices.some((notice) => {
    const savedSelection = notice.selection
    return savedSelection?.side === selection.side &&
      ranges.some((range) => (savedSelection.ranges ?? [lineRange(savedSelection)]).some((saved) =>
        range.start <= saved.end && saved.start <= range.end,
      ))
  })
}

export function buildNoticeAnchors(notices: readonly ReviewNotice[], lines: readonly DiffLine[]): Map<DiffLine, ReviewNotice> {
  const anchors = new Map<DiffLine, ReviewNotice>()
  for (const notice of notices) {
    const first = lines.find((line) => noticeForLine([notice], line))
    if (first) anchors.set(first, notice)
  }
  return anchors
}

export function noticeKey(quote: Pick<ReviewNotice, "text" | "subject">): string {
  return JSON.stringify([quote.text, quote.subject])
}

/** A removal may detach only a recorded quote owned by the active session, never another draft or prompt text. */
export function detachNotice(
  screen: SessionScreen,
  active: { sessionKey?: string; directory?: string; screen?: SessionScreen },
  scope: { sessionKey: string; directory: string },
  notice: ReviewNotice,
  current: readonly ReviewNotice[],
): boolean {
  if (active.sessionKey !== scope.sessionKey || active.directory !== scope.directory || active.screen !== screen ||
    notice.directory !== scope.directory || !current.some((item) => item.id === notice.id)) return false
  screen.composer.detach(notice.id)
  return true
}

const decodeMetadata = Schema.decodeUnknownOption(Schema.Struct({ comments: Schema.Array(Schema.Unknown) }))
const decodeQuote = Schema.decodeUnknownOption(Schema.Struct({
  type: Schema.Literal("quote"),
  text: Schema.String,
  source: Schema.Struct({ subject: Schema.String }),
}))

/** Clear only the quotes actually admitted, including a single-comment send; ignore unrelated prompts and replays. */
export function sentNotices(event: OpenCodeEvent, sessionID: string, lastSequence: number) {
  if (event.type !== "session.inbox.enqueued" || event.data.sessionID !== sessionID ||
    event.data.item.type !== "user" || event.durable.seq <= lastSequence) return undefined
  const keys = new Set<string>()
  const metadata = decodeMetadata(event.data.item.payload.metadata)
  if (Option.isSome(metadata)) {
    for (const value of metadata.value.comments) {
      const quote = decodeQuote(value)
      if (Option.isSome(quote)) keys.add(noticeKey({ text: quote.value.text, subject: quote.value.source.subject }))
    }
  }
  return { sequence: event.durable.seq, keys }
}

/** Apply an admission to the latest window state, with server/session and replay checks inside the mutation. */
export function applySent(state: NoticeState, serverID: string, event: OpenCodeEvent): void {
  if (event.type !== "session.inbox.enqueued") return
  const draft = state.sessions[`${serverID}\n${event.data.sessionID}`]
  if (!draft) return
  const sent = sentNotices(event, event.data.sessionID, draft.lastSequence)
  if (!sent) return
  draft.lastSequence = sent.sequence
  draft.items = draft.items.filter((notice) => !sent.keys.has(noticeKey(notice)))
}
