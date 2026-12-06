import assert from "node:assert/strict"
import { test } from "node:test"
import { anchorContextScroll } from "../src/scroll.ts"

function fixture() {
  let currentTop = 300
  const listeners = new Map<string, (event: Event) => void>()
  const row = { dataset: { frLine: "context:20:20" }, getBoundingClientRect: () => ({ top: currentTop }) }
  const scroller = {
    scrollTop: 1_000, isConnected: true,
    addEventListener: (event: string, listener: (event: Event) => void) => listeners.set(event, listener),
    removeEventListener: (event: string) => listeners.delete(event),
  }
  const rows = { isConnected: true, querySelectorAll: () => [row] }
  const contextRow = { previousElementSibling: row, nextElementSibling: row }
  const button = {
    closest: (selector: string) => selector === ".fr-document" ? scroller : selector === ".fr-context-row" ? contextRow : rows,
    parentElement: contextRow,
  } as unknown as HTMLElement
  return { button, row, scroller, listeners, moveRow: (top: number) => { currentTop = top } }
}

test("lower context expansion restores the preceding source row, not the moving link or file header", () => {
  const f = fixture()
  const anchor = anchorContextScroll(f.button, "below")!
  // Simulate the browser moving upward when old line nodes disappear.
  f.scroller.scrollTop = 400
  f.moveRow(900)
  anchor.restore()
  anchor.dispose()
  assert.equal(f.scroller.scrollTop, 1_000)
  assert.equal(f.listeners.size, 0)
})

test("native tooltip wrappers do not hide the context row's adjacent source anchor", () => {
  const f = fixture()
  Object.assign(f.button, { parentElement: { previousElementSibling: undefined, nextElementSibling: undefined } })
  const anchor = anchorContextScroll(f.button, "above")!
  f.moveRow(500)
  anchor.restore()
  anchor.dispose()
  assert.equal(f.scroller.scrollTop, 1_200)
})

test("manual navigation or removed DOM cancels pending scroll restoration", () => {
  for (const event of ["wheel", "touchstart", "pointerdown", "keydown", "disconnected"]) {
    const f = fixture()
    const anchor = anchorContextScroll(f.button, "below")!
    if (event === "disconnected") f.scroller.isConnected = false
    else f.listeners.get(event)!({ type: event, key: "ArrowDown" } as KeyboardEvent)
    f.moveRow(900)
    anchor.restore()
    anchor.dispose()
    assert.equal(f.scroller.scrollTop, 1_000)
    assert.equal(f.listeners.size, 0)
  }
})

test("modifier keys alone do not cancel pending context anchoring", () => {
  for (const key of ["Meta", "Shift", "Control", "Alt"]) {
    const f = fixture()
    const anchor = anchorContextScroll(f.button, "below")!
    f.listeners.get("keydown")!({ type: "keydown", key } as KeyboardEvent)
    f.moveRow(900)
    anchor.restore()
    anchor.dispose()
    assert.equal(f.scroller.scrollTop, 1_600)
    assert.equal(f.listeners.size, 0)
  }
})

test("upper context expansion pins the following source row rather than the previous hunk", () => {
  const f = fixture()
  Object.assign(f.button.parentElement!, { previousElementSibling: { dataset: {} } })
  const anchor = anchorContextScroll(f.button, "above")!
  f.scroller.scrollTop = 0
  f.moveRow(1_300)
  anchor.restore()
  anchor.dispose()
  assert.equal(f.scroller.scrollTop, 1_000)
  assert.equal(f.listeners.size, 0)
})

test("both context directions skip inline editors and adjacent context controls", () => {
  for (const side of ["above", "below"] as const) {
    const f = fixture()
    const sibling = side === "above" ? "nextElementSibling" : "previousElementSibling"
    Object.assign(f.button.parentElement!, { [sibling]: { dataset: {}, [sibling]: f.row } })
    const anchor = anchorContextScroll(f.button, side)!
    f.moveRow(540)
    anchor.restore()
    anchor.dispose()
    assert.equal(f.scroller.scrollTop, 1_240)
    assert.equal(f.listeners.size, 0)
  }
})

test("the anchor survives intermediate reflows until the final provider response", () => {
  const f = fixture()
  const anchor = anchorContextScroll(f.button, "below")!
  f.moveRow(360)
  anchor.restore()
  assert.equal(f.scroller.scrollTop, 1_060)
  assert.equal(f.listeners.size, 4)
  f.moveRow(800)
  anchor.restore()
  assert.equal(f.scroller.scrollTop, 1_560)
  anchor.dispose()
  assert.equal(f.listeners.size, 0)
})

test("comment editing retains the anchor while wheel, touch and document navigation still cancel", () => {
  const target = { closest: (selector: string) => selector === ".fr-comment-editor textarea" ? {} : undefined }
  for (const [type, key, retain] of [
    ["keydown", " ", true], ["keydown", "ArrowUp", true], ["keydown", "ArrowDown", true],
    ["pointerdown", "", true], ["wheel", "", false], ["touchstart", "", false],
    ["keydown", "Home", false], ["keydown", "End", false],
    ["keydown", "PageUp", false], ["keydown", "PageDown", false],
  ] as const) {
    const f = fixture()
    const anchor = anchorContextScroll(f.button, "below")!
    f.listeners.get(type)!({ type, key, target } as unknown as Event)
    f.moveRow(900)
    anchor.restore()
    anchor.dispose()
    assert.equal(f.scroller.scrollTop, retain ? 1_600 : 1_000)
    assert.equal(f.listeners.size, 0)
  }
})
