import type { FileDiffInfo, OpenCodeClient } from "@opencode/client"
import { absoluteFile } from "./diff.ts"
import { readRepositoryRoots } from "./file-actions.ts"
import { silentDiagnostics, type Diagnostics } from "./diagnostics.ts"
import { actionVariables, shellCommand } from "./actions.ts"
import { runSessionCommand, withTemporarySession } from "./shell-actions.ts"

/** One server-side batch resolves all distinct parents without per-directory location/project requests. */
export async function resolveRepositories(
  client: Pick<OpenCodeClient, "session" | "event">,
  directory: string,
  root: string,
  files: readonly string[],
  signal: AbortSignal,
  trace: Diagnostics = silentDiagnostics,
): Promise<Record<string, string | undefined>> {
  const parents = new Map<string, string>()
  for (const file of files) {
    const absolute = absoluteFile(root, file)
    if (!absolute) continue
    parents.set(file, absolute.slice(0, absolute.lastIndexOf("/")) || "/")
  }
  const directories = [...new Set(parents.values())]
  trace.event("repositories.plan", { files: files.length, directories: directories.length, commands: directories.length ? 1 : 0 })
  let repositories: Map<string, string | undefined>
  try {
    repositories = await readRepositoryRoots(client, directory, root, directories, signal, trace)
  } catch (error) {
    if (signal.aborted) throw error
    trace.event("repositories.failed", { errorType: error instanceof Error ? error.name : typeof error })
    repositories = new Map()
  }
  signal.throwIfAborted()
  trace.event("repositories.result", () => ({ resolvedDirectories: [...repositories.values()].filter(Boolean).length, directories: directories.length }))
  return Object.fromEntries(files.map((file) => [
    file, parents.has(file) ? repositories.get(parents.get(file)!) : undefined,
  ]))
}

/** Read current branches in one helper instead of activating a VCS-provider location per checkout. */
export async function loadRepositoryBranches(
  client: Pick<OpenCodeClient, "session" | "event">,
  directory: string,
  root: string,
  repositories: readonly string[],
  signal: AbortSignal,
  trace: Diagnostics = silentDiagnostics,
): Promise<Record<string, string | undefined>> {
  signal.throwIfAborted()
  const pending = [...new Set(repositories)]
  const branches = Object.fromEntries(pending.map((repository) => [repository, undefined])) as Record<string, string | undefined>
  if (!pending.length) return branches
  const base = actionVariables(root, undefined, "", "").repository
  actionVariables(directory, undefined, "", "")
  for (const repository of pending) {
    actionVariables(repository, undefined, "", "")
    if (repository !== base && !repository.startsWith(base === "/" ? "/" : `${base}/`)) {
      throw new Error("The checkout is outside the review workspace.")
    }
  }
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  const script = `for repository do
  git --no-optional-locks -C "$repository" symbolic-ref --quiet HEAD 2>/dev/null
  printf '\\0%s\\0' "$?"
done`
  try {
    return await withTemporarySession(client, directory, "Flat Review: repository branches", requestSignal, async (sessionID) => {
      const result = await trace.run("branches.git", (child) => runSessionCommand(client, sessionID,
        shellCommand(root, ["sh", "-c", script, "flat-review-branches", ...pending]), requestSignal, child),
      { repositories: pending.length }, requestSignal)
      if (result.truncated) throw new Error("Branch metadata output was truncated.")
      requestSignal.throwIfAborted()
      const records = result.output.split("\0")
      if (records.length !== pending.length * 2 + 1 || records.at(-1) !== "") throw new Error("Incomplete branch metadata.")
      for (const [index, repository] of pending.entries()) {
        const status = records[index * 2 + 1]
        if (!/^(0|[1-9]\d*)$/.test(status) || Number(status) > 255) throw new Error("Invalid branch metadata status.")
        if (status !== "0") continue
        const value = records[index * 2]
        const branch = value.slice(0, -1)
        if (!value.endsWith("\n") || !branch.startsWith("refs/heads/") || branch.length === 11 || /[\r\n]/.test(branch)) {
          throw new Error("Invalid branch name.")
        }
        branches[repository] = branch.slice(11)
      }
      return branches
    }, false, trace)
  } catch (error) {
    if (signal.aborted) throw error
    trace.event("branches.unavailable", { timeout: requestSignal.aborted })
    return Object.fromEntries(pending.map((repository) => [repository, undefined]))
  }
}

/** Repository roots, not path segments or basenames, identify collapsible groups. */
export function repositoryGroups(files: readonly FileDiffInfo[], repositories: Record<string, string | undefined>) {
  const groups = new Map<string, string[]>()
  for (const file of files) {
    const root = Object.hasOwn(repositories, file.file) ? repositories[file.file] ?? "" : ""
    const paths = groups.get(root) ?? []
    paths.push(file.file)
    groups.set(root, paths)
  }
  return groups
}

/** Shorten only the displayed path; file identity and action/comment paths remain workspace-relative. */
export function repositoryRelativePath(root: string | undefined, repository: string | undefined, file: string): string {
  const absolute = absoluteFile(root, file)
  return repository && absolute?.startsWith(`${repository}/`) ? absolute.slice(repository.length + 1) : file
}

/** Split only the discovered checkout's segment for emphasis, preserving the displayed directory verbatim. */
export function repositoryPathParts(root: string | undefined, repository: string | undefined, file: string): [string, string, string] {
  const directory = file.slice(0, file.lastIndexOf("/") + 1)
  const relative = repositoryRelativePath(root, repository, file)
  if (relative === file) return [directory, "", ""]
  const checkout = file.slice(0, -relative.length - 1)
  const start = checkout.lastIndexOf("/") + 1
  return [directory.slice(0, start), checkout.slice(start), directory.slice(checkout.length)]
}
