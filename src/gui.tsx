import { Schema } from "effect"
import { batch, createMemo, createSignal, For, onCleanup, onMount, Show, untrack } from "solid-js"
import { unwrap } from "solid-js/store"
import {
  Command, createKeyed, createLatest, MenuItem, Panel, Plugin, SettingsPage, Store, Style, usePanel,
  type PanelProps, type PanelTab, type ServerRef, type SetupContext, type UiMenuEntry,
} from "@opencode/plugin/gui"
import type { FileDiffInfo, OpenCodeClient } from "@opencode/client"
import { ReviewDataSource, type ReviewState } from "./data-source.ts"
import { absoluteFile, numberColumnDigits, parsePatch, sourceText, type DiffLine } from "./diff.ts"
import { pruneExpansion, setExpanded, viewForWorkspace, type ReviewViewMemory, type ReviewViewState } from "./expansion.ts"
import { isReviewEvent, metadataRefreshPlan, pollingIntervalMs, stagingRefreshDue } from "./refresh.ts"
import { clickLines, isLineSelected, linePoint, type LineSelection } from "./comments.ts"
import { repositoryForFile } from "./file-actions.ts"
import { DEFAULT_CONTEXT, CONTEXT_LOOKAHEAD, MAX_CONTEXT, FULL_CONTEXT, contextSegments, loadFileContext, matchesContext, visibleContext } from "./context.ts"
import { actionVariables, actionsForScope, buildActionCommand, defaultActionsJSON, parseActionsJSON, usesVariable, type ActionScope, type CustomAction } from "./actions.ts"
import { LocalActions } from "./local-action-ipc.ts"
import { launchLocalAction } from "./local-actions.ts"
import { emptyActionDraft, runSessionCommand, withTemporarySession, type ActionDraftMemory } from "./shell-actions.ts"
import { defaultGeneratePrompt, generateCommitFields } from "./generate.ts"
import { readStaging, stagingCommand, type StagedFile } from "./staging.ts"
import { highlightPatch } from "./syntax.ts"
import { anchorContextScroll } from "./scroll.ts"
import { fileIcon } from "./file-icons.ts"
import iconCatalog from "virtual:flat-review-file-icons"
import { loadRepositoryBranches, repositoryGroups, repositoryPathParts, repositoryRelativePath, resolveRepositories } from "./repositories.ts"
import css from "./style.css?inline"
import commentFilled from "./icons/comment-filled.svg?raw"
import { applySent, buildNoticeAnchors, detachNotice, noticeForLine, noticesForFile, type NoticeState, type ReviewNotice } from "./notices.ts"
import { attachInlineComment, matchesPending, pendingOverlaps, prepareComment, type InlineCommentState, type PendingComment } from "./inline-comments.ts"
import { createDiagnostics, diagnosticWriter, silentDiagnostics, type DiagnosticEntry, type Diagnostics } from "./diagnostics.ts"
import { DiagnosticLog } from "./diagnostics-ipc.ts"

const preferences = {
  pollingEnabled: false,
  pollingIntervalSeconds: "5",
  refreshOnEvents: true,
  defaultExpanded: false,
  actionsJSON: defaultActionsJSON,
  generatePrompt: defaultGeneratePrompt,
  groupByRepository: false,
  stagingEnabled: true,
  wrapLines: false,
}

const Preferences = Schema.Struct({
  pollingEnabled: Schema.Boolean,
  pollingIntervalSeconds: Schema.String,
  refreshOnEvents: Schema.Boolean,
  defaultExpanded: Schema.Boolean,
  actionsJSON: Schema.String,
  generatePrompt: Schema.String,
  groupByRepository: Schema.Boolean,
  stagingEnabled: Schema.Boolean,
  wrapLines: Schema.Boolean,
})

const definition = Plugin.define({
  icons: { commentFilled },
  stores: {
    preferences: Store.global(Preferences, preferences),
  },
  i18n: { en: { title: "Flat Review" } },
})

type Context = SetupContext<typeof definition>

/** Native actions always precede the configurable group, without a dangling separator. */
function menuItems(standard: UiMenuEntry[], custom: readonly UiMenuEntry[]): UiMenuEntry[] {
  return [...standard, ...(custom.length ? [{ type: "separator" as const }, ...custom] : [])]
}

interface InlineEditorActions {
  target: (file: FileDiffInfo) => PendingComment | undefined
  open: (file: FileDiffInfo, base: FileDiffInfo, selection?: LineSelection, lines?: readonly DiffLine[], keepAnchor?: boolean) => boolean
  change: (id: string, text: string) => void
  cancel: (id: string) => void
  available: () => boolean
  commit: (id: string) => void
  mounted: (id: string, mounted: boolean) => void
}

/** Mounting never owns the text or steals focus when a filter/group is changed. */
function CommentEditor(props: { ctx: Context; draft: PendingComment; actions: InlineEditorActions; fallback?: boolean; row?: boolean }) {
  const ctx = props.ctx
  const id = props.draft.id
  onMount(() => { if (!props.fallback) props.actions.mounted(id, true) })
  onCleanup(() => { if (!props.fallback) props.actions.mounted(id, false) })
  return <div class="fr-editor-row" classList={{ "fr-editor-block": !props.row, "fr-editor-fallback": !!props.fallback }} role={props.row ? "row" : undefined}>
    <div role={props.row ? "cell" : undefined} aria-colspan={props.row ? 2 : undefined}>
      <div class="fr-comment-editor" role="group" aria-label={`Comment on ${props.draft.quote.source.label}`}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.isComposing) return
          event.preventDefault()
          event.stopPropagation()
          props.actions.cancel(props.draft.id)
        }}>
        <Show when={props.fallback}><strong>{props.draft.quote.source.label}</strong></Show>
        <Show when={!props.actions.available()}>
          <p role="status">The source changed or commenting is unavailable. Your text is preserved; cancel and reselect to use a new snapshot.</p>
        </Show>
        <textarea data-fr-editor={props.draft.id} aria-label="Review comment" placeholder="Leave a comment…"
          rows={3} value={props.draft.text} onInput={(event) => props.actions.change(props.draft.id, event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.isComposing) return
            event.stopPropagation()
            if (event.shiftKey && !event.metaKey) return
            event.preventDefault()
            if (event.metaKey) {
              // shortcut: Command+Enter lacks native undo/caret scrolling; use native insertion when a supported API exists.
              const input = event.currentTarget
              input.setRangeText("\n", input.selectionStart, input.selectionEnd, "end")
              props.actions.change(props.draft.id, input.value)
            } else {
              props.actions.commit(props.draft.id)
            }
          }} />
        <div class="fr-editor-actions">
          <ctx.ui.Button size="small" variant="ghost" onClick={() => props.actions.cancel(props.draft.id)}>Cancel</ctx.ui.Button>
          <ctx.ui.Button size="small" variant="contrast" disabled={!props.actions.available() || !props.draft.text.trim()}
            onClick={() => props.actions.commit(props.draft.id)}>Comment</ctx.ui.Button>
        </div>
      </div>
    </div>
  </div>
}

