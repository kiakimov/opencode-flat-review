import type { FileDiffInfo } from "@opencode/client"
import type { ComposerQuote, SessionScreen } from "@opencode/plugin/gui"
import { isLineSelected, lineRange, reviewQuote, type CommentContext, type LineSelection } from "./comments.ts"
import type { DiffLine } from "./diff.ts"
import { captureNoticeSelection, noticeForLine, overlapsNotice, type ReviewNotice } from "./notices.ts"

/** An uncommitted editor owns its original snapshot, independently of mounted diff rows. */
export interface PendingComment {
  id: string
  context: CommentContext
  file: Pick<FileDiffInfo, "file" | "patch">
  selection?: LineSelection
  preview: Pick<DiffLine, "old" | "next">[]
  /** Modifier clicks extend the quote without moving the editor from its initial source row. */
  anchor?: Pick<DiffLine, "old" | "next">
  quote: Omit<ComposerQuote, "commentID">
  text: string
}

export interface InlineCommentState {
  sessions: Record<string, PendingComment | undefined>
}

export function prepareComment(file: FileDiffInfo, base: FileDiffInfo, context: CommentContext,
  selection?: LineSelection, lines: readonly DiffLine[] = []): PendingComment {
  const preview = selection ? lines.filter((line) => isLineSelected(selection, selection.side === "deletions" ? line.old : line.next)) : []
  const quote = reviewQuote(file, context, selection ? lineRange(selection) : undefined, preview)
  const captured = selection ? captureNoticeSelection(selection, quote.text) : undefined
  if (selection && !captured) throw new Error("No selected source lines are available in this quote.")
  return {
    id: crypto.randomUUID(), context: { ...context }, file: { file: base.file, patch: base.patch },
    selection: captured && selection ? { ...captured, anchor: selection.anchor, end: selection.end } : undefined,
    preview: preview.filter((line) => isLineSelected(captured, captured?.side === "deletions" ? line.old : line.next))
      .map((line) => ({ old: line.old, next: line.next })),
    anchor: preview.length ? { old: preview.at(-1)!.old, next: preview.at(-1)!.next } : undefined,
    quote, text: "",
  }
}

export function matchesPending(pending: PendingComment, file: FileDiffInfo | undefined, context: CommentContext): boolean {
  return pending.context.sessionKey === context.sessionKey && pending.context.serverID === context.serverID &&
    pending.context.directory === context.directory && pending.context.root === context.root &&
    pending.file.file === file?.file && pending.file.patch === file.patch
}

export function pendingOverlaps(pending: PendingComment, notices: readonly ReviewNotice[]): boolean {
  if (!pending.selection) return notices.some((notice) => !notice.selection)
  return overlapsNotice(pending.selection, notices) || pending.preview.some((line) => noticeForLine(notices, line))
}

/** Commit exactly one frozen quote, without opening a second editor, replacing prompt text or sending. */
export function attachInlineComment(screen: SessionScreen,
  active: { sessionKey?: string; directory?: string; screen?: SessionScreen }, pending: PendingComment): ComposerQuote | undefined {
  if (!pending.text.trim() || active.sessionKey !== pending.context.sessionKey ||
    active.directory !== pending.context.directory || active.screen !== screen || !screen.composer.quotable()) return undefined
  const quote: ComposerQuote = {
    ...pending.quote, commentID: pending.id, comment: pending.text,
    source: { ...pending.quote.source, subject: `${pending.quote.source.subject} [review reference ${pending.id}]` },
  }
  screen.composer.attach(quote)
  return quote
}
