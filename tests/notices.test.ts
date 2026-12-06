import assert from "node:assert/strict"
import { test } from "node:test"
import type { FileDiffInfo, OpenCodeEvent } from "@opencode/client"
import type { SessionScreen } from "@opencode/plugin/gui"
import { clickLines, isLineSelected, lineRange, reviewQuote } from "../src/comments.ts"
import { parsePatch, type DiffLine } from "../src/diff.ts"
import { applySent, buildNoticeAnchors, captureNoticeSelection, detachNotice, noticeForLine, noticeKey, noticesForFile, overlapsNotice, sentNotices, type NoticeState, type ReviewNotice } from "../src/notices.ts"

const file: FileDiffInfo = { file: "repo/Example.java", patch: "snapshot", additions: 2, deletions: 1, status: "modified" }
const notice: ReviewNotice = {
  id: "our-quote", file: file.file, patch: file.patch, directory: "/workspace", root: "/workspace",
  selection: { anchor: 10, end: 12, side: "additions" }, text: "10: first\n11: middle\n12: last", subject: "review source",
}

function enqueued(metadata: unknown, sessionID = "session", sequence = 5): OpenCodeEvent {
  return {
    type: "session.inbox.enqueued", id: "event", created: 1,
    durable: { aggregateID: sessionID, seq: sequence, version: 1 },
    data: { sessionID, inboxID: "prompt", item: { type: "user", delivery: "queue", payload: { text: "message", metadata } } },
  } as OpenCodeEvent
}

function sentQuote(value: ReviewNotice) {
  return { type: "quote", text: value.text, source: { subject: value.subject }, comment: "Typed comment" }
}

test("saved blocks remain marked when another selection changes or is cleared", () => {
  let selection = clickLines(undefined, "additions", 20, false, false)
  assert.equal(noticeForLine([notice], { old: 8, next: 10 }), notice)
  selection = clickLines(selection, "additions", 20, false, false)
  assert.equal(selection, undefined)
  assert.equal(noticeForLine([notice], { old: 9, next: 11 }), notice)
  assert.equal(noticeForLine([notice], { old: 11 }), undefined)
})

test("notice markers use the exact owning file, directory, root and base snapshot", () => {
  assert.equal(noticesForFile([notice], file, "/workspace", "/workspace")[0]?.id, notice.id)
  assert.deepEqual(noticesForFile([notice], { ...file, file: "other/Example.java" }, "/workspace", "/workspace"), [])
  assert.deepEqual(noticesForFile([notice], { ...file, patch: "changed" }, "/workspace", "/workspace"), [])
  assert.deepEqual(noticesForFile([notice], file, "/other", "/workspace"), [])
  assert.deepEqual(noticesForFile([notice], file, "/workspace", "/other-root"), [])
})

test("captured notice ranges exclude hidden hunk/context gaps after expansion", () => {
  const broad = { anchor: 10, end: 100, side: "additions" as const }
  const text = "10: first\n…\n100: last"
  const selection = captureNoticeSelection(broad, text)!
  assert.deepEqual(selection.ranges, [{ start: 10, end: 10 }, { start: 100, end: 100 }])
  assert.equal(isLineSelected(selection, 50), false)
  const saved = { ...notice, selection, text }
  const current = noticesForFile([saved], file, "/workspace", "/workspace")
  assert.equal(noticeForLine(current, { old: 50, next: 50 }), undefined)
  assert.equal(current[0], saved)
})

test("excerpt limits do not pin selected rows that were never included in the quote", () => {
  const patch = "@@ -0,0 +1,5 @@\n" + Array.from({ length: 5 }, () => "+" + "x".repeat(5_000) + "\n").join("")
  const selection = { anchor: 1, end: 5, side: "additions" as const }
  const quote = reviewQuote({ ...file, patch }, {
    sessionKey: "session", serverID: "server", directory: "/workspace", root: "/workspace",
  }, lineRange(selection), parsePatch(patch).lines)
  const captured = captureNoticeSelection(selection, quote.text)!
  assert.match(quote.text, /Excerpt truncated/)
  assert.equal(isLineSelected(captured, 4), true)
  assert.equal(isLineSelected(captured, 5), false)
})

test("overlap checks use captured ranges even if a saved block is not currently visible", () => {
  const hidden = { ...notice, text: "20: first\n21: middle\n22: last", selection: { anchor: 20, end: 22, side: "additions" as const } }
  const around = captureNoticeSelection({ anchor: 10, end: 30, side: "additions" }, "10: before\n…\n30: after")!
  assert.equal(overlapsNotice(around, [hidden]), false)
  assert.equal(overlapsNotice({ anchor: 21, end: 25, side: "additions" }, [hidden]), true)
  assert.equal(overlapsNotice({ anchor: 21, end: 25, side: "deletions" }, [hidden]), false)
})

test("a pinned bubble anchors to the first visible recorded row, not to an omitted earlier row", () => {
  const first: DiffLine = { kind: "context", text: " middle", old: 9, next: 11 }
  const last: DiffLine = { kind: "context", text: " last", old: 10, next: 12 }
  const anchors = buildNoticeAnchors([notice], [first, last])
  assert.equal(anchors.size, 1)
  assert.equal(anchors.get(first), notice)
  assert.equal(anchors.has(last), false)
})