/** The visible panel owns its requests and timers; routing never reuses data from another workspace. */
function FlatReview(props: PanelProps & {
  ctx: Context; noticeState: NoticeState; updateNotices: (change: (state: NoticeState) => void) => void
  inlineState: InlineCommentState; updateInline: (change: (state: InlineCommentState) => void) => void
  viewState: ReviewViewMemory; updateViews: (change: (state: ReviewViewMemory) => void) => void
  actionDrafts: ActionDraftMemory; updateActionDrafts: (change: (state: ActionDraftMemory) => void) => void
  diagnosticWrite?: (entry: DiagnosticEntry) => void
}) {
  const ctx = props.ctx
  const frame = usePanel()
  const panelID = props.diagnosticWrite ? crypto.randomUUID() : ""
  const diagnostics = props.diagnosticWrite ? createDiagnostics(props.diagnosticWrite, () => untrack(() => ({
    panelID, sessionID: props.session.id, serverID: props.session.server.id, directory: props.session.directory,
  }))) : silentDiagnostics
  const source = new ReviewDataSource(Date.now, diagnostics)
  const [state, setState] = createSignal<ReviewState>(source.state)
  const [contextRequests, setContextRequests] = createSignal(0)
  const trackContext = () => {
    setContextRequests((count) => count + 1)
    let active = true
    return () => {
      if (!active) return
      active = false
      setContextRequests((count) => Math.max(0, count - 1))
    }
  }
  const workspaceKey = () => JSON.stringify([props.session.server.id, props.session.directory])
  const viewKey = () => JSON.stringify([props.session.key, props.session.directory])
  const view = createMemo(() => viewForWorkspace(props.viewState.sessions[viewKey()], workspaceKey()))
  const setView = (next: ReviewViewState) => {
    const key = viewKey()
    props.updateViews((state) => { state.sessions[key] = next })
  }
  const query = () => view().query
  const setQuery = (query: string) => setView({ ...view(), query })
  const prefs = ctx.stores.preferences
  const configuration = createMemo(() => parseActionsJSON(prefs.value.actionsJSON))
  const actionDraft = createMemo(() => props.actionDrafts.sessions[viewKey()] ?? emptyActionDraft())
  const actionBusy = () => !!(actionDraft().running || actionDraft().generating)
  const changeActionText = (field: "message" | "description", text: string) => {
    const key = viewKey()
    props.updateActionDrafts((memory) => {
      const draft = memory.sessions[key] ??= emptyActionDraft()
      draft[field] = text
      draft.revision++
    })
  }
  const allFiles = createMemo(() => {
    const snapshot = state()
    return source.isWorkspace(props.session.server.id, props.session.directory) ? snapshot.files : []
  })
  const [contextDigits, setContextDigits] = createSignal({ key: "", digits: 0 })
  const gutterDigits = createMemo(() => Math.max(numberColumnDigits(allFiles(), MAX_CONTEXT),
    contextDigits().key === viewKey() ? contextDigits().digits : 0))
  const trackContextDigits = (key: string, digits: number) => {
    if (key !== viewKey()) return
    setContextDigits((previous) => ({ key, digits: Math.max(previous.key === key ? previous.digits : 0, digits) }))
  }
  const files = createMemo(() => allFiles().filter((file) =>
    file.file.toLocaleLowerCase().includes(query().toLocaleLowerCase()),
  ))
  const paths = createMemo(() => files().map((file) => file.file))
  const byPath = createMemo(() => new Map(allFiles().map((file) => [file.file, file])))
  const repositoryPaths = createMemo(() => JSON.stringify(allFiles().map((file) => file.file)))
  const reviewRoot = createMemo(() => state().root)
  const [groupingAttempt, setGroupingAttempt] = createSignal(0)
  const groupingTarget = createMemo(() => frame.visible() && !!reviewRoot() &&
    props.session.server.connected && {
      key: workspaceKey(), directory: props.session.directory, root: reviewRoot()!, client: props.session.server.client,
      paths: repositoryPaths(), attempt: groupingAttempt(),
    })
  const membership = createLatest(groupingTarget, (current, signal) => diagnostics.run("repositories", async (trace) => {
    const paths = JSON.parse(current.paths) as string[]
    let repositories: Record<string, string | undefined>
    try {
      repositories = await resolveRepositories(current.client, current.directory, current.root, paths,
        AbortSignal.any([signal, ctx.signal, AbortSignal.timeout(20_000)]), trace)
    } catch (error) {
      if (signal.aborted || ctx.signal.aborted) throw error
      // A current-workspace deadline must not leave the previous ownership/index snapshot actionable.
      trace.event("repositories.unavailable", { errorType: error instanceof Error ? error.name : typeof error })
      repositories = Object.fromEntries(paths.map((path) => [path, undefined]))
    }
    return { key: current.key, root: current.root, client: current.client,
      paths: current.paths, attempt: current.attempt, repositories }
  }, { attempt: current.attempt, root: current.root }, signal))
  const repositories = createMemo(() => {
    const latest = membership.latest
    return latest && latest.key === workspaceKey() && latest.root === state().root &&
      unwrap(latest.client) === unwrap(props.session.server.client) ? latest.repositories : undefined
  })
  const metadataReady = createMemo(() => !!repositories() && !membership.loading &&
    membership.latest?.paths === repositoryPaths() && membership.latest.attempt === groupingAttempt())
  const branchRoots = createMemo(() => JSON.stringify([...new Set(Object.values(repositories() ?? {})
    .filter((repository): repository is string => !!repository))]))
  const [branchRefresh, setBranchRefresh] = createSignal(0)
  let branchStartedAt = 0
  let branchFiles: readonly FileDiffInfo[] | undefined
  const branchTarget = createMemo(() => frame.visible() && props.session.server.connected && metadataReady() && branchRoots() !== "[]" && {
    key: workspaceKey(), directory: props.session.directory, root: reviewRoot(), client: props.session.server.client,
    roots: branchRoots(), attempt: branchRefresh(),
  })
  const branchInfo = createLatest(branchTarget, (current, signal) => {
    branchStartedAt = Date.now()
    return diagnostics.run("branches", async (trace) => ({
      key: current.key, root: current.root, client: current.client, roots: current.roots,
      branches: await loadRepositoryBranches(current.client, current.directory, current.root!, JSON.parse(current.roots),
        AbortSignal.any([signal, ctx.signal]), trace),
    }), () => ({ attempt: current.attempt, repositories: JSON.parse(current.roots).length }), signal)
  })
  const [branchQueued, setBranchQueued] = createSignal(false)
  createKeyed(() => branchQueued() && !branchInfo.loading && branchTarget(), () => {
    setBranchQueued(false)
    setBranchRefresh((value) => value + 1)
  })
  const branches = createMemo(() => {
    const latest = branchInfo.latest
    return latest && latest.key === workspaceKey() && latest.root === reviewRoot() &&
      latest.roots === branchRoots() && unwrap(latest.client) === unwrap(props.session.server.client) ? latest.branches : {}
  })
  const [stagingRefresh, setStagingRefresh] = createSignal(0)
  let stagingStartedAt = 0
  let stagingFiles: readonly FileDiffInfo[] | undefined
  const stagingTarget = createMemo(() => prefs.value.stagingEnabled && frame.visible() && props.session.server.connected &&
    metadataReady() && branchRoots() !== "[]" && {
      key: workspaceKey(), root: reviewRoot(), client: props.session.server.client,
      directory: props.session.directory, roots: branchRoots(), attempt: stagingRefresh(),
    })
  const staging = createLatest(stagingTarget, async (current, signal) => {
    stagingStartedAt = Date.now()
    return diagnostics.run("staging", async (trace) => ({
      key: current.key, root: current.root, client: current.client, roots: current.roots,
      repositories: await readStaging(current.client, current.directory, JSON.parse(current.roots),
        AbortSignal.any([signal, ctx.signal, AbortSignal.timeout(20_000)]), trace),
    }), () => ({ attempt: current.attempt, repositories: JSON.parse(current.roots).length }), signal)
  })
  const [stagingQueued, setStagingQueued] = createSignal(false)
  const requestStaging = (reason = "unspecified") => {
    diagnostics.event("staging.request", { reason, loading: staging.loading })
    if (!prefs.value.stagingEnabled || state().status !== "ready") return
    if (staging.loading) setStagingQueued(true)
    else setStagingRefresh((value) => value + 1)
  }
  createKeyed(() => stagingQueued() && !staging.loading && stagingTarget(), () => {
    setStagingQueued(false)
    setStagingRefresh((value) => value + 1)
  })
  const stagedRepositories = () => {
    const latest = staging.latest
    return latest && latest.key === workspaceKey() && latest.root === reviewRoot() &&
      unwrap(latest.client) === unwrap(props.session.server.client) ? latest.repositories : {}
  }
  const stagedRepository = (repository: string) => {
    const data = stagedRepositories()[repository]
    return data && !("error" in data) ? data : undefined
  }
  const stagedFile = (file: FileDiffInfo) => {
    const repository = repositories()?.[file.file]
    return repository ? stagedRepository(repository)?.files.get(repositoryRelativePath(state().root, repository, file.file)) : undefined
  }
  const stagingError = (repository: string) => {
    const data = stagedRepositories()[repository]
    return data && "error" in data ? data.error : staging.error ? String(staging.error) : "Stage state is unavailable; refresh to retry."
  }
  const stagingBusy = () => !prefs.value.stagingEnabled || actionBusy() || !props.session.server.connected || state().status !== "ready" ||
    !source.isWorkspace(props.session.server.id, props.session.directory)
  const unsubscribe = source.subscribe((next) => batch(() => {
    setState(next)
    if (next.status !== "ready" || !source.isWorkspace(props.session.server.id, props.session.directory)) return
    // Coalesce updates during a batch into one follow-up instead of cancelling or losing them.
    if (!next.refreshing) {
      const now = Date.now()
      const plan = metadataRefreshPlan(next.refreshReasons ?? [], metadataReady(),
        stagingRefreshDue(branchFiles, next.files, branchStartedAt, now),
        stagingRefreshDue(stagingFiles, next.files, stagingStartedAt, now))
      if (plan.retryOwnership) setGroupingAttempt((value) => value + 1)
      if (plan.waitForOwnership) {
        // Fresh ownership starts the metadata reads itself; do not queue a second identical pass.
        setBranchQueued(false)
        setStagingQueued(false)
      } else {
        if (plan.branches) {
          if (branchInfo.loading) setBranchQueued(true)
          else setBranchRefresh((value) => value + 1)
        }
        if (plan.staging) requestStaging("snapshot")
      }
      branchFiles = next.files
      stagingFiles = next.files
    }
    const current = view()
    const expansion = pruneExpansion(current.expansion, next.files.map((file) => file.file))
    if (expansion !== current.expansion) setView({ ...current, expansion })
  }))
  onCleanup(() => { unsubscribe(); source.dispose() })
  const groups = createMemo(() => repositoryGroups(files(), repositories() ?? {}))
  const grouped = createMemo(() => !!(prefs.value.groupByRepository && repositories()))
  const repositoryExpansion = () => view().repositoryExpansion
  const repositoryCollapsed = (repository: string) => repositoryExpansion().get(repository) === false
  const clearEmptyComment = (paths: readonly string[]) => {
    const draft = pending()
    if (draft && !draft.text.trim() && draft.context.directory === props.session.directory &&
      draft.context.root === state().root && paths.includes(draft.file.file)) inline.cancel(draft.id)
  }
  const toggleRepository = (repository: string) => {
    if (!repositoryCollapsed(repository)) clearEmptyComment(repositoryGroups(allFiles(), repositories() ?? {}).get(repository) ?? [])
    setView({ ...view(), repositoryExpansion: setExpanded(repositoryExpansion(), [repository], repositoryCollapsed(repository)) })
  }
  const totals = createMemo(() => allFiles().reduce(
    (sum, file) => ({ additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions }),
    { additions: 0, deletions: 0 },
  ))
  const expanded = (file: string) => view().expansion.get(file) ?? prefs.value.defaultExpanded
  const hasExpanded = createMemo(() => grouped() ?
    [...groups().keys()].some((repository) => !repositoryCollapsed(repository)) :
    paths().some(expanded))
  const toggle = (file: string) => {
    if (expanded(file)) clearEmptyComment([file])
    setView({ ...view(), expansion: setExpanded(view().expansion, [file], !expanded(file)) })
  }
  const expandAll = (open: boolean) => {
    if (!open) clearEmptyComment(grouped() ?
      [...repositoryGroups(allFiles(), repositories() ?? {})].flatMap(([repository, files]) => groups().has(repository) ? files : []) : paths())
    setView({
      ...view(), expansion: setExpanded(view().expansion, paths(), open),
      repositoryExpansion: grouped() ? setExpanded(repositoryExpansion(), [...groups().keys()], open) : repositoryExpansion(),
    })
  }

  createKeyed(
    () => frame.visible() && {
      server: props.session.server,
      directory: props.session.directory,
      connected: props.session.server.connected && !!props.session.location,
      client: props.session.server.client,
      data: props.session.server.data,
      interval: prefs.value.pollingEnabled ? pollingIntervalMs(prefs.value.pollingIntervalSeconds) : undefined,
      events: prefs.value.refreshOnEvents,
    },
    (target) => {
      source.setTarget(target.directory ? {
        serverID: target.server.id, directory: target.directory, client: target.client, connected: target.connected,
      } : undefined)
      let debounce: ReturnType<typeof setTimeout> | undefined
      let scheduledReason = ""
      let coalescedEvents = 0
      const reasons = props.diagnosticWrite ? new Set<string>() : undefined
      const refresh = (reason: string) => {
        scheduledReason = reason
        reasons?.add(reason)
        if (reasons) coalescedEvents++
        clearTimeout(debounce)
        debounce = setTimeout(() => {
          diagnostics.event("refresh.debounced", () => ({
            reason: scheduledReason, reasons: reasons ? [...reasons].join(",") : undefined, triggers: coalescedEvents,
          }))
          reasons?.clear()
          coalescedEvents = 0
          void source.refresh(scheduledReason)
        }, 100)
      }
      const stop = target.data.listen(({ details }) => {
        if (!target.events) return
        if (isReviewEvent(details, target.directory)) refresh(`event:${details.type}`)
      })
      // Filesystem events need not cover unopened files in independent nested repositories.
      const timer = target.interval !== undefined && target.connected ? setInterval(() => {
        if (source.canPoll) void source.refresh("polling")
      }, target.interval) : undefined
      const focus = () => { if (target.events) refresh("focus") }
      window.addEventListener("focus", focus)
      void source.refresh("visible")
      onCleanup(() => {
        clearInterval(timer)
        clearTimeout(debounce)
        stop()
        window.removeEventListener("focus", focus)
        source.pause()
      })
    },
    {
      equals: (a, b) => a.server === b.server && a.directory === b.directory && a.connected === b.connected &&
        a.client === b.client && a.data === b.data && a.interval === b.interval && a.events === b.events,
      otherwise: () => source.pause(),
    },
  )

  if (props.diagnosticWrite) {
    createKeyed(() => ({
      refresh: state().refreshing, context: contextRequests(), repositories: membership.loading,
      branches: branchInfo.loading, staging: staging.loading, status: state().status,
    }), (busy) => diagnostics.event("review.busy", busy))
    createKeyed(() => frame.visible(), (visible) => {
      if (!visible) return
      let previous = performance.now()
      diagnostics.event("panel.visible", { polling: prefs.value.pollingEnabled, refreshOnEvents: prefs.value.refreshOnEvents })
      const timer = setInterval(() => {
        const now = performance.now()
        const delayedMs = now - previous - 1_000
        previous = now
        if (delayedMs >= 250 && document.visibilityState === "visible") diagnostics.event("ui.timer.delay", { delayedMs })
      }, 1_000)
      onCleanup(() => { clearInterval(timer); diagnostics.event("panel.hidden") })
    })
  }

  const run = (action: () => Promise<unknown>) => {
    void action().catch((error: unknown) => ctx.toast.show({
      title: "Flat Review action failed", variant: "error",
      description: error instanceof Error ? error.message : String(error),
    }))
  }
  const canComment = () => !!state().root && source.isWorkspace(props.session.server.id, props.session.directory) &&
    ctx.sessions.current()?.key === props.session.key &&
    ctx.screen.current() === props.screen && props.screen.composer.quotable()
  const commentContext = () => ({
    sessionKey: props.session.key, serverID: props.session.server.id,
    directory: props.session.directory, root: state().root ?? "",
  })
  const pending = () => props.inlineState.sessions[props.session.key]
  const [mountedEditor, setMountedEditor] = createSignal("")
  let panel!: HTMLElement
  const focusEditor = (id: string) => {
    const active = document.activeElement
    window.requestAnimationFrame(() => {
      if (document.activeElement === active) panel.querySelector<HTMLTextAreaElement>(`textarea[data-fr-editor="${id}"]`)?.focus()
    })
  }
  const inline: InlineEditorActions = {
    target: (file) => {
      const draft = pending()
      return draft && matchesPending(draft, file, commentContext()) ? draft : undefined
    },
    open: (file, base, selection, lines, keepAnchor) => {
      if (!canComment()) return false
      const current = pending()
      if (current && (!selection || !current.selection || current.text.trim() ||
        !matchesPending(current, byPath().get(current.file.file), commentContext()))) {
        focusEditor(current.id)
        ctx.toast.show({ title: "Finish the open comment first", description: "Use Comment or Cancel before starting another comment." })
        return false
      }
      try {
        const draft = prepareComment(file, base, commentContext(), selection, lines)
        const notices = noticesForFile(props.noticeState.sessions[props.session.key]?.items ?? [], base, props.session.directory, state().root)
        if (pendingOverlaps(draft, notices)) throw new Error(draft.selection ?
          "These lines already have a comment. Remove its notice first or select unmarked lines." :
          "This file already has a comment. Remove its notice first.")
        const sameFile = current && matchesPending(current, base, commentContext())
        if (sameFile && keepAnchor) draft.anchor = current.anchor
        props.updateInline((state) => {
          if (sameFile) Object.assign(state.sessions[draft.context.sessionKey]!, draft, { id: current.id })
          else state.sessions[draft.context.sessionKey] = draft
        })
        if (!sameFile || !keepAnchor) focusEditor(sameFile ? current.id : draft.id)
        return true
      } catch (error) {
        ctx.toast.show({ title: "Could not open comment", variant: "error", description: String(error) })
        return false
      }
    },
    change: (id, text) => props.updateInline((state) => {
      const draft = state.sessions[props.session.key]
      if (draft?.id === id) draft.text = text
    }),
    cancel: (id) => props.updateInline((state) => {
      if (state.sessions[props.session.key]?.id === id) delete state.sessions[props.session.key]
    }),
    available: () => {
      const draft = pending()
      return !!draft && canComment() && matchesPending(draft, byPath().get(draft.file.file), commentContext()) &&
        !pendingOverlaps(draft, noticesForFile(props.noticeState.sessions[props.session.key]?.items ?? [],
          draft.file, props.session.directory, state().root))
    },
    commit: (id) => {
      const draft = pending()
      if (!draft || draft.id !== id || !inline.available()) return
      try {
        const quote = attachInlineComment(props.screen, {
          sessionKey: ctx.sessions.current()?.key, directory: ctx.sessions.current()?.directory, screen: ctx.screen.current(),
        }, draft)
        if (!quote) return
        props.updateNotices((state) => {
          const notices = state.sessions[draft.context.sessionKey] ??= { items: [], lastSequence: 0 }
          if (!notices.items.some((item) => item.id === quote.commentID)) notices.items.push({
            id: quote.commentID, file: draft.file.file, directory: draft.context.directory, root: draft.context.root,
            patch: draft.file.patch, selection: draft.selection, text: quote.text, subject: quote.source.subject,
          })
        })
        inline.cancel(id)
      } catch (error) {
        ctx.toast.show({ title: "Could not add comment", variant: "error", description: String(error) })
      }
    },
    mounted: (id, mounted) => setMountedEditor((current) => mounted ? id : current === id ? "" : current),
  }
  const removeNotice = (notice: ReviewNotice): boolean => {
    const session = props.session
    try {
      if (!detachNotice(props.screen, {
        sessionKey: ctx.sessions.current()?.key, directory: ctx.sessions.current()?.directory, screen: ctx.screen.current(),
      }, { sessionKey: session.key, directory: session.directory }, notice, props.noticeState.sessions[session.key]?.items ?? [])) return false
      props.updateNotices((state) => {
        const draft = state.sessions[session.key]
        if (draft) draft.items = draft.items.filter((item) => item.id !== notice.id)
      })
      return true
    } catch (error) {
      ctx.toast.show({ title: "Could not remove comment", variant: "error", description: error instanceof Error ? error.message : String(error) })
      return false
    }
  }
  const refreshAfterCommand = (refreshStaged = true) => {
    const key = props.session.key
    const serverID = props.session.server.id
    const directory = props.session.directory
    const client = props.session.server.client
    const active = () => ctx.sessions.current()?.key === key && source.isWorkspace(serverID, directory) &&
      unwrap(props.session.server.client) === unwrap(client)
    return async () => {
      if (!active()) return
      await source.refreshAfterCommand(refreshStaged ? "post-command" : "post-command-read")
    }
  }
  const openAction = async (action: CustomAction | boolean, targets: {
    file: FileDiffInfo; repository: string; path?: string; staging?: StagedFile; excludedPaths?: string[]
  }[], batch = false) => {
    if (actionBusy()) throw new Error("Another action is running in this session.")
    if (!props.session.server.connected || state().status !== "ready" || !state().root ||
      !source.isWorkspace(props.session.server.id, props.session.directory)) throw new Error("The session workspace is unavailable.")
    const session = props.session
    const sessionKey = session.key
    const directory = session.directory
    const visit = session.visit
    const client = session.server.client
    const root = state().root!
    if (!targets.length || targets.some((target) => !target.repository)) throw new Error("The repository is unresolved; refresh and retry.")
    const key = viewKey()
    const text = prefs.value.actionsJSON
    const index = typeof action === "boolean" ? -1 : configuration().actions.indexOf(action)
    if (typeof action !== "boolean" && index < 0) throw new Error("The action settings changed.")
    const filter = query()
    const { message, description } = actionDraft()
    const refresh = refreshAfterCommand()
    const validate = () => {
      if (typeof action === "boolean" && !prefs.value.stagingEnabled) throw new Error("Stage controls were disabled; the command was not run.")
      if (ctx.sessions.current()?.key !== sessionKey || ctx.sessions.current()?.visit !== visit ||
        ctx.sessions.current()?.directory !== directory || unwrap(session.server.client) !== unwrap(client) ||
        prefs.value.actionsJSON !== text || batch && query() !== filter ||
        !session.server.connected || !source.isWorkspace(session.server.id, directory) || state().status !== "ready") {
        throw new Error("The session, filter, workspace or action settings changed; remaining commands were not run.")
      }
    }
    const id = crypto.randomUUID()
    props.updateActionDrafts((memory) => { (memory.sessions[key] ??= emptyActionDraft()).running = id })
    try {
      const promptTarget = targets.length > 1 ? `${targets.length} repositories` :
        targets[0].repository.split("/").filter(Boolean).at(-1) ?? "/"
      const prompt = typeof action !== "boolean" && usesVariable(action, "prompt") ?
        await ctx.dialogs.prompt({ title: `${action.label} (${promptTarget})`, submit: "OK" }) : ""
      if (prompt === undefined) return
      validate()
      const commands = targets.map((target) => {
        const values = actionVariables(target.repository, target.path, message, description, prompt)
        return { ...target, values, command: typeof action === "boolean" ?
          stagingCommand(target.repository, target.staging, action, target.excludedPaths) : buildActionCommand(action, values) }
      })
      if (typeof action !== "boolean" && action.confirm && !await ctx.dialogs.confirm({
        title: action.label, description: commands.map((target) => target.path ?? target.repository).join("\n"), confirm: "Run", danger: true,
      })) return
      // Snapshot targets and fields once: refreshes may remove rows, but must never add batch targets.
      for (const target of commands) {
        await diagnostics.run("action.target", async (trace) => {
          validate()
          const repository = await repositoryForFile(client, directory, root, target.file.file,
            AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]), trace)
          if (repository !== target.repository) throw new Error("Repository ownership changed; remaining commands were not run.")
          validate()
          try {
            if (typeof action !== "boolean" && action.local) {
              await trace.run("action.local", () => ctx.main(LocalActions).run({
                action: index, configuration: text, repository, file: target.path,
                message: target.values.message, description: target.values.description, prompt: target.values.prompt,
              }), { repository })
            } else {
              const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(120_000)])
              const title = `Flat Review: action — ${typeof action === "boolean" ? action ? "Stage" : "Unstage" : action.label}`
              await trace.run("action", (trace) => withTemporarySession(client, directory, title, signal, (sessionID) => {
                validate()
                return runSessionCommand(client, sessionID, target.command, signal, trace)
              }, true, trace), { repository, stagingAction: typeof action === "boolean" }, signal)
            }
          } catch (error) {
            throw new Error(`${repository}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
          } finally {
            await refresh()
          }
        }, { repository: target.repository, stagingAction: typeof action === "boolean" }, ctx.signal)
      }
    } finally {
      props.updateActionDrafts((memory) => {
        const draft = memory.sessions[key]
        if (draft?.running === id) delete draft.running
      })
    }
  }
  const toggleStage = (file: FileDiffInfo, repositoryContext?: string) => {
    if (stagingBusy()) throw new Error("Wait for stage state to refresh.")
    const repository = repositoryContext ?? repositories()?.[file.file]
    if (!repository) throw new Error("The repository is unresolved; refresh and retry.")
    const data = repositoryContext ? stagedRepository(repository) : stagedFile(file)
    if (!data) throw new Error(stagingError(repository))
    const path = repositoryContext ? undefined : absoluteFile(state().root, file.file)
    if (!repositoryContext && !path) throw new Error("The file is outside the review workspace.")
    return openAction(!data.staged, [{
      file, repository, path, staging: "stagePaths" in data ? data : undefined,
      excludedPaths: "excludedPaths" in data ? data.excludedPaths : undefined,
    }])
  }
  const customItems = (scope: ActionScope, file?: FileDiffInfo, repositoryContext?: string): UiMenuEntry[] =>
    actionsForScope(configuration().actions, scope).map((action) => "command" in action ? {
      label: action.label,
      disabled: actionBusy() || !props.session.server.connected || state().status !== "ready" ||
        (file ? !(repositoryContext ?? repositories()?.[file.file]) : !files().length || groups().has("") || membership.loading) ||
        usesVariable(action, "message") && !actionDraft().message.trim(),
      onSelect: () => run(() => {
        if (file) {
          const path = repositoryContext ? undefined : absoluteFile(state().root, file.file)
          if (!repositoryContext && !path) throw new Error("The file is outside the review workspace.")
          return openAction(action, [{ file, repository: repositoryContext ?? repositories()?.[file.file] ?? "", path }])
        }
        if (groups().has("")) throw new Error("Some visible files have unresolved repositories; refresh and retry.")
        return openAction(action, [...groups()].map(([repository, paths]) => ({
          repository, file: byPath().get(paths[0])!,
        })), true)
      }),
    } : { type: "separator" })
  const bottomActions = createMemo(() => customItems("repository").reverse())
  const generate = async () => {
    if (actionBusy()) throw new Error("Another action is running in this session.")
    const resolved = repositories()
    if (state().status !== "ready" || !props.session.server.connected || !resolved || !allFiles().length) {
      throw new Error("The session workspace or repository discovery is unavailable; refresh and retry.")
    }
    const unresolved = allFiles().find((file) => !resolved[file.file])
    if (unresolved) throw new Error(`Repository could not be determined for ${unresolved.file}; refresh or resolve its ownership before generating.`)
    const roots = [...new Set(Object.values(resolved).filter((value): value is string => !!value))]
    const key = viewKey()
    const origin = { id: props.session.id, directory: props.session.directory }
    const client = props.session.server.client
    const revision = actionDraft().revision
    const id = crypto.randomUUID()
    const refresh = refreshAfterCommand(false)
    props.updateActionDrafts((memory) => { (memory.sessions[key] ??= emptyActionDraft()).generating = id })
    try {
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(120_000)])
      const fields = await diagnostics.run("generate", (trace) => generateCommitFields(client, origin, roots, prefs.value.generatePrompt,
        signal, refresh, trace), { repositories: roots.length }, signal)
      const current = props.actionDrafts.sessions[key]
      if (current?.generating !== id) return
      if (current.revision !== revision) throw new Error("Fields changed while generating; generated text was not applied.")
      props.updateActionDrafts((memory) => {
        const draft = memory.sessions[key]!
        draft.message = fields.message
        draft.description = fields.description
        draft.revision++
      })
    } finally {
      props.updateActionDrafts((memory) => {
        const draft = memory.sessions[key]
        if (draft?.generating === id) delete draft.generating
      })
    }
  }
  const renderFile = (path: string, repository?: string) => {
    const initial = byPath().get(path)!
    return <ChangedFile file={byPath().get(path) ?? initial} displayPath={repositoryRelativePath(state().root, repository, path)}
      pathRepository={grouped() ? undefined : repositories()?.[path]}
      branch={grouped() ? undefined : branches()[repositories()?.[path] ?? ""]}
      ctx={ctx} expanded={expanded(path)} toggle={() => toggle(path)}
      absolute={absoluteFile(state().root, path)}
      stagingEnabled={prefs.value.stagingEnabled}
      staged={stagedFile(byPath().get(path) ?? initial)?.staged}
      stagingBusy={stagingBusy()} stagingError={stagingError(repositories()?.[path] ?? "")}
      toggleStage={() => run(() => toggleStage(byPath().get(path) ?? initial))}
      customActions={customItems(grouped() ? "file" : "all", byPath().get(path) ?? initial)}
      root={state().root} client={props.session.server.client} diagnostics={diagnostics}
      trackContext={trackContext} onContextDigits={trackContextDigits} inline={inline}
      notices={noticesForFile(props.noticeState.sessions[props.session.key]?.items ?? [],
        byPath().get(path) ?? initial, props.session.directory, state().root)} removeNotice={removeNotice}
      contextActive={frame.visible() && props.session.server.connected && !!props.session.location}
      selectionKey={JSON.stringify([props.session.key, props.session.directory])} canComment={canComment()} run={run} />
  }

  return (
    <section ref={panel} class="flat-review" classList={{ "fr-wrap": prefs.value.wrapLines }} aria-label="Flat Review" style={{ "--fr-number-width": `calc(${gutterDigits()}ch + 4px)` }}>
      <header class="fr-toolbar">
        <ctx.ui.Tooltip value={prefs.value.groupByRepository ? "Show flat file list" : "Group by repository"}>
          <ctx.ui.IconButton class="fr-grouping" label="Group by repository"
            icon={prefs.value.groupByRepository ? "file-tree" : "bullet-list"} pressed={prefs.value.groupByRepository}
            onClick={() => prefs.update((draft) => { draft.groupByRepository = !draft.groupByRepository })} />
        </ctx.ui.Tooltip>
        <ctx.ui.Tooltip value={prefs.value.wrapLines ? "Disable line wrapping" : "Wrap lines"}>
          <ctx.ui.IconButton class="fr-wrap-toggle" label="Wrap lines" pressed={prefs.value.wrapLines}
            icon={prefs.value.wrapLines ? "text-wrap" : "code-lines"}
            onClick={() => prefs.update((draft) => { draft.wrapLines = !draft.wrapLines })} />
        </ctx.ui.Tooltip>
        <ctx.ui.Tooltip value="Refresh"><ctx.ui.IconButton class="fr-refresh" label="Refresh" icon="outline-rotate-clockwise"
          busy={state().refreshing || contextRequests() > 0 || membership.loading || branchInfo.loading || staging.loading} onClick={() => {
            diagnostics.event("refresh.request", { reason: "manual" })
            void source.refresh("manual")
          }} /></ctx.ui.Tooltip>
        <ctx.ui.Tooltip value={hasExpanded() ? "Collapse all" : "Expand all"}>
          <ctx.ui.IconButton class="fr-expansion" icon={hasExpanded() ? "collapse" : "expand"}
            label={hasExpanded() ? "Collapse all" : "Expand all"} onClick={() => expandAll(!hasExpanded())} />
        </ctx.ui.Tooltip>
        <div class="fr-filter">
          <ctx.ui.TextInput value={query()} onInput={setQuery} placeholder="Filter filenames and paths" label="Filter changed files" />
        </div>
        <span class="fr-totals">{allFiles().length} files · <span class="fr-add">+{totals().additions}</span> <span class="fr-del">−{totals().deletions}</span></span>
      </header>
      <Show when={mountedEditor() !== pending()?.id && pending()} keyed>{(draft) =>
        <CommentEditor ctx={ctx} draft={draft} actions={inline} fallback />
      }
      </Show>
      <div class="fr-document" onKeyDown={(event) => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || !(event.target instanceof HTMLElement) ||
          !event.target.matches(".fr-file-toggle")) return
        const headers = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".fr-file-toggle")]
        const current = headers.indexOf(event.target as HTMLButtonElement)
        const index = event.key === "Home" ? 0 : event.key === "End" ? headers.length - 1 :
          Math.max(0, Math.min(headers.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)))
        event.preventDefault()
        headers[index]?.focus()
      }}>
        <Show when={state().status !== "ready"}>
          <p role="status">{state().message ?? ({
            loading: "Loading VCS provider…", disconnected: "Server disconnected or session location unavailable.",
            unavailable: "No VCS provider is available.", unsupported: "The server does not support working-tree review.",
            error: "Could not load VCS changes.", ready: "",
          }[state().status])}</p>
        </Show>
        <Show when={state().status === "ready" && state().files.length === 0}>
          <p role="status">No uncommitted changes reported by the provider.</p>
        </Show>
        <For each={state().warnings}>{(warning) => <p role="status">{warning}</p>}</For>
        <Show when={grouped()} fallback={<For each={paths()}>{(path) => renderFile(path)}</For>}>
          <For each={[...groups().keys()]}>{(repository) =>
            <section class="fr-repository">
              <div class="fr-repository-header">
              <button type="button" class="fr-repository-toggle" aria-expanded={!repositoryCollapsed(repository)}
                title={repository || (membership.loading ? "Repository discovery is still in progress." : "Repository could not be determined; these files remain available.")} onClick={() => toggleRepository(repository)}>
                <ctx.ui.Icon name={repositoryCollapsed(repository) ? "chevron-right" : "chevron-down"} />
                <strong>{repository ? repository.slice(repository.lastIndexOf("/") + 1) : "Unresolved repository"}</strong>
                <span class="fr-repository-meta"><Show when={branches()[repository]}>{(branch) =>
                  <span class="fr-repository-branch">{branch()}, </span>
                }</Show><span>{groups().get(repository)?.length ?? 0} files</span></span>
              </button>
              <Show when={repository && groups().get(repository)?.[0]}>{(path) =>
                <>
                <Show when={prefs.value.stagingEnabled}>
                <input type="checkbox" class="fr-stage" aria-label={`${stagedRepository(repository)?.staged ? "Unstage" : "Stage"} repository ${repository}`}
                  checked={stagedRepository(repository)?.staged ?? false} disabled={stagingBusy() || !stagedRepository(repository)}
                  title={stagedRepository(repository) ? "Stage or unstage the entire repository, including filtered-out files." : stagingError(repository)}
                  onChange={(event) => {
                    event.currentTarget.checked = stagedRepository(repository)?.staged ?? false
                    run(() => toggleStage(byPath().get(path())!, repository))
                  }} />
                </Show>
                <ctx.ui.Menu label={`Actions for repository ${repository}`} items={menuItems([
                  { label: "Copy path", onSelect: () => run(() => ctx.system.copy(repository)) },
                ], customItems("repository", byPath().get(path())!, repository))} />
                </>
              }</Show>
              </div>
              <Show when={!repositoryCollapsed(repository)}><For each={groups().get(repository) ?? []}>{(path) => renderFile(path, repository)}</For></Show>
            </section>
          }</For>
        </Show>
        <Show when={prefs.value.groupByRepository && membership.error}>
          <p role="status">Could not resolve repositories. The available files remain visible; use Refresh to retry.</p>
        </Show>
        <Show when={state().files.length > 0 && files().length === 0}><p>No files match this filter.</p></Show>
      </div>
      <div class="fr-action-fields" onKeyDown={(event) => { if (event.key === "Enter") event.stopPropagation() }}>
        <button type="button" class="fr-action-toggle" aria-label="Commit fields" aria-expanded={!view().actionsCollapsed}
          onClick={() => setView({ ...view(), actionsCollapsed: !view().actionsCollapsed })}>
          <ctx.ui.Icon name={view().actionsCollapsed ? "chevron-right" : "chevron-down"} />Commit fields
        </button>
        <Show when={!view().actionsCollapsed}>
        <div class="fr-action-content">
        <div class="fr-message-row">
          <div class="fr-message-input"><span>Message</span><ctx.ui.TextInput label="Commit message" value={actionDraft().message}
            onInput={(text) => changeActionText("message", text)} /></div>
          <div class="fr-commit-controls" role="group" aria-label="Commit actions">
            <ctx.ui.Button variant="ghost" disabled={actionBusy() || state().status !== "ready" || !allFiles().length || membership.loading}
              onClick={() => run(generate)}>Generate</ctx.ui.Button>
            <ctx.ui.Menu label="Actions for visible repositories" icon="chevron-down" placement="top-end"
              disabled={!bottomActions().length} items={bottomActions()} />
          </div>
        </div>
        <label>Description<textarea aria-label="Commit description" rows={3} value={actionDraft().description}
          onInput={(event) => changeActionText("description", event.currentTarget.value)} /></label>
        </div>
        </Show>
      </div>
    </section>
  )
}

/** Collapsed files never mount or parse a patch. Native buttons keep all actions keyboard accessible. */
function ChangedFile(props: {
  file: FileDiffInfo; ctx: Context; expanded: boolean; toggle: () => void
  displayPath: string
  pathRepository?: string; branch?: string
  absolute?: string; customActions: readonly UiMenuEntry[]
  staged?: boolean; stagingEnabled: boolean; stagingBusy: boolean; stagingError: string; toggleStage: () => void
  root?: string; client: OpenCodeClient; contextActive: boolean
  diagnostics: Diagnostics
  trackContext: () => () => void
  onContextDigits: (key: string, digits: number) => void
  notices: readonly ReviewNotice[]; removeNotice: (notice: ReviewNotice) => boolean
  inline: InlineEditorActions
  selectionKey: string; canComment: boolean
  run: (action: () => Promise<unknown>) => void
}) {
  const file = createMemo(() => props.file)
  const name = () => props.displayPath.slice(props.displayPath.lastIndexOf("/") + 1)
  const directory = createMemo(() => repositoryPathParts(props.root, props.pathRepository, props.displayPath))
  const fileNotice = () => props.notices.find((notice) => !notice.selection)
  const editor = () => {
    const draft = props.inline.target(file())
    return draft && !draft.selection ? draft : undefined
  }
  const ctx = props.ctx
  return (
    <article class="fr-file">
      <div class="fr-file-header">
        <button class="fr-file-toggle" aria-expanded={props.expanded} title={file().file} onClick={props.toggle}>
          <img class="fr-file-icon" src={fileIcon(file().file, iconCatalog, ctx.appearance.mode() === "light")} alt="" aria-hidden="true" />
          <span class="fr-path"><strong classList={{ "fr-add": file().status === "added", "fr-del": file().status === "deleted" }}>{name()}</strong>
            <small>{directory()[0]}<b>{directory()[1]}</b>{directory()[2]}<Show when={props.branch}> [{props.branch}]</Show></small>
          </span>
          <small>{file().status}</small>
          <span class="fr-add">+{file().additions}</span><span class="fr-del">−{file().deletions}</span>
        </button>
        <Show when={props.stagingEnabled}>
        <input type="checkbox" class="fr-stage" aria-label={`${props.staged ? "Unstage" : "Stage"} file ${file().file}`}
          checked={props.staged ?? false} disabled={props.stagingBusy || props.staged === undefined}
          title={props.staged === undefined ? props.stagingError : props.staged ? "Unstage file" : "Stage all changes in file"}
          onChange={(event) => {
            event.currentTarget.checked = props.staged ?? false
            props.toggleStage()
          }} />
        </Show>
        <ctx.ui.Menu label={`Actions for ${file().file}`} items={menuItems([
          { label: "Copy path", onSelect: () => props.run(() => ctx.system.copy(props.absolute ?? file().file)) },
          { label: "Copy diff", onSelect: () => props.run(() => ctx.system.copy(file().patch)) },
          { label: fileNotice() ? "Remove comment" : "Comment on file", disabled: !props.canComment,
            onSelect: () => {
              const notice = fileNotice()
              if (notice) props.removeNotice(notice)
              else props.inline.open(file(), file())
            } },
        ], props.customActions)} />
      </div>
      <Show when={editor()} keyed>{(draft) => <CommentEditor ctx={ctx} draft={draft} actions={props.inline} />}</Show>
      <Show when={props.expanded}><InlineDiff file={file()} ctx={ctx} selectionKey={props.selectionKey}
        root={props.root} client={props.client} contextActive={props.contextActive}
        diagnostics={props.diagnostics}
        trackContext={props.trackContext} onContextDigits={props.onContextDigits}
        notices={props.notices} removeNotice={props.removeNotice}
        canComment={props.canComment} inline={props.inline} /></Show>
    </article>
  )
}

/** Native tooltips explain both gestures without adding visible context captions. */
function ContextControls(props: {
  ctx: Context; side: "above" | "below"; disabled: boolean; capped: boolean
  more: (button: HTMLButtonElement) => void; all: (button: HTMLButtonElement) => void
}) {
  const ctx = props.ctx
  const label = () => props.capped ? "Context limit reached" : `Show up to 10 lines ${props.side}`
  const remainder = () => `⌘-click to show all remaining lines ${props.side}`
  const hint = () => `${label()}. ${remainder()}`
  return <div class="fr-context-row">
    <ctx.ui.Tooltip value={hint()}>
    <button type="button" class="fr-context-link" aria-label={label()}
      aria-description={remainder()} aria-keyshortcuts="Meta+Enter"
      disabled={props.disabled} onClick={(event) => {
        if (event.metaKey) props.all(event.currentTarget)
        else if (!props.capped) props.more(event.currentTarget)
        else ctx.toast.show({ title: "Context limit reached", description: remainder() })
      }} onKeyDown={(event) => {
        if (event.key !== "Enter" || !event.metaKey || event.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        props.all(event.currentTarget)
      }}>
      <span classList={{ "fr-context-up": props.side === "above" }} aria-hidden="true"><ctx.ui.Icon name="chevron-down" /></span>
    </button>
    </ctx.ui.Tooltip>
  </div>
}

/** Default rendering stays bounded; Cmd reveals the remainder only on the requested side. */
function InlineDiff(props: {
  file: FileDiffInfo; ctx: Context; selectionKey: string; canComment: boolean
  root?: string; client: OpenCodeClient; contextActive: boolean
  diagnostics: Diagnostics
  trackContext: () => () => void
  onContextDigits: (key: string, digits: number) => void
  notices: readonly ReviewNotice[]; removeNotice: (notice: ReviewNotice) => boolean
  inline: InlineEditorActions
}) {
  const [limit, setLimit] = createSignal(200)
  const [savedWindow, setWindow] = createSignal({
    key: "", above: DEFAULT_CONTEXT, below: DEFAULT_CONTEXT, allAbove: false, allBelow: false,
  })
  const windowKey = () => JSON.stringify([props.selectionKey, props.file.file])
  const contextWindow = createMemo(() => savedWindow().key === windowKey() ? savedWindow() :
    { key: windowKey(), above: DEFAULT_CONTEXT, below: DEFAULT_CONTEXT, allAbove: false, allBelow: false })
  const radius = createMemo(() => contextWindow().allAbove || contextWindow().allBelow ?
    FULL_CONTEXT : Math.max(contextWindow().above, contextWindow().below))
  const [attempt, setAttempt] = createSignal(0)
  const target = createMemo(() => props.contextActive && props.root && radius() > DEFAULT_CONTEXT ? {
    key: windowKey(), base: props.file, root: props.root, client: props.client,
    radius: radius() === FULL_CONTEXT ? FULL_CONTEXT : radius() + CONTEXT_LOOKAHEAD, attempt: attempt(),
  } : undefined)
  const detail = createLatest(target, async (current, signal) => {
    const release = props.trackContext()
    try {
      return {
        target: current,
        file: await props.diagnostics.run("context", (trace) => loadFileContext(current.client, current.root, current.base, current.radius,
          AbortSignal.any([signal, props.ctx.signal, AbortSignal.timeout(20_000)]), trace),
        { file: current.base.file, context: current.radius }, signal),
      }
    } catch (error) {
      if (!signal.aborted && !props.ctx.signal.aborted) props.ctx.toast.show({
        title: "Could not load context", variant: "error", description: error instanceof Error ? error.message : String(error),
      })
      throw error
    } finally { release() }
  })
  const file = createMemo(() => {
    const latest = detail.latest
    return latest && matchesContext(latest.target, {
      key: windowKey(), base: props.file, client: props.client, root: props.root,
    }) ? latest.file : props.file
  })
  const complete = createMemo(() => file() !== props.file && detail.latest?.target.radius === FULL_CONTEXT)
  createKeyed(() => complete() && file(), (current) => props.onContextDigits(props.selectionKey, numberColumnDigits([current], 0)))
  const above = () => complete() && contextWindow().allAbove ? FULL_CONTEXT : contextWindow().above
  const below = () => complete() && contextWindow().allBelow ? FULL_CONTEXT : contextWindow().below
  const parsed = createMemo(() => props.diagnostics.measure("preview.parse", () => parsePatch(file().patch,
    complete() && (contextWindow().allAbove || contextWindow().allBelow) ? Infinity : limit()),
  () => ({ file: file().file, patchChars: file().patch.length })))
  const highlighted = createMemo(() => props.diagnostics.measure("preview.highlight", () => highlightPatch(file().file, parsed().lines),
    () => ({ file: file().file, lines: parsed().lines.length })))
  const lines = createMemo(() => props.diagnostics.measure("preview.visible-context", () => visibleContext(parsed().lines, above(), below()),
    () => ({ file: file().file, lines: parsed().lines.length })))
  const segments = createMemo(() => props.diagnostics.measure("preview.segments", () => contextSegments(parsed().lines, above(), below(),
    file() === props.file ? DEFAULT_CONTEXT + CONTEXT_LOOKAHEAD : detail.latest!.target.radius, parsed().truncated),
  () => ({ file: file().file, lines: parsed().lines.length })))
  let scrollAnchor: ReturnType<typeof anchorContextScroll>
  onCleanup(() => scrollAnchor?.dispose())
  createKeyed(() => ({ segments: segments(), loading: detail.loading, active: props.contextActive }), (current) => {
    if (!scrollAnchor || !current.active) return
    const anchor = scrollAnchor
    const frame = window.requestAnimationFrame(() => {
      if (scrollAnchor !== anchor) return
      anchor.restore()
      if (!current.loading) {
        anchor.dispose()
        scrollAnchor = undefined
      }
    })
    onCleanup(() => window.cancelAnimationFrame(frame))
  })
  const addContext = (side: "above" | "below", button: HTMLElement, lastSegment = false, all = false) => {
    if (detail.loading) return
    scrollAnchor?.dispose()
    scrollAnchor = anchorContextScroll(button, side)
    const current = contextWindow()
    const failed = !!detail.error
    const next = failed ? { ...current, allAbove: false, allBelow: false } : current
    if (all) {
      setWindow({ ...next, [side === "above" ? "allAbove" : "allBelow"]: true })
      if (failed && (current.allAbove || current.allBelow)) setAttempt((value) => value + 1)
      return
    }
    if (failed && !current.allAbove && !current.allBelow) {
      setAttempt((value) => value + 1)
      return
    }
    if (side === "below" && lastSegment && parsed().truncated) {
      setLimit((value) => Math.min(value + 10, 2_000))
      if (failed) setWindow(next)
      return
    }
    setWindow({ ...next, [side]: Math.min(MAX_CONTEXT, current[side] + 10) })
  }
  const noticeAnchors = createMemo(() => buildNoticeAnchors(props.notices, lines()))
  const noticeAt = (line: DiffLine) => noticeAnchors().get(line)
  const editor = () => props.inline.target(props.file)
  const editorAt = createMemo(() => {
    const draft = editor()
    return draft?.selection ? lines().find((line) => line.old === draft.anchor?.old && line.next === draft.anchor?.next) : undefined
  })
  const selectRow = (line: DiffLine, event: MouseEvent) => {
    if (!props.canComment || noticeForLine(props.notices, line)) return
    const draft = editor()
    const previous = draft?.selection
    const side = line.kind === "removed" ? "deletions" : "additions"
    const point = linePoint(line, event.shiftKey || event.metaKey ? previous?.side ?? side : side)
    if (!point) return
    const next = clickLines(previous, point.side, point.line, event.shiftKey, event.metaKey)
    if (!next) {
      if (draft && !draft.text.trim()) props.inline.cancel(draft.id)
      return
    }
    props.inline.open(file(), props.file, next, lines(), event.metaKey || event.shiftKey)
  }
  const ctx = props.ctx
  return (
    <Show when={file().patch} fallback={<p class="fr-placeholder">No text patch supplied (binary, omitted, or output limit). Refresh or inspect in your Git client.</p>}>
      <Show when={parsed().lines.length === 0}><p class="fr-placeholder">No text line changes.</p></Show>
      <div class="fr-diff" tabindex="0" role="region" aria-label={`Diff for ${props.file.file}`} onKeyDown={(event) => {
        const draft = editor()
        if (event.key !== "Escape" || event.isComposing || !draft?.selection || draft.text.trim()) return
        event.preventDefault()
        event.stopPropagation()
        props.inline.cancel(draft.id)
      }}>
        <div class="fr-rows" role="table" aria-label="Unified diff"><For each={segments()}>{(segment, index) => <>
          <Show when={segment.moreAbove}>
            <ContextControls ctx={ctx} side="above"
              disabled={!props.contextActive || detail.loading} capped={contextWindow().above >= MAX_CONTEXT}
              more={(button) => addContext("above", button)}
              all={(button) => addContext("above", button, false, true)} />
          </Show>
          <For each={segment.lines}>{(line) => <>
            <div class={`fr-row fr-line-${line.kind}`} role="row" data-fr-line={`${line.kind}:${line.old ?? ""}:${line.next ?? ""}`}
            classList={{ "fr-selected": !!noticeForLine(props.notices, line) ||
              isLineSelected(editor()?.selection, editor()?.selection?.side === "deletions" ? line.old : line.next) }}>
            <span class="fr-line-number" role="cell"><Show when={line.old !== undefined || line.next !== undefined}>
              <button type="button" class="fr-line-select"
                aria-label={`Comment on ${line.kind === "removed" ? "original" : "modified"} line ${line.kind === "removed" ? line.old : line.next}`}
                disabled={!props.canComment || !!noticeForLine(props.notices, line)}
                aria-pressed={!!noticeForLine(props.notices, line) ||
                  isLineSelected(editor()?.selection, editor()?.selection?.side === "deletions" ? line.old : line.next)}
                title={noticeForLine(props.notices, line) ? "Commented block. Use its bubble to remove the comment." : "Click to comment or move an empty comment; ⌘-click to toggle a line; Shift-click for a range"}
                onClick={(event) => selectRow(line, event)}>{line.kind === "removed" ? line.old : line.next}</button>
              <Show when={props.canComment && noticeAt(line)}>
                <span class="fr-comment-anchor">
                  <span class="fr-comment-float">
                    <ctx.ui.Tooltip value="Remove comment">
                      <ctx.ui.IconButton class="fr-line-comment" size="small" icon={ctx.icons.commentFilled}
                        label="Remove comment"
                        disabled={!props.canComment} onClick={() => {
                          const notice = noticeAt(line)
                          if (notice) props.removeNotice(notice)
                        }} />
                    </ctx.ui.Tooltip>
                  </span>
                </span>
              </Show>
            </Show></span>
            <code class="fr-code" role="cell"><For each={highlighted().get(line)} fallback={sourceText(line).slice(0, 20_000)}>{(part) =>
              <span classList={{ "fr-fragment": !!part.changed }} style={{ color: part.role ? `var(--syntax-${part.role}, inherit)` : undefined }}>{part.text}</span>
            }</For>{sourceText(line).length > 20_000 ? " … [line preview truncated]" : ""}</code>
          </div>
          <Show when={editorAt() === line && editor()} keyed>{(draft) =>
            <CommentEditor ctx={ctx} draft={draft} actions={props.inline} row />
          }
          </Show>
          </>
          }</For>
          <Show when={segment.moreBelow}>
            <ContextControls ctx={ctx} side="below"
              disabled={!props.contextActive || detail.loading}
              capped={index() === segments().length - 1 && parsed().truncated ? limit() >= 2_000 : contextWindow().below >= MAX_CONTEXT}
              more={(button) => addContext("below", button, index() === segments().length - 1)}
              all={(button) => addContext("below", button, index() === segments().length - 1, true)} />
          </Show>
        </>}</For></div>
      </div>
      <Show when={parsed().truncated}>
        <p class="fr-placeholder">Preview limited to {limit()} lines.{" "}
           Use the arrows to reveal more rows, or Copy diff for the complete supplied patch.
        </p>
      </Show>
    </Show>
  )
}

export default Plugin.define({
  ...definition,
  main(ctx) {
    if (ctx.options?.diagnostics === true) ctx.log.write("info", "Flat Review diagnostic", {
      operation: "diagnostics.main.ready", appVersion: ctx.app.version, timestamp: Date.now(),
    })
    ctx.provide(DiagnosticLog, {
      write: (entries) => {
        if (ctx.options?.diagnostics !== true) return
        for (const entry of entries.slice(0, 101)) ctx.log.write("info", "Flat Review diagnostic", {
          event: entry.event, ...entry.fields,
        })
      },
    })
    const prefs = ctx.storage.store("preferences", { schema: Preferences, initial: preferences })
    ctx.provide(LocalActions, {
      run: (input, caller) => launchLocalAction(input, prefs.value.actionsJSON, caller.signal),
    })
  },
  setup(ctx) {
    const writer = ctx.options.diagnostics === true ? diagnosticWriter((entries) => ctx.main(DiagnosticLog).write(entries)) : undefined
    onCleanup(() => writer?.dispose())
    writer?.write({ event: "event", fields: { operation: "diagnostics.window.ready", appVersion: ctx.app.version, timestamp: Date.now() } })
    const [noticeState, updateNotices] = ctx.storage.memory<NoticeState>("draft-notices", { initial: { sessions: {} } })
    const [inlineState, updateInline] = ctx.storage.memory<InlineCommentState>("inline-comments", { initial: { sessions: {} } })
    const [viewState, updateViews] = ctx.storage.memory<ReviewViewMemory>("review-views", { initial: { sessions: {} } })
    const [actionDrafts, updateActionDrafts] = ctx.storage.memory<ActionDraftMemory>("action-inputs", { initial: { sessions: {} } })
    createKeyed(() => {
      // SessionRef.key is the public composite "<serverID>\n<sessionID>"; keep listening even after its panel/tab closes.
      const servers = new Map<string, ServerRef["data"]>()
      for (const [key, draft] of Object.entries(noticeState.sessions)) {
        if (!draft.items.length) continue
        const separator = key.lastIndexOf("\n")
        if (separator < 0) continue
        const id = key.slice(0, separator)
        const server = ctx.servers.get(id)
        if (server) servers.set(id, server.data)
      }
      return [...servers].map(([id, data]) => ({ id, data }))
    }, (servers) => {
      for (const { id, data } of servers) {
        const stop = data.listen(({ details }) => {
          if (details.type !== "session.inbox.enqueued") return
          updateNotices((state) => applySent(state, id, details))
        })
        onCleanup(stop)
      }
    }, { equals: (a, b) => a.length === b.length && a.every((value, index) =>
      value.id === b[index].id && value.data === b[index].data,
    ) })
    ctx.add(Style, css)
    const tab: PanelTab = { id: "main", title: "Flat Review", closable: "compact", fallback: true }
    const open = () => {
      const session = ctx.sessions.current()
      if (session) ctx.layout.open(`${ctx.id}:main`, session)
    }
    ctx.add(Panel, {
      id: "main", region: "side", wide: true, width: 900,
      list: ({ open: tabs }) => tabs.includes("main") ? [tab] : [],
      render: (props) => <FlatReview {...props} ctx={ctx} noticeState={noticeState} updateNotices={updateNotices}
        diagnosticWrite={writer?.write}
        inlineState={inlineState} updateInline={updateInline} viewState={viewState} updateViews={updateViews}
        actionDrafts={actionDrafts} updateActionDrafts={updateActionDrafts} />,
    })
    ctx.add(Command, (): Command => ({
      id: "open", title: "Open Flat Review", group: "View", bind: "mod+shift+r",
      enabled: !!ctx.sessions.current(), run: open,
    }))
    ctx.add(MenuItem, (): MenuItem => ({
      id: "open", menu: "session.panel", title: "Flat Review", icon: "review", keybind: `${ctx.id}.open`,
      opened: !!ctx.sessions.current() && ctx.layout.state(`${ctx.id}:main`, ctx.sessions.current()!) !== "closed",
      run: open,
    }))
    ctx.add(SettingsPage, {
      id: "preferences", title: "Flat Review", icon: "review",
      render: () => <ctx.ui.SettingsLayout title="Flat Review">
        <ctx.ui.SettingsSection title="Working-tree review">
          <ctx.ui.SettingsRow title="Periodic refresh" description="Poll for changes at the configured interval while the panel is visible. Off by default.">
            <ctx.ui.Switch label="Periodic refresh" checked={ctx.stores.preferences.value.pollingEnabled}
              onChange={(value) => ctx.stores.preferences.update((draft) => { draft.pollingEnabled = value })} />
          </ctx.ui.SettingsRow>
          <ctx.ui.SettingsRow title="Refresh interval (seconds)" description={
            pollingIntervalMs(ctx.stores.preferences.value.pollingIntervalSeconds) === undefined ?
              "Enter whole seconds from 1 to 2147483. Invalid values pause periodic refresh." :
              "Used only by periodic refresh; does not affect event or focus refresh."
          }>
            <ctx.ui.TextInput label="Refresh interval (seconds)" value={ctx.stores.preferences.value.pollingIntervalSeconds}
              invalid={pollingIntervalMs(ctx.stores.preferences.value.pollingIntervalSeconds) === undefined}
              onInput={(value) => ctx.stores.preferences.update((draft) => { draft.pollingIntervalSeconds = value })} />
          </ctx.ui.SettingsRow>
          <ctx.ui.SettingsRow title="Refresh on events and focus" description="Refresh on file and other relevant server events, and when the window regains focus. On by default.">
            <ctx.ui.Switch label="Refresh on events and focus" checked={ctx.stores.preferences.value.refreshOnEvents}
              onChange={(value) => ctx.stores.preferences.update((draft) => { draft.refreshOnEvents = value })} />
          </ctx.ui.SettingsRow>
          <ctx.ui.SettingsRow title="Expand new files by default">
            <ctx.ui.Switch label="Expand new files by default" checked={ctx.stores.preferences.value.defaultExpanded}
              onChange={(value) => ctx.stores.preferences.update((draft) => { draft.defaultExpanded = value })} />
          </ctx.ui.SettingsRow>
          <ctx.ui.SettingsRow title="Stage controls" description="Show file/repository Stage and Unstage checkboxes. Uses session.shell on the session server; status reads stay in temporary sessions.">
            <ctx.ui.Switch label="Stage controls" checked={ctx.stores.preferences.value.stagingEnabled}
              onChange={(value) => ctx.stores.preferences.update((draft) => { draft.stagingEnabled = value })} />
          </ctx.ui.SettingsRow>
        </ctx.ui.SettingsSection>
        <ctx.ui.SettingsSection title="Commit generation">
          <div class="fr-action-settings">
            <label>Generate prompt<textarea aria-label="Commit generation prompt" rows={5}
              value={ctx.stores.preferences.value.generatePrompt} onInput={(event) => {
                const text = event.currentTarget.value
                ctx.stores.preferences.update((draft) => { draft.generatePrompt = text })
              }} /></label>
            <p>Generate receives the source session title, its first three user messages and staged changes.
              It uses OpenCode's configured title-agent model, or the server default if no title model is set.</p>
          </div>
        </ctx.ui.SettingsSection>
        <ctx.ui.SettingsSection title="Custom actions">
          <div class="fr-action-settings">
            <p>Edit one JSON array. Each command item is one argument; do not add shell quotes around variables.
              JSON literal quotes use <code>{String.raw`\"`}</code>. A label of "-" without a command adds a separator.
              Commands with {"{path}"} are file actions; all others are repository actions.
              Variables: {"{repository}"}, {"{folder}"}, {"{path}"}, {"{message}"}, {"{description}"} and {"{prompt}"}.
              Message is required only when referenced. Folder is the repository for a repository menu.
              Using {"{prompt}"} opens one input dialog titled with the action label; Cancel runs nothing.
              The title includes the repository name or the repository count for a batch.
              A batch uses the same input for every repository.
              Set "local": true to use Desktop main instead of session.shell; paths must exist locally.
              Set "confirm": true for destructive commands.</p>
            <details>
            <summary>Examples</summary>
            <pre>{JSON.stringify([
              { label: "Open in IDEA", command: ["idea", "{repository}", "{path}"] },
              { label: "Delete file", command: ["rm", "--", "{path}"], confirm: true },
              { label: "Commit staged", command: ["git", "commit", "-m", "{message}", "-m", "{description}"] },
              { label: "Create branch", command: ["git", "switch", "-c", "{prompt}"] },
            ], null, 2)}</pre>
            </details>
            <textarea aria-label="Custom actions JSON" rows={16} value={ctx.stores.preferences.value.actionsJSON}
              aria-invalid={!!parseActionsJSON(ctx.stores.preferences.value.actionsJSON).error}
              onInput={(event) => {
                const text = event.currentTarget.value
                ctx.stores.preferences.update((draft) => { draft.actionsJSON = text })
              }} />
            <Show when={parseActionsJSON(ctx.stores.preferences.value.actionsJSON).error}>{(error) =>
              <p role="alert">{error()}</p>
            }</Show>
          </div>
        </ctx.ui.SettingsSection>
      </ctx.ui.SettingsLayout>,
    })
  },
})
