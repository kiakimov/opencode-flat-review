import type { OpenCodeClient } from "@opencode/client"
import { absoluteFile } from "./diff.ts"

/** Ask OpenCode's existing discovery for this file's parent, never guess a repository from a path segment. */
export async function repositoryForFile(
  client: Pick<OpenCodeClient, "location" | "project">,
  root: string,
  file: string,
  signal: AbortSignal,
): Promise<string> {
  const absolute = absoluteFile(root, file)
  if (!absolute) throw new Error("The file is outside the review workspace.")
  const directory = absolute.slice(0, absolute.lastIndexOf("/")) || "/"
  const metadata = await client.location.get({ location: { directory } }, { signal })
  const projects = await client.project.list(undefined, { signal })
  const project = projects.find((project) => project.id === metadata.project.id)
  const repository = metadata.project.directory
  const base = root.replace(/\/+$/, "") || "/"
  if (project?.vcs !== "git" || repository !== base && !repository.startsWith(base === "/" ? "/" : `${base}/`)) {
    throw new Error("No Git repository inside this workspace was resolved for this file.")
  }
  return repository
}
