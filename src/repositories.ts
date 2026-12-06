import type { FileDiffInfo, OpenCodeClient } from "@opencode/client"
import { absoluteFile } from "./diff.ts"
import { repositoryForFile } from "./file-actions.ts"

/** Share one public discovery lookup per parent directory in either display mode. */
export async function resolveRepositories(
  client: Pick<OpenCodeClient, "location" | "project">,
  root: string,
  files: readonly string[],
  signal: AbortSignal,
): Promise<Record<string, string | undefined>> {
  const parents = new Map<string, { file: string; repository?: string }>()
  for (const file of files) {
    if (!absoluteFile(root, file)) continue
    const parent = file.slice(0, file.lastIndexOf("/") + 1)
    if (!parents.has(parent)) parents.set(parent, { file })
  }
  const pending = [...parents.values()]
  let index = 0
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
    while (index < pending.length) {
      signal.throwIfAborted()
      const current = pending[index++]
      try {
        current.repository = await repositoryForFile(client, root, current.file, signal)
      } catch (error) {
        if (signal.aborted) throw error
        // Discovery failures keep their files visible in an explicit unresolved group.
      }
    }
  }))
  signal.throwIfAborted()
  return Object.fromEntries(files.map((file) => [
    file, absoluteFile(root, file) ? parents.get(file.slice(0, file.lastIndexOf("/") + 1))?.repository : undefined,
  ]))
}

/** Read each checkout's current branch once; unavailable branch metadata never hides its files. */
export async function loadRepositoryBranches(
  client: Pick<OpenCodeClient, "vcs" | "event">,
  repositories: readonly string[],
  signal: AbortSignal,
): Promise<Record<string, string | undefined>> {
  const pending = [...new Set(repositories)]
  const branches: Record<string, string | undefined> = {}
  let index = 0
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
    while (index < pending.length) {
      signal.throwIfAborted()
      const repository = pending[index++]
      try {
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
        let info = await client.vcs.get({ location: { directory: repository } }, { signal: requestSignal })
        if (!info.data.provider) {
          const events = client.event.subscribe({ types: ["plugin.updated"], signal: requestSignal })[Symbol.asyncIterator]()
          try {
            await events.next()
            // Recheck after subscribing so activation between the first read and subscription cannot be missed.
            info = await client.vcs.get({ location: { directory: repository } }, { signal: requestSignal })
            while (!info.data.provider) {
              const event = await events.next()
              if (event.done) throw new Error("The checkout's VCS provider is unavailable.")
              if (event.value.type !== "plugin.updated" || event.value.location && event.value.location.directory !== repository) continue
              info = await client.vcs.get({ location: { directory: repository } }, { signal: requestSignal })
            }
          } finally {
            await events.return?.()
          }
        }
        branches[repository] = info.data.branch.current
      } catch (error) {
        if (signal.aborted) throw error
        branches[repository] = undefined
      }
    }
  }))
  signal.throwIfAborted()
  return branches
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