test("removing a notice detaches only its recorded quote, not draft text or unrelated comments", () => {
  const removed: string[] = []
  const screen = { composer: {
    detach: (id: string) => removed.push(id),
    setText: () => assert.fail("Draft text must not be changed."),
    send: () => assert.fail("Never auto-send."),
  } } as unknown as SessionScreen
  const active = { sessionKey: "server\nsession", directory: "/workspace", screen }
  const scope = { sessionKey: active.sessionKey, directory: active.directory }
  assert.equal(detachNotice(screen, active, scope, notice, [notice]), true)
  assert.deepEqual(removed, ["our-quote"])
  assert.equal(detachNotice(screen, { ...active, sessionKey: "other" }, scope, notice, [notice]), false)
  assert.equal(detachNotice(screen, { ...active, directory: "/other" }, scope, notice, [notice]), false)
  assert.equal(detachNotice(screen, { ...active, screen: {} as SessionScreen }, scope, notice, [notice]), false)
  assert.equal(detachNotice(screen, active, scope, { ...notice, id: "unknown" }, [notice]), false)
  assert.deepEqual(removed, ["our-quote"])
})

test("a single-comment send clears only that notice; a full draft send clears its submitted notices", () => {
  const second = { ...notice, id: "second", text: "different excerpt", subject: "other source" }
  const partial = sentNotices(enqueued({ comments: [sentQuote(notice)] }), "session", 0)!
  assert.deepEqual([notice, second].filter((item) => !partial.keys.has(noticeKey(item))), [second])
  const full = sentNotices(enqueued({ comments: [sentQuote(notice), sentQuote(second)] }), "session", 0)!
  assert.deepEqual([notice, second].filter((item) => !full.keys.has(noticeKey(item))), [])
})

test("file notices do not mark rows and partial sends keep independent line notices", () => {
  const wholeFile: ReviewNotice = { ...notice, id: "file-quote", selection: undefined, text: `File: ${file.file}`, subject: "file reference" }
  const notices = noticesForFile([wholeFile, notice], file, "/workspace", "/workspace")
  assert.equal(notices.length, 2)
  assert.equal(noticeForLine([wholeFile], { old: 10, next: 10 }), undefined)
  assert.equal(overlapsNotice({ anchor: 10, end: 12, side: "additions" }, [wholeFile]), false)
  assert.equal(buildNoticeAnchors([wholeFile], [{ kind: "context", text: " first", old: 10, next: 10 }]).size, 0)
  const state: NoticeState = { sessions: { "server\nsession": { items: notices, lastSequence: 0 } } }
  applySent(state, "server", enqueued({ comments: [sentQuote(wholeFile)] }))
  assert.deepEqual(state.sessions["server\nsession"].items.map((item) => item.id), [notice.id])
  state.sessions["server\nsession"] = { items: notices, lastSequence: 0 }
  applySent(state, "server", enqueued({ comments: [sentQuote(notice)] }))
  assert.deepEqual(state.sessions["server\nsession"].items.map((item) => item.id), [wholeFile.id])
})

test("foreign sessions, non-user events and replayed admissions never clear a fresh draft", () => {
  const event = enqueued({ comments: [sentQuote(notice)] })
  assert.equal(sentNotices(event, "other-session", 0), undefined)
  assert.equal(sentNotices(event, "session", 5), undefined)
  assert.equal(sentNotices(event, "session", 10), undefined)
  assert.equal(sentNotices({ ...event, type: "session.inbox.cancelled" } as OpenCodeEvent, "session", 0), undefined)
  assert.equal(sentNotices({
    ...event,
    data: { sessionID: "session", inboxID: "prompt", item: { type: "compaction", payload: {} } },
  } as OpenCodeEvent, "session", 0), undefined)
})

test("unrelated or malformed sent metadata preserves notices instead of guessing that the whole draft was sent", () => {
  for (const metadata of [undefined, null, {}, { comments: "invalid" }, { comments: [{ type: "file" }] },
    { comments: [{ type: "quote", text: 5, source: { subject: notice.subject } }] }]) {
    assert.equal(sentNotices(enqueued(metadata), "session", 0)?.keys.size, 0)
  }
  assert.equal(sentNotices(enqueued({ comments: [sentQuote({ ...notice, subject: "foreign source" })] }), "session", 0)?.keys.has(noticeKey(notice)), false)
})

test("the admission reducer reconstructs the server/session key and mutates only the matching latest draft", () => {
  const serverID = "https://remote.example:443"
  const key = `${serverID}\nsession`
  const second = { ...notice, id: "second", subject: "another reference" }
  const state: NoticeState = { sessions: { [key]: { items: [notice, second], lastSequence: 0 } } }
  const event = enqueued({ comments: [sentQuote(notice)] })
  applySent(state, "other-server", event)
  assert.equal(state.sessions[key].items.length, 2)
  applySent(state, serverID, event)
  assert.deepEqual(state.sessions[key].items, [second])
  assert.equal(state.sessions[key].lastSequence, 5)
  state.sessions[key].items.push(notice)
  applySent(state, serverID, event)
  assert.deepEqual(state.sessions[key].items, [second, notice])
  applySent(state, serverID, enqueued({ comments: [sentQuote(notice), sentQuote(second)] }, "session", 6))
  assert.deepEqual(state.sessions[key].items, [])
  assert.equal(state.sessions[key].lastSequence, 6)
  assert.deepEqual(Object.keys(state.sessions), [key])
})
