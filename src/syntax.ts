import { refractor } from "refractor/all"
import type { RootContent } from "hast"
import { sourceText, type DiffLine } from "./diff.ts"
import { changedFragments } from "./intraline.ts"

/** Text-only fragments are rendered as spans, never as provider-controlled HTML. */
interface SyntaxPart {
  text: string
  role?: string
  changed?: boolean
}

// Use the native OpenCode highlight theme's semantic roles, not a second color palette.
const roles: Record<string, string> = {
  comment: "comment", prolog: "comment", doctype: "comment", cdata: "comment",
  keyword: "keyword", atrule: "keyword", tag: "keyword", annotation: "keyword",
  string: "string", char: "string", "attr-value": "string",
  number: "constant", boolean: "constant", constant: "constant", symbol: "constant",
  function: "primitive", "class-name": "type", builtin: "type",
  constructor: "type", namespace: "constant",
  property: "variable", variable: "variable", "attr-name": "property",
  operator: "operator", punctuation: "punctuation", regex: "regexp",
}

// Grammar aliases are not always file extensions (for example Rust is not registered as "rs").
const extensions: Record<string, string> = {
  rs: "rust", h: "c", hpp: "cpp", hh: "cpp", hxx: "cpp", cc: "cpp", cxx: "cpp",
  mjs: "javascript", cjs: "javascript", mts: "typescript", cts: "typescript",
  ps1: "powershell", ex: "elixir", exs: "elixir", pl: "perl", erl: "erlang",
  tf: "hcl", proto: "protobuf", gql: "graphql", jsonc: "json",
}

/** Resolve registered language names/aliases without guessing from the source text. */
export function syntaxLanguage(file: string): string | undefined {
  const name = file.slice(file.lastIndexOf("/") + 1).toLowerCase()
  const extension = name.slice(name.lastIndexOf(".") + 1)
  const mapped = Object.hasOwn(extensions, extension) ? extensions[extension] : extension
  return [name, mapped].find((candidate) => refractor.registered(candidate))
}

/** Tokenize each hunk and diff side separately so removed code cannot corrupt the new side's lexical state. */
export function highlightPatch(file: string, lines: readonly DiffLine[]): Map<DiffLine, SyntaxPart[]> {
  const result = new Map<DiffLine, SyntaxPart[]>()
  const language = syntaxLanguage(file)
  const highlight = (block: DiffLine[]) => {
    if (!language) return
    for (const side of ["old", "next"] as const) {
      const rows = block.filter((line) => line[side] !== undefined)
      // shortcut: skip large lexical blocks until Desktop profiling justifies worker-based highlighting.
      if (!rows.length || rows.reduce((size, line) => size + line.text.length, 0) > 100_000 ||
        rows.some((line) => sourceText(line).length > 20_000)) continue
      const tokens: SyntaxPart[][] = [[]]
      const visit = (node: RootContent, role?: string) => {
        if (node.type === "text") {
          node.value.split("\n").forEach((text, index) => {
            if (index) tokens.push([])
            if (text) tokens[tokens.length - 1].push({ text, role })
          })
        } else if (node.type === "element") {
          const classes = node.properties.className
          const own = Array.isArray(classes) ? classes.map((name) => Object.hasOwn(roles, name) ? roles[String(name)] : undefined).find(Boolean) : undefined
          for (const child of node.children) visit(child, own ?? role)
        }
      }
      try {
        for (const node of refractor.highlight(rows.map(sourceText).join("\n"), language).children) visit(node)
        rows.forEach((line, index) => {
          if (side === "next" || line.next === undefined) result.set(line, tokens[index])
        })
      } catch {
        // Syntax is cosmetic: unsupported/incomplete grammar cases must not hide the reviewed source.
      }
    }
  }
  let block: DiffLine[] = []
  for (const line of lines) {
    if (line.kind === "hunk") {
      highlight(block)
      block = []
    } else {
      block.push(line)
    }
  }
  highlight(block)
  for (const [line, range] of changedFragments(lines)) {
    let offset = 0
    result.set(line, (result.get(line) ?? [{ text: sourceText(line) }]).flatMap((part) => {
      const start = Math.max(0, range.start - offset)
      const end = Math.min(part.text.length, range.end - offset)
      offset += part.text.length
      if (start >= end) return [part]
      return [
        { ...part, text: part.text.slice(0, start) },
        { ...part, text: part.text.slice(start, end), changed: true },
        { ...part, text: part.text.slice(end) },
      ].filter((part) => part.text)
    }))
  }
  return result
}
