import type { FileDiffInfo, OpenCodeClient } from "@opencode/client"
import { unwrap } from "solid-js/store"
import { absoluteFile, parsePatch, type DiffLine } from "./diff.ts"
import { silentDiagnostics, type Diagnostics } from "./diagnostics.ts"

export const DEFAULT_CONTEXT = 3
export const CONTEXT_LOOKAHEAD = 1
// shortcut: ordinary context is capped at 200 lines per side; use explicit Show all for the complete file.
export const MAX_CONTEXT = 200
/** OpenCode's full-file provider context, requested only by an explicit Show all action. */
export const FULL_CONTEXT = 2_147_483_647

/** Match snapshots across createLatest's store proxy without confusing it with another client. */
export function matchesContext(
  loaded: { key: string; base: FileDiffInfo; client: OpenCodeClient; root?: string },
  current: { key: string; base: FileDiffInfo; client: OpenCodeClient; root?: string },
): boolean {
  return loaded.key === current.key && loaded.base.patch === current.base.patch &&
    unwrap(loaded.client) === unwrap(current.client) && loaded.root === current.root
}

interface ContextSegment {
  lines: DiffLine[]
  moreAbove: boolean
  moreBelow: boolean
}

/** One hidden lookahead row distinguishes a real file boundary from a clipped hunk boundary. */
export function contextSegments(
  lines: readonly DiffLine[], above: number, below: number, supplied: number, truncated: boolean,
): ContextSegment[] {
  const groups: DiffLine[][] = []
  for (const line of visibleContext(lines, above, below)) {
    if (line.kind === "hunk") groups.push([])
    else {
      if (!groups.length) groups.push([])
      groups[groups.length - 1].push(line)
    }
  }
  const source = (line: DiffLine) => line.old !== undefined || line.next !== undefined
  const provided = lines.filter(source)
  let trailing = 0
  for (let index = provided.length - 1; index >= 0 && provided[index].kind === "context"; index--) trailing++
  const endKnown = !truncated && trailing < supplied
  const populated = groups.filter((group) => group.length > 0)
  return populated.map((group, index) => {
    const rows = group.filter(source)
    const first = rows[0]
    const last = rows.at(-1)
    return {
      lines: group,
      moreAbove: !!first && Math.min(first.old ?? Infinity, first.next ?? Infinity) > 1,
      moreBelow: !!last && (index < populated.length - 1 || !endKnown || last !== provided.at(-1)),
    }
  })
}

/** The provider expands symmetrically; only display the side and amount requested by the reader. */
export function visibleContext(lines: readonly DiffLine[], above: number, below: number): DiffLine[] {
  const visible = new Set<number>()
  const mark = (reverse: boolean, count: number) => {
    let distance = Number.POSITIVE_INFINITY
    for (let step = 0; step < lines.length; step++) {
      const index = reverse ? lines.length - 1 - step : step
      const line = lines[index]
      if (line.kind === "hunk") distance = Number.POSITIVE_INFINITY
      else if (line.kind === "added" || line.kind === "removed") {
        distance = 0
        visible.add(index)
      } else if (line.kind === "context") {
        if (distance < count) visible.add(index)
        distance++
      } else {
        visible.add(index)
      }
    }
  }
  mark(false, below)
  mark(true, above)
  const result: DiffLine[] = []
  let gap: DiffLine | undefined
  for (const [index, line] of lines.entries()) {
    if (line.kind === "hunk") gap = line
    else if (!visible.has(index)) gap ??= { kind: "hunk", text: "" }
    else {
      if (gap) {
        result.push(gap)
        gap = undefined
      }
      result.push(line)
    }
  }
  return result
}

