/** Expansion is keyed by the complete provider path, never by a basename. */
export function setExpanded(current: ReadonlyMap<string, boolean>, files: readonly string[], open: boolean) {
  const next = new Map(current)
  for (const file of files) next.set(file, open)
  return next
}

/** Successful refreshes forget disappeared files without changing the state of surviving files. */
export function pruneExpansion(current: Map<string, boolean>, files: readonly string[]) {
  const changed = new Set(files)
  return [...current.keys()].some((file) => !changed.has(file)) ?
    new Map([...current].filter(([file]) => changed.has(file))) : current
}

export interface ReviewViewState {
  workspace: string
  query: string
  actionsCollapsed: boolean
  expansion: Map<string, boolean>
  repositoryExpansion: Map<string, boolean>
}

/** Window-only views are isolated by session and directory, independently of panel mounts. */
export interface ReviewViewMemory {
  sessions: Record<string, ReviewViewState | undefined>
}

/** Transport reconnections are not workspace changes; a different workspace never inherits review state. */
export function viewForWorkspace(state: ReviewViewState | undefined, workspace: string): ReviewViewState {
  return state?.workspace === workspace ? state : { workspace, query: "", actionsCollapsed: false, expansion: new Map(), repositoryExpansion: new Map() }
}
