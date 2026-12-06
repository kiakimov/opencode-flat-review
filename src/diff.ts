import type { FileDiffInfo } from "@opencode/client"

/** A rendered unified-patch line; absent numbers are metadata rather than source lines. */
export interface DiffLine {
  text: string
  kind: "context" | "added" | "removed" | "hunk" | "meta"
  old?: number
  next?: number
}

/** Reserve the same compact gutter in every file, including the requested extra context. */
export function numberColumnDigits(files: readonly FileDiffInfo[], extraContext: number): number {
  let maximum = 0
  for (const file of files) {
    for (const match of file.patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      maximum = Math.max(maximum, Number(match[1]) + Number(match[2] ?? 1), Number(match[3]) + Number(match[4] ?? 1))
    }
  }
  return Math.max(3, String(maximum + extraContext).length)
}

/** Strip only the patch indicator; preserve every character of the actual source indentation. */
export function sourceText(line: DiffLine): string {
  return line.old !== undefined || line.next !== undefined ? line.text.slice(1) : line.text
}

/** Parse provider-supplied patches, never compute a new diff or reinterpret patch paths. */
export function parsePatch(patch: string, limit = 2_000): { lines: DiffLine[]; truncated: boolean } {
  const lines: DiffLine[] = []
  let old = 0
  let next = 0
  let inHunk = false
  let remainingOld = 0
  let remainingNext = 0
  let offset = 0
  while (offset < patch.length && lines.length < limit) {
    const end = patch.indexOf("\n", offset)
    const text = patch.slice(offset, end < 0 ? patch.length : end)
    offset = end < 0 ? patch.length : end + 1
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text)
    if (hunk) {
      old = Number(hunk[1])
      next = Number(hunk[3])
      remainingOld = Number(hunk[2] ?? 1)
      remainingNext = Number(hunk[4] ?? 1)
      inHunk = true
      lines.push({ text, kind: "hunk" })
    } else if (inHunk && text.startsWith("+") && remainingNext > 0) {
      lines.push({ text, kind: "added", next: next++ })
      remainingNext--
    } else if (inHunk && text.startsWith("-") && remainingOld > 0) {
      lines.push({ text, kind: "removed", old: old++ })
      remainingOld--
    } else if (inHunk && text.startsWith(" ") && remainingOld > 0 && remainingNext > 0) {
      lines.push({ text, kind: "context", old: old++, next: next++ })
      remainingOld--
      remainingNext--
    } else {
      // File identity is already in the file header; transport headers only obscure the code.
      if (text && !/^(diff --git |index |--- |\+\+\+ |(?:old|new|new file|deleted file) mode |(?:dis)?similarity index |(?:rename|copy) (?:from|to) )/.test(text)) {
        lines.push({ text, kind: "meta" })
      }
    }
    if (!remainingOld && !remainingNext) inHunk = false
  }
  return { lines, truncated: offset < patch.length }
}

/** Refuse provider paths that could open files outside the workspace in a local application. */
export function absoluteFile(root: string | undefined, file: string): string | undefined {
  if (!root?.startsWith("/") || !file || /[\0\\]/.test(file) || file.startsWith("/") || /^[A-Za-z]:/.test(file)) {
    return undefined
  }
  if (file.split("/").some((part) => part === ".." || part === "." || part === "")) return undefined
  return `${root.replace(/\/+$/, "")}/${file}`
}
