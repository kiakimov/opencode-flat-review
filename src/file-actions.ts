import type { OpenCodeClient } from "@opencode/client"
import { absoluteFile } from "./diff.ts"
import { silentDiagnostics, type Diagnostics } from "./diagnostics.ts"
import { actionVariables, shellCommand } from "./actions.ts"
import { runSessionCommand, withTemporarySession } from "./shell-actions.ts"

/** Batch exact Git ownership reads without booting a server location for every source directory. */
export async function readRepositoryRoots(
  client: Pick<OpenCodeClient, "session" | "event">,
  directory: string,
  root: string,
  directories: readonly string[],
  signal: AbortSignal,
  trace: Diagnostics = silentDiagnostics,
): Promise<Map<string, string | undefined>> {
  signal.throwIfAborted()
  actionVariables(directory, undefined, "", "")
  const base = actionVariables(root, undefined, "", "").repository
  for (const directory of directories) {
    actionVariables(directory, undefined, "", "")
    if (!inside(base, directory)) throw new Error("The directory is outside the review workspace.")
  }
  if (!directories.length) return new Map()
  // Keep Git's final newline inside each NUL frame so newlines in checkout names remain literal.
  const script = `pwd -P || exit
printf '\\0'
for directory do
  probe=$directory
  while [ ! -d "$probe" ]; do
    probe=\${probe%/*}
    [ -n "$probe" ] || probe=/
  done
  git --no-optional-locks -C "$probe" rev-parse --show-toplevel 2>/dev/null
  printf '\\0%s\\0' "$?"
done`
  const resolved = new Map<string, string | undefined>(directories.map((path) => [path, undefined]))
  const batches: { directories: string[]; command: string }[] = []
  for (let start = 0; start < directories.length;) {
    let end = start
    let command = ""
    while (end < directories.length && end - start < 200) {
      const next = shellCommand(root, ["sh", "-c", script, "flat-review-repositories", ...directories.slice(start, end + 1)])
      // Bound the complete quoted shell argument conservatively, including non-ASCII paths.
      if (next.length > 32_000) break
      command = next
      end++
    }
    if (end === start) {
      trace.event("repositories.path-too-large")
      start++
      continue
    }
    batches.push({ directories: directories.slice(start, end), command })
    start = end
  }
  if (!batches.length) return resolved
  return withTemporarySession(client, directory, "Flat Review: repository ownership", signal, async (sessionID) => {
    for (const batch of batches) {
      signal.throwIfAborted()
      try {
        const result = await trace.run("repositories.git", (child) => runSessionCommand(client, sessionID,
          batch.command, signal, child), { directories: batch.directories.length }, signal)
        if (result.truncated) throw new Error("Repository ownership output was truncated.")
        signal.throwIfAborted()
        const records = result.output.split("\0")
        if (records.length !== 2 * batch.directories.length + 2 || records.at(-1) !== "") {
          throw new Error("Incomplete repository ownership output.")
        }
        const physicalRoot = outputPath(records[0])
        const values = batch.directories.map((path, index): [string, string | undefined] => {
          const status = records[2 * index + 2]
          if (!/^(0|[1-9]\d*)$/.test(status) || Number(status) > 255) throw new Error("Invalid Git ownership status.")
          if (status !== "0") return [path, undefined]
          const physicalRepository = outputPath(records[2 * index + 1])
          if (!inside(physicalRoot, physicalRepository)) return [path, undefined]
          const repository = physicalRepository === physicalRoot ? base :
            `${base === "/" ? "" : base}/${physicalRepository.slice(physicalRoot === "/" ? 1 : physicalRoot.length + 1)}`
          return [path, inside(repository, path) ? repository : undefined]
        })
        for (const [path, repository] of values) resolved.set(path, repository)
      } catch (error) {
        if (signal.aborted) throw error
        trace.event("repositories.batch.failed", { directories: batch.directories.length,
          errorType: error instanceof Error ? error.name : typeof error })
      }
    }
    return resolved
  }, false, trace)
}

function inside(root: string, path: string): boolean {
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`)
}

function outputPath(value: string): string {
  if (!value.endsWith("\n")) throw new Error("Invalid Git ownership path.")
  return actionVariables(value.slice(0, -1), undefined, "", "").repository
}

/** Revalidate an action's actual checkout with the same read-only discovery used for grouping. */
export async function repositoryForFile(
  client: Pick<OpenCodeClient, "session" | "event">,
  directory: string,
  root: string,
  file: string,
  signal: AbortSignal,
  trace: Diagnostics = silentDiagnostics,
): Promise<string> {
  const absolute = absoluteFile(root, file)
  if (!absolute) throw new Error("The file is outside the review workspace.")
  const parent = absolute.slice(0, absolute.lastIndexOf("/")) || "/"
  const repository = (await readRepositoryRoots(client, directory, root, [parent], signal, trace)).get(parent)
  if (!repository) {
    trace.event("repository.rejected", { directory: parent, workspaceRoot: root })
    throw new Error("No Git repository inside this workspace was resolved for this file.")
  }
  return repository
}
