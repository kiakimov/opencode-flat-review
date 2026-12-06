/** Keep an already visible boundary row fixed, not the context link that moves as rows appear. */
export function anchorContextScroll(button: HTMLElement, side: "above" | "below") {
  const scroller = button.closest<HTMLElement>(".fr-document")
  const rows = button.closest<HTMLElement>(".fr-rows")
  const sibling = side === "above" ? "nextElementSibling" : "previousElementSibling"
  let row = button.closest(".fr-context-row")?.[sibling] as HTMLElement | null | undefined
  while (row && !row.dataset.frLine) row = row[sibling] as HTMLElement | null
  const key = row?.dataset.frLine
  if (!scroller || !rows || !row || !key) return undefined
  const top = row.getBoundingClientRect().top
  let cancelled = false
  const cancel = (event: Event) => {
    const key = (event as KeyboardEvent).key
    // Editing the adjacent comment is not navigation through the review.
    if ((event.type === "pointerdown" || event.type === "keydown" && !["Home", "End", "PageUp", "PageDown"].includes(key)) &&
      (event.target as Element | null)?.closest?.(".fr-comment-editor textarea")) return
    if (event.type === "keydown" && !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(key)) return
    cancelled = true
  }
  const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const
  for (const event of events) scroller.addEventListener(event, cancel, { passive: true })
  const dispose = () => {
    for (const event of events) scroller.removeEventListener(event, cancel)
  }
  return {
    dispose,
    restore() {
      if (!cancelled && scroller.isConnected && rows.isConnected) {
        const current = [...rows.querySelectorAll<HTMLElement>("[data-fr-line]")].find((line) => line.dataset.frLine === key)
        if (current) scroller.scrollTop += current.getBoundingClientRect().top - top
      }
    },
  }
}