/** Reject omitted/partial full-file responses instead of presenting a clipped patch as Show all. */
function completeContext(file: FileDiffInfo): boolean {
  const lines = parsePatch(file.patch, Infinity).lines
  const hunks = lines.filter((line) => line.kind === "hunk")
  const header = hunks.length === 1 ? /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunks[0].text) : undefined
  if (!header || file.more) return false
  const [oldStart, oldCount, nextStart, nextCount] = [Number(header[1]), Number(header[2] ?? 1), Number(header[3]), Number(header[4] ?? 1)]
  if (![oldStart, oldCount, nextStart, nextCount].every(Number.isSafeInteger) ||
    (oldCount ? oldStart !== 1 : oldStart > 1) || (nextCount ? nextStart !== 1 : nextStart > 1)) return false
  let old = 0
  let next = 0
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.old !== undefined) old++
    if (line.next !== undefined) next++
    if (line.kind === "added") added++
    if (line.kind === "removed") removed++
    if (line.kind === "meta" && line.text !== "\\ No newline at end of file") return false
  }
  return old === oldCount && next === nextCount && old + next > 0 &&
    added === file.additions && removed === file.deletions
}

/** Load the same file with more provider-supplied context, on its own server and checkout. */
export async function loadFileContext(
  client: Pick<OpenCodeClient, "location" | "vcs" | "event">,
  root: string,
  file: FileDiffInfo,
  context: number,
  signal: AbortSignal,
  trace: Diagnostics = silentDiagnostics,
): Promise<FileDiffInfo> {
  const absolute = absoluteFile(root, file.file)
  if (!absolute || !Number.isSafeInteger(context) || context < DEFAULT_CONTEXT ||
    context > MAX_CONTEXT + CONTEXT_LOOKAHEAD && context !== FULL_CONTEXT) {
    throw new Error("Invalid file or context size.")
  }
  const directory = absolute.slice(0, absolute.lastIndexOf("/")) || "/"
  const events = client.event.subscribe({ types: ["plugin.updated"], signal })[Symbol.asyncIterator]()
  try {
    // Establish the live subscription before booting a previously unopened directory.
    await trace.run("context.events.connected", () => events.next(), {}, signal)
    const metadata = await trace.run("context.location.get", () => client.location.get({ location: { directory } }, { signal }), { directory }, signal)
    const scope = metadata.project.directory
    const base = root.replace(/\/+$/, "") || "/"
    if (scope !== base && !scope.startsWith(base === "/" ? "/" : `${base}/`)) {
      throw new Error("Context resolved outside the review workspace.")
    }
    const read = () => trace.run("context.vcs.get", () => client.vcs.get({ location: { directory } }, { signal }), { directory }, signal)
    let info = await read()
    while (!info.data.provider) {
      const event = await trace.run("context.provider.wait", () => events.next(), { directory }, signal)
      if (event.done) throw new Error("The directory's VCS provider is unavailable.")
      if (event.value.type !== "plugin.updated" || event.value.location && event.value.location.directory !== directory) continue
      info = await read()
    }
    const result = await trace.run("context.vcs.diff", () => client.vcs.diff({
      location: { directory }, mode: "working", context, untracked: "files",
    }, { signal }), { directory, context }, signal)
    trace.event("context.result", () => ({ files: result.data.length, patchChars: result.data.reduce((sum, row) => sum + row.patch.length, 0) }))
    const found = result.data.find((row) => absoluteFile(scope, row.file) === absolute)
    if (!found || found.additions !== file.additions || found.deletions !== file.deletions ||
      /^@@ /m.test(file.patch) && !/^@@ /m.test(found.patch)) {
      trace.event("context.rejected", { reason: "snapshot-mismatch-or-omitted" })
      throw new Error("The file changed or its patch is unavailable. Refresh and retry.")
    }
    if (context === FULL_CONTEXT && !completeContext(found)) {
      trace.event("context.rejected", { reason: "incomplete-full-context" })
      throw new Error("The provider did not return a complete file patch. The existing preview is preserved; refresh or ⌘-click the arrow to retry.")
    }
    return { ...found, file: file.file }
  } finally {
    await trace.run("context.events.close", async () => events.return?.(), {}, null)
  }
}
