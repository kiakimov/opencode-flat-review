import assert from "node:assert/strict"
import { test } from "node:test"
import type { FileDiffInfo } from "@opencode/client"
import type { ComposerQuote, SessionScreen } from "@opencode/plugin/gui"
import { parsePatch } from "../src/diff.ts"
import { attachInlineComment, matchesPending, pendingOverlaps, prepareComment, type InlineCommentState } from "../src/inline-comments.ts"
import type { ReviewNotice } from "../src/notices.ts"

const file: FileDiffInfo = {
  file: "repo/Example.java", patch: "@@ -10,2 +10,3 @@\n before\n-old\n+new\n+last\n",
  additions: 2, deletions: 1, status: "modified",
}
const context = { sessionKey: "server\nsession", serverID: "server", directory: "/workspace", root: "/workspace" }
const lines = parsePatch(file.patch).lines
const prepare = () => prepareComment(file, file, context, { anchor: 11, end: 12, side: "additions" }, lines)

test("opening and cancelling an inline editor do not touch the native draft", () => {
  const state: InlineCommentState = { sessions: {} }
  const pending = prepare()
  state.sessions[context.sessionKey] = pending
  assert.equal(pending.text, "")
  assert.equal(pending.quote.text, "11: new\n12: last")
  delete state.sessions[context.sessionKey]
  assert.equal(state.sessions[context.sessionKey], undefined)
})

test("inline drafts retain text and the frozen selection independently of diff mounts", () => {
  const state: InlineCommentState = { sessions: { [context.sessionKey]: prepare() } }
  state.sessions[context.sessionKey]!.text = "Keep this draft"
  // Rendering/filter/group state owns no part of the window-local draft.
  const restored = state.sessions[context.sessionKey]!
  const original = restored.quote.text
  const changed = { ...file, patch: file.patch.replace("+new", "+changed") }
  assert.equal(matchesPending(restored, changed, context), false)
  assert.equal(matchesPending(restored, undefined, context), false)
  assert.equal(restored.text, "Keep this draft")
  assert.equal(restored.quote.text, original)
  assert.equal(matchesPending(restored, file, context), true)
  for (const field of ["sessionKey", "serverID", "directory", "root"] as const) {
    assert.equal(matchesPending(restored, file, { ...context, [field]: "other" }), false)
  }
})

test("Comment attaches one snapshot with its typed text and no native focus or send", () => {
  const attached: ComposerQuote[] = []
  const screen = { composer: {
    quotable: () => true,
    attach: (quote: ComposerQuote) => attached.push(quote),
    focus: () => assert.fail("Inline comments must not open the native popup."),
    send: () => assert.fail("Comment is not Send."),
    setText: () => assert.fail("Preserve the prompt."),
  } } as unknown as SessionScreen
  const pending = prepare()
  pending.text = "  Review this\nplease  "
  const quote = attachInlineComment(screen, { ...context, screen }, pending)!
  assert.equal(attached.length, 1)
  assert.equal(quote.comment, pending.text)
  assert.equal(quote.text, pending.quote.text)
  assert.equal(quote.commentID, pending.id)
  assert.match(quote.source.subject, new RegExp(pending.id))
})

test("inline commit rejects blank text, wrong session/directory/screen and unavailable composer", () => {
  let quotable = true
  const screen = { composer: { quotable: () => quotable, attach: () => assert.fail("Must not attach.") } } as unknown as SessionScreen
  const pending = prepare()
  const active = { sessionKey: context.sessionKey, directory: context.directory, screen }
  assert.equal(attachInlineComment(screen, active, pending), undefined)
  pending.text = " \n "
  assert.equal(attachInlineComment(screen, active, pending), undefined)
  pending.text = "Comment"
  assert.equal(attachInlineComment(screen, { ...active, sessionKey: "other" }, pending), undefined)
  assert.equal(attachInlineComment(screen, { ...active, directory: "other" }, pending), undefined)
  assert.equal(attachInlineComment(screen, { ...active, screen: {} as SessionScreen }, pending), undefined)
  quotable = false
  assert.equal(attachInlineComment(screen, active, pending), undefined)
})

