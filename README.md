# OpenCode Flat Review

An OpenCode Desktop plugin for reviewing uncommitted changes across independent Git
repositories in one flat or grouped panel. Includes syntax and changed-fragment highlighting,
inline comments, staging, configurable actions and commit-message generation.

Works from a parent workspace **without its own Git repository** when
[`opencode-multi-repo-vcs`](https://github.com/ZicolasJac/opencode-multi-repo-vcs)
is configured with **`takeover: "always"`**. No root `.git` marker is needed.

## Screenshots

Grouped repositories, repository actions and commit-message fields:

![Flat Review showing grouped repositories, a highlighted diff, repository actions and commit fields](https://raw.githubusercontent.com/kiakimov/opencode-flat-review/main/assets/screenshots/review-panel.jpg)

<details>
<summary>Inline comments and commit actions</summary>

![Inline comment editor on a selected diff line, with the Generate button and commit-action menu](https://raw.githubusercontent.com/kiakimov/opencode-flat-review/main/assets/screenshots/inline-comments.jpg)

</details>

<details>
<summary>Plugin settings</summary>

![Flat Review settings for refresh, staging, commit generation and custom actions](https://raw.githubusercontent.com/kiakimov/opencode-flat-review/main/assets/screenshots/settings.jpg)

</details>

## Install

Tested with OpenCode Desktop/server **2.4.4** and `opencode-multi-repo-vcs` **1.0.2**.
The package includes the ready-to-load GUI bundle; installing it does not require a build.
Git must be available on the session server.

### Configure the plugins

Merge these entries into the existing `plugins` array in your global
`~/.config/opencode/opencode.json` or `~/.config/opencode/opencode.jsonc`.
Keep all unrelated settings and plugin entries.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-multi-repo-vcs@1.0.2",
      "options": {
        "takeover": "always",
        "depth": 2
      }
    },
    "opencode-flat-review@latest"
  ]
}
```

**The multi-repo provider is a separate runtime dependency.** Having it in this project's
`node_modules` does not enable it in OpenCode. `takeover: "always"` selects it even when the
workspace root has no repository. Adjust `depth` or the provider's `scanRoots` if your
repositories are deeper than the example.

Configure Flat Review on the Desktop app's own server so its GUI can load. For a session on
another server, configure the multi-repo provider on that server too; Git must be available
there. The example changes your configuration only when you apply it manually.

`@latest` follows the latest stable npm release, not every GitHub commit. OpenCode checks
auto-updating packages on startup and every 24 hours; use its plugin update command for an
immediate check.

Alternatively, replace the Flat Review entry with
`"github:kiakimov/opencode-flat-review#semver:*"` to follow versioned Git tags directly.
Both distributions include the GUI bundle. For a fixed release, use
`"opencode-flat-review@1.2.0"` or `"github:kiakimov/opencode-flat-review#v1.2.0"`.

### Open Flat Review

Open a session in the parent directory containing your repositories. Select **Flat Review**
from the panel launcher, or run **Open Flat Review** in the command palette
(**Cmd+Shift+R** on macOS).

## Use

- Toolbar: **grouping → wrap/unwrap → Refresh → Expand/Collapse**, followed by filtering and
  totals. Periodic refresh is **off by default**; enable it and set its interval in seconds
  in Flat Review settings (initial interval: five seconds). **Refresh on events and focus**
  is a separate setting, **on by default**. Manual Refresh and post-action updates work
  independently of both settings.
- Click a file header to expand it. Added/deleted rows and changed fragments have distinct
  themed backgrounds; deleted numbers refer to the original file.
- Context arrow: click for up to ten more lines; **Cmd+click** reveals the remainder **only in
  that direction**. The opposite side stays unchanged. Native tooltips explain both gestures;
  **Cmd+Enter** is the keyboard equivalent when the arrow has focus.
- Click a line number to comment. An ordinary click moves an empty form, Cmd toggles individual
  lines, and Shift selects a range. Typed drafts are protected; collapsing removes only empty
  drafts. **Comment** attaches a quote to the composer; it never sends or replaces your prompt.
  File comments are available in the file menu.
- Stage/Unstage checkboxes are enabled by default and can be disabled in settings.
  Repository checkboxes affect the whole checkout, including filtered-out files.
- Configure **Custom actions JSON** and the **Generate prompt** in Flat Review settings.
  Supported substitutions: `{repository}`, `{folder}`, `{path}`, `{message}`, `{description}`, `{prompt}`.
  Using `{prompt}` opens a text-input dialog titled with the action label, with **OK / Cancel**.
  The title adds the repository name for one checkout or the repository count for a batch.
  Cancel runs nothing; batches ask once and reuse the input for every repository.
  Actions run on the session server unless explicitly configured with `"local": true`.
  For example: `{"label":"Create branch","command":["git","switch","-c","{prompt}"]}`.
- **Generate** uses staged changes from all discovered repositories, the session title and
  first three user messages, and OpenCode's configured `title` agent model. Suggestions remain
  editable and never auto-commit. The split button beside the commit message runs Generate
  from its main part; the arrow opens configured repository actions upward. Their configured order runs
  bottom-to-top, with the first action closest to the arrow.

## Limits and troubleshooting

- GUI APIs are experimental. This plugin does not repair or replace OpenCode's native Review
  implementation; it supplies its own panel through public APIs.
- Ordinary previews/context and highlighting are bounded. Cmd expansion requests full provider
  context but reveals only the selected direction; large expansions can be expensive.
  Provider omissions/output limits cannot be reconstructed by the UI.
- Inline draft text and plugin view/comment state are window-memory-only. Closing or reloading
  the window loses unfinished inline text.
- Actions execute real commands. Configure only trusted commands; app-opening CLIs must exist
  in the selected execution environment. Remote paths are not mapped to local paths.
- Missing panel: check **Settings → Extensions → Plugins**, the built bundle and the global
  Desktop-server configuration.
- Missing rootless changes: check that `opencode-multi-repo-vcs` is loaded on the session
  server, has `"takeover": "always"`, and scans the repository directories. Do not initialize
  a dummy root repository.
- Checkout ownership and current branches are read in read-only Git batches on the session
  server, without activating a server location for every source directory or checkout.
  Helpers stay at the original session directory, including subdirectory sessions. Large
  ownership requests are chunked within one helper; failed chunks remain explicitly unresolved.
  Unchanged automatic refreshes sample branch metadata about every 30 seconds; focus, manual,
  post-action and branch-change refreshes update it immediately.
  Working-tree status/diffs and expanded context still come from the selected VCS provider.
- File events may not cover every nested repository. With periodic refresh off, use
  **Refresh**, return focus to the window, or enable periodic refresh to pick up such changes.

## Development

Requires **Node.js 24+**, npm and Git.

```sh
git clone https://github.com/kiakimov/opencode-flat-review.git
cd opencode-flat-review
npm ci --ignore-scripts
npm run typecheck -- --noUnusedLocals --noUnusedParameters
npm test
npm run build
npm run test:integration
```

For local development, configure your clone as a local plugin directory and use
`npm run dev` for rebuild-on-save. Do not commit machine-specific plugin configuration.

For temporary performance diagnostics, set `"options": { "diagnostics": true }` on the
Flat Review plugin entry. Desktop logs marked `Flat Review diagnostic` include parent-linked
operation IDs, request/refresh reasons, durations, cancellation and five-second slow-work
markers, busy-state contributors, and slow preview preparation/UI timer delays. Writes are
batched with a bounded queue; failures never block review. Logs include session IDs and paths,
but not source, diffs, prompts, shell arguments/output or error messages. Disable the option
after reproducing the issue; it is off by default. UI timer delays are not a server CPU profile.
When disabled, diagnostic statistics are not evaluated and diagnostics create no timers,
spans, clock reads or IPC traffic.

Integration checks build the GUI, check DOM-free main-process loading, and use an isolated
server with disposable Git fixtures. See
[AGENTS.md](https://github.com/kiakimov/opencode-flat-review/blob/main/AGENTS.md) for implementation
boundaries and [RELEASING.md](https://github.com/kiakimov/opencode-flat-review/blob/main/RELEASING.md)
for the versioned release process.

## License

[MIT](https://github.com/kiakimov/opencode-flat-review/blob/main/LICENSE).
Bundled components retain their own licenses; see
[third-party notices](https://github.com/kiakimov/opencode-flat-review/blob/main/THIRD_PARTY_NOTICES.md).
