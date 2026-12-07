# Flat Review working context

Read this file first, then
[RELEASING.md](https://github.com/kiakimov/opencode-flat-review/blob/main/RELEASING.md)
for packaging and publication. Keep private checkpoints and review logs out of the public
repository and npm package.

## Product and installation

- TypeScript/Solid GUI plugin for OpenCode Desktop; tested SDK/client/server
  version is 2.4.4. Backward compatibility and migrations are not required.
- Reviews uncommitted working-tree changes across repositories; no branch/staged/last-turn
  display modes. It does not patch native Review.
- GUI entry: `src/gui.tsx` -> `dist/gui-experimental.cjs`, exported by package.json.
- Rootless multi-repository workspaces require separately configuring
  `opencode-multi-repo-vcs` (tested 1.0.2) with `options.takeover: "always"` on the session
  server. Its provider ID is `multi-repo`; the package in devDependencies is not runtime
  activation. README contains the global plugins configuration and local build instructions.
- Desktop loads the GUI from its own server. Workspace reads/actions must still use the
  current session's server/client, including remote sessions.
- Rootless workspaces must work without marker `.git` directories. Never create a marker to
  alter workspace behavior, change `project.vcs`, patch OpenCode, or duplicate provider scanning.
  Keep an intentionally marker-free development workspace marker-free; use a separate real
  checkout when preparing a release from one.

## Architecture

| Files | Responsibility |
|---|---|
| `src/gui.tsx` | Plugin setup/main, panel, toolbar, settings, reactive request ownership, editor/action wiring. |
| `src/data-source.ts`, `src/refresh.ts` | Public location/VCS status+diff reads, stable file identity, coalescing, cancellation, stale/error states and visible-only refresh. |
| `src/repositories.ts`, `src/file-actions.ts` | Batch read-only Git checkout ownership and current branches through helper sessions on the session server; validate action targets. |
| `src/diff.ts` | Parse provider patches and retain old/new coordinates; source text and shared gutter sizing. Never calculate a replacement file diff. |
| `src/context.ts`, `src/scroll.ts` | Scoped provider context loading/validation; directional reveal; source-row scroll anchoring across async responses and tooltip wrappers. |
| `src/syntax.ts`, `src/intraline.ts`, `src/style.css` | Refractor lexical roles, bounded jsdiff word-line emphasis, themed rendering and visual wrapping. |
| `src/comments.ts`, `src/inline-comments.ts`, `src/notices.ts` | Selection/quoting, one frozen pending editor per session, saved markers and ownership/send/replay guards. |
| `src/expansion.ts` | Per-session/directory window-memory expansion, filtering and commit-block state. |
| `src/actions.ts`, `src/shell-actions.ts` | Validate JSON/argv actions, literal substitution, isolated session.shell execution and completion handling. |
| `src/staging.ts` | NUL-framed Git index status and literal Stage/Unstage commands; partial/untracked/renamed/deleted/unborn-HEAD handling. |
| `src/generate.ts` | All-repository staged reads and stateless commit-field generation with original-session context/title-model settings. |
| `src/local-action-ipc.ts`, `src/local-actions.ts` | Explicit local:true exception, checked against main's trusted configuration before spawning. |
| `src/file-icons.ts`, `build/file-icons.ts`, `src/icons/` | Embedded Material Icon Theme assets/associations and saved-comment bubble. |

File-icon SVGs stay raw in the bundle; `fileIcon` lazily caches data URLs only for displayed
artwork. Keep all filename/light-theme associations and exact SVG source. Do not pre-encode
the whole catalog or remove grammars/icons merely because a current workspace does not use them.

The renderer reads `props.session` reactively; async results must match the owning
session/server/directory/client/base snapshot. Metadata lookups are bounded and cold-provider
activation is awaited. Do not infer repository ownership from path guesses.
Ownership batches query Git for distinct file parents; branch batches read symbolic HEAD.
Helpers use the original session directory, not the checkout root. Bound ownership shell
requests to 200 parents and 32,000 quoted-command characters per chunk in one helper; failed
chunks become unresolved and a current ownership deadline must not leave old memberships actionable.
Neither boots per-directory/checkout locations or scans for repositories independently of the
VCS provider. Manual refresh retries
ownership only after its working-tree read completes; branch/index reads wait for that ownership
snapshot and must not run twice for the same refresh. Preserve forced index reads for manual
and post-mutation refreshes, including a manual request coalesced with an existing read.
Unchanged automatic refreshes sample branches about every 30 seconds; focus and branch events
still force branch reads, and manual/post-mutation refreshes remain immediate.

## Current UI contracts

- Toolbar order: grouping, wrap/unwrap, Refresh, Expand/Collapse, filter, totals.
  Grouping and wrapping are persisted preferences; wrap is off by default.
- Refresh settings are independent: `pollingEnabled` defaults false, with editable
  `pollingIntervalSeconds` text defaulting to "5"; `refreshOnEvents` defaults true and gates
  server events plus window focus. Invalid/nonpositive/fractional/overflowing intervals
  disable only the periodic timer and show invalid input. Keep visible-only lifecycle,
  debounce, cancellation and timer/listener cleanup. Manual, initial and post-action reads
  are not gated by either setting. No compatibility handling for the removed autoRefresh key.
- One number gutter: original for deletions, modified for additions/context. No sign column
  or floating plus. Full-row fills and stronger intraline backgrounds preserve syntax colors.
- Number clicks open/move empty comments; Cmd toggles rows and Shift selects an anchored range.
  Modifier clicks retain the initial editor position. Never replace a nonempty snapshot.
  File comments share the same editor. Owning file/repository/bulk collapse removes only empty
  drafts; nonempty/hidden/stale drafts remain protected, with fallback editor when necessary.
- Context is an icon-only arrow aligned to the number gutter's right edge. Use native
  `ctx.ui.Tooltip`, not title-only hints. Plain click adds up to 10 rows; Cmd-click/Cmd+Enter
  reveals the remainder in THAT direction only. Keep the opposite side's count/flag unchanged.
  Cmd remains available at the ordinary cap; keyboard handling must not leak a send-like chord.
- The provider supplies symmetric context. `allAbove`/`allBelow` govern directional display;
  already loaded full context serves opposite expansion without refetching. FULL_CONTEXT is
  2_147_483_647, matching the native provider's public full-context request.
- Validate detectable omitted/inconsistent full replies and preserve the preview on failure.
  EOF ultimately trusts the provider's context contract. Ordinary context is capped at 200
  lines/side; preview starts at 200 and grows to 2,000. Explicit remainder reveal bypasses those
  UI caps only after a validated response; large expansions can be expensive.
- Scroll anchoring uses `closest(".fr-context-row")` and an adjacent source-row key, not
  button.parentElement (native Tooltip wraps it). Typing/focus preserves the anchor; manual
  document navigation cancels it. Shared gutters widen for newly available line numbers.
- Wrapping changes layout only, never logical source, numbers or quotes. Intraline emphasis
  uses pinned diff 8.0.4 `diffWordsWithSpace`, first-to-last changed-token interval per side.
  Position pairing is deliberate; bounds are 1,000 chars/line, 200 token edits, 5ms/pair and
  25ms/preview. Skipped comparisons retain source and row fill. Lexical bounds remain
  100k/hunk-side and 20k/line.
- File/repository expansion, filter, commit-block state, pending drafts and marker ownership
  are window-memory-only. No cookies, disk persistence or TTL. Closing/reloading the window
  loses unfinished inline text. Native composer text is never replaced or automatically sent.

## Actions, staging and generation

- Default route is the current session server's public `session.shell`, even for app openers.
  Only explicit JSON `local: true` may use main-process spawn and main's trusted configuration.
  Preserve literal argv quoting, target scope and configuration/job/revision guards.
- Shell actions, including checkbox Stage/Unstage, use independent helper sessions, never the
  active conversation. Remove successful action helpers; retain failed/unknown-result helpers
  with their IDs for inspection. Read-only metadata/Generate helpers always attempt cleanup.
- Stage controls are enabled by default. When disabled, do not sample the Git index. Keep
  known checkbox state enabled/identity-stable during background refresh. Unchanged index
  samples occur about every 30 seconds; manual refresh, actions and changed snapshots resample.
- Stage whole checkouts independently of the filename filter. Exclude opaque untracked
  directories so embedded repositories cannot accidentally become parent gitlinks.
  Unstage changes the index only: preserve working files, refs and peer indexes.
- `{path}` determines file scope; other commands are repository scope. Built-ins precede
  custom actions. Visible-repository batches snapshot targets/drafts and run sequentially;
  stop remaining work on failure or changed origin/filter/config/ownership.
- Generate reads staged changes from ALL discovered repositories, ignoring the filter.
  Temporary shell output must never enter the active conversation.
- Commit fields have a themed split button: Generate is the main action with existing
  availability guards; the arrow is a separate native trigger in the same visual shell.
  The adjacent chevron-down menu uses native `ctx.ui.Menu` with `placement="top-end"` and only
  configurable repository actions. Reverse the filtered entries (including separators) for
  bottom-to-top display; preserve settings order and ordinary file/repository menu ordering.
  Disable the arrow when no applicable actions exist.
- Generation reads the ORIGINAL session title and oldest three user messages, prioritizing
  title task identity. Read the current server/location's configured `title` agent model and
  variant on every click, not the composer/helper model. Without an explicit title model,
  use the server generation default; do not clone private native selection heuristics.
- Generation is stateless, bounded to 100k combined raw session/diff characters, fail-closed
  on partial data/read errors, and must not overwrite fields edited after the request began.
- Commit, stage/unstage and Delete file are user-triggered real mutations. Never execute them
  against real repositories while developing/testing; use disposable fixtures.

## Build and verification

Use Node 24+ and the npm scripts in package.json:

```sh
npm ci --ignore-scripts
npm run typecheck -- --noUnusedLocals --noUnusedParameters
npm test
npm run test:integration
```

- `npm run build` makes the GUI; `npm run dev` watches/rebuilds it.
- `test:integration` first builds/checks the DOM-free main entry, then uses an isolated
  official server/in-memory database and disposable Git fixtures. `test:bundle` runs only
  build/main-entry validation. Do not touch user repositories/config to validate mutations.
- The SAME bundle executes in renderer and Electron main. Preserve the DOM-free entity
  decoder alias in vite.config.ts and the main-entry test. No top-level DOM or private UI imports.
- Detailed GUI/scroll experiments are not permanent npm-test coverage. Do not publish private
  fixture paths, session exports or review logs.
- Follow the global reviewer-only policy for implementation changes; never substitute a model
  or claim a failed review completed. Do not automatically retry already reviewed/blocked work.
- Commit the built GUI bundle for direct Git installation; package only the explicitly allowed
  distribution files. Keep package.json, package-lock.json and the release tag version aligned.