test("inline snapshots preserve sparse selections and the original side of deleted lines", () => {
  const sparse = prepareComment(file, file, context, {
    anchor: 10, end: 12, side: "additions", ranges: [{ start: 10, end: 10 }, { start: 12, end: 12 }],
  }, lines)
  assert.equal(sparse.quote.text, "10: before\n…\n12: last")
  assert.deepEqual(sparse.selection!.ranges, [{ start: 10, end: 10 }, { start: 12, end: 12 }])
  const removed = prepareComment(file, file, context, { anchor: 11, end: 11, side: "deletions" }, lines)
  assert.equal(removed.quote.text, "11: old")
  assert.match(removed.quote.source.label, /original/)
  assert.notEqual(removed.id, sparse.id)
  assert.deepEqual(removed.anchor, { old: 11, next: undefined })
  assert.deepEqual(sparse.anchor, { old: undefined, next: 12 })
})

test("capturing a quote retains the click anchor for subsequent Shift selection", () => {
  const pending = prepareComment(file, file, context, {
    anchor: 12, end: 10, side: "additions", ranges: [{ start: 10, end: 10 }, { start: 12, end: 12 }],
  }, lines)
  assert.equal(pending.selection!.anchor, 12)
  assert.equal(pending.selection!.end, 10)
  assert.deepEqual(pending.selection!.ranges, [{ start: 10, end: 10 }, { start: 12, end: 12 }])
})

test("file comments use the same pending lifecycle without inventing line markers or retaining duplicate source text", () => {
  const pending = prepareComment(file, file, context)
  assert.equal(pending.selection, undefined)
  assert.deepEqual(pending.preview, [])
  assert.deepEqual(pending.file, { file: file.file, patch: file.patch })
  assert.equal(pending.quote.text, `File: ${file.file}`)
  assert.equal(matchesPending(pending, file, context), true)
  assert.equal(matchesPending(pending, { ...file, patch: "changed" }, context), false)
  assert.notEqual(pending.id, prepareComment(file, file, context).id)
  assert.deepEqual(prepare().preview.map(Object.keys), [["old", "next"], ["old", "next"]])
})

test("a file notice and a line notice coexist without blocking each other's source ranges", () => {
  const pending = prepareComment(file, file, context)
  const notice: ReviewNotice = {
    id: pending.id, file: file.file, patch: file.patch, root: context.root, directory: context.directory,
    text: pending.quote.text, subject: pending.quote.source.subject,
  }
  assert.equal(pendingOverlaps(pending, [notice]), true)
  assert.equal(pendingOverlaps(prepare(), [notice]), false)
  assert.equal(pendingOverlaps(pending, [{ ...notice, selection: prepare().selection }]), false)
})

test("file Comment attaches text without native focus, send, replacement or a reused draft-cycle reference", () => {
  const attached: ComposerQuote[] = []
  const screen = { composer: {
    quotable: () => true, attach: (quote: ComposerQuote) => attached.push(quote),
    focus: () => assert.fail("Do not open the old file popup."),
    send: () => assert.fail("Never auto-send."), setText: () => assert.fail("Do not replace the prompt."),
  } } as unknown as SessionScreen
  for (let cycle = 0; cycle < 2; cycle++) {
    const pending = prepareComment(file, file, context)
    pending.text = "File review"
    const quote = attachInlineComment(screen, { ...context, screen }, pending)!
    assert.equal(quote.comment, pending.text)
    assert.equal(quote.text, `File: ${file.file}`)
    assert.match(quote.source.subject, new RegExp(pending.id))
  }
  assert.equal(attached.length, 2)
  assert.notEqual(attached[0].commentID, attached[1].commentID)
  assert.notEqual(attached[0].source.subject, attached[1].source.subject)
})

test("inline overlap catches both saved intervals and the opposite side of a physical context row", () => {
  const pending = prepare()
  const notice: ReviewNotice = {
    id: "notice", file: file.file, patch: file.patch, directory: context.directory, root: context.root,
    selection: pending.selection, text: pending.quote.text, subject: "source",
  }
  assert.equal(pendingOverlaps(pending, [notice]), true)
  assert.equal(pendingOverlaps(pending, [{ ...notice, selection: { anchor: 100, end: 100, side: "additions" } }]), false)
  const otherSide = prepareComment(file, file, context, { anchor: 10, end: 10, side: "additions" }, lines)
  assert.equal(pendingOverlaps(otherSide, [{ ...notice, selection: { anchor: 10, end: 10, side: "deletions" } }]), true)
})
