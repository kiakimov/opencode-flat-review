import type { OpenCodeClient } from "@opencode/client"
import { shellCommand } from "./actions.ts"
import { absoluteFile } from "./diff.ts"
import { runSessionCommand, withTemporarySession } from "./shell-actions.ts"
import { silentDiagnostics, type Diagnostics } from "./diagnostics.ts"

export interface StagedFile {
  staged: boolean
  stagePaths: string[]
  unstagePaths: string[]
}

interface StagedRepository {
  files: Map<string, StagedFile>
  staged: boolean
  excludedPaths: string[]
}

/** NUL framing preserves spaces, newlines and rename sources without interpreting filenames. */
export function parseStaging(output: string): StagedRepository {
  if (output && !output.endsWith("\0")) throw new Error("Incomplete Git status output.")
  const records = output ? output.slice(0, -1).split("\0") : []
  const entries: [string, StagedFile][] = []
  const excludedPaths: string[] = []
  for (let index = 0; index < records.length; index++) {
    const record = records[index]
    if (record.length < 4 || !/^[ MADRCU?!]{2} /.test(record)) throw new Error("Invalid Git status record.")
    const [x, y] = record
    const path = record.slice(3)
    // With --untracked-files=all, opaque directories (notably embedded Git checkouts) are not parent-owned files.
    if (x === "?" && y === "?" && path.endsWith("/")) {
      excludedPaths.push(path.slice(0, -1))
      continue
    }
    const renamed = x === "R" || y === "R"
    const original = renamed || x === "C" || y === "C" ? records[++index] : undefined
    if (original === "") throw new Error("Invalid Git rename source.")
    if ((renamed || x === "C" || y === "C") && original === undefined) throw new Error("Missing Git rename source.")
    const paths = renamed ? [path, original!] : [path]
    entries.push([path, {
      staged: x !== " " && x !== "?" && x !== "!" && x !== "U" && y === " ",
      stagePaths: renamed && x !== "R" ? paths : [path],
      unstagePaths: paths,
    }])
  }
  const files = new Map(entries)
  for (const [, file] of entries) {
    // Providers may represent a rename as separate deletion/addition rows.
    for (const path of file.unstagePaths) if (!files.has(path)) files.set(path, file)
  }
  return { files, staged: entries.length > 0 && entries.every(([, file]) => file.staged), excludedPaths }
}

/** Index metadata is sampled during review refreshes, never by emitting commands into the main history. */
export async function readStaging(
  client: Pick<OpenCodeClient, "session" | "event">,
  directory: string,
  repositories: readonly string[],
  signal: AbortSignal,
  trace: Diagnostics = silentDiagnostics,
): Promise<Record<string, StagedRepository | { error: string }>> {
  return withTemporarySession(client, directory, "Flat Review: stage status", signal, async (sessionID) => {
    const result: Record<string, StagedRepository | { error: string }> = {}
    for (const repository of new Set(repositories)) {
      signal.throwIfAborted()
      try {
        const status = await trace.run("staging.repository", (child) => runSessionCommand(client, sessionID,
          shellCommand(repository, ["git", "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"]), signal, child),
        { repository }, signal)
        if (status.truncated) throw new Error("Git status output was truncated.")
        result[repository] = trace.measure("staging.parse", () => parseStaging(status.output), { repository, outputChars: status.output.length })
      } catch (error) {
        trace.event("staging.repository.failed", { repository, errorType: error instanceof Error ? error.name : typeof error, aborted: signal.aborted })
        if (signal.aborted) throw error
        result[repository] = { error: error instanceof Error ? error.message : String(error) }
      }
    }
    return result
  }, false, trace)
}

/** Only index changes are reset; working files, including untracked additions, are never removed. */
export function stagingCommand(repository: string, file: StagedFile | undefined, stage: boolean, excludedPaths: readonly string[] = []): string {
  const paths = (stage ? file?.stagePaths : file?.unstagePaths)?.map((path) => {
    const absolute = absoluteFile(repository, path)
    if (!absolute) throw new Error("The staged file is outside its repository.")
    return absolute
  })
  const git = paths ? ["git", "--literal-pathspecs"] : ["git"]
  const exclusions = stage && !paths ? excludedPaths.map((path) => {
    if (!absoluteFile(repository, path)) throw new Error("The excluded directory is outside its repository.")
    return `:(top,exclude,literal)${path}`
  }) : []
  return shellCommand(repository, stage ?
    [...git, "add", "-A", ...(paths ? ["--", ...paths] : exclusions.length ? ["--", ".", ...exclusions] : [])] :
    [...git, "reset", "--quiet", "--", ...(paths ?? ["."])])
}
