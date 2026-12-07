import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, mkdir, writeFile, rm, access, realpath, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, dirname } from "node:path"
import { createInterface } from "node:readline"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { OpenCode } from "@opencode/client"
import { ReviewDataSource } from "../src/data-source.ts"
import { absoluteFile } from "../src/diff.ts"
import { repositoryForFile } from "../src/file-actions.ts"
import { FULL_CONTEXT, contextSegments, loadFileContext, visibleContext } from "../src/context.ts"
import { parsePatch } from "../src/diff.ts"
import { loadRepositoryBranches, repositoryGroups, resolveRepositories } from "../src/repositories.ts"
import { actionVariables, buildActionCommand } from "../src/actions.ts"
import { runSessionCommand, withTemporarySession } from "../src/shell-actions.ts"
import { generateCommitFields } from "../src/generate.ts"
import { readStaging, stagingCommand } from "../src/staging.ts"
import { createDiagnostics, type DiagnosticEntry } from "../src/diagnostics.ts"

// Only these freshly allocated fixtures create repositories or commits.
test("installed server and provider expose rootless working patches through the public client", {
  skip: process.env.FLAT_REVIEW_INTEGRATION !== "1" ? "Set FLAT_REVIEW_INTEGRATION=1; requires opencode and git." : false,
  timeout: 120_000,
}, async (t) => {
  const parent = join(tmpdir(), "opencode")
  await mkdir(parent, { recursive: true })
  const fixture = await realpath(await mkdtemp(join(parent, "flat-review-")))
  const workspace = join(fixture, "workspace")
  const home = join(fixture, "home")
  const config = join(home, "config")
  await mkdir(workspace, { recursive: true })
  await mkdir(config, { recursive: true })
  const git = (directory: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Flat Review Test", "-c", "user.email=test@example.invalid", ...args], {
      cwd: directory, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    })
  for (const repo of ["repo-a", "repo-b"]) {
    const directory = join(workspace, repo)
    await mkdir(directory)
    git(directory, "init", "--quiet", "-b", "main")
    await writeFile(join(directory, "sample.txt"), `before ${repo}\n`)
    git(directory, "add", "sample.txt")
    git(directory, "commit", "--quiet", "-m", "Fixture baseline")
    await writeFile(join(directory, "sample.txt"), `after ${repo}\n`)
  }
  const plugin = resolve(dirname(fileURLToPath(import.meta.url)), "../node_modules/opencode-multi-repo-vcs")
  const configuration = JSON.stringify({
    agents: { title: { model: { providerID: "openai", model: "gpt-6-luna", variant: "high" } } },
    plugins: [
      { package: plugin, options: { depth: 2, takeover: "auto", concurrency: 4 } },
      resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    ],
  })
  const server = spawn("opencode", ["serve", "--stdio", "--port", "0"], {
    cwd: workspace,
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, "xdg-config"),
      XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_STATE_HOME: join(home, "state"),
      OPENCODE_CONFIG_DIR: config,
      OPENCODE_CONFIG: "",
      OPENCODE_CONFIG_CONTENT: configuration,
      OPENCODE_DB: ":memory:",
      OPENCODE_SERVER_PASSWORD: "flat-review-fixture",
      OPENCODE_PASSWORD: "flat-review-fixture",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let diagnostics = ""
  server.stderr.on("data", (chunk) => { diagnostics += String(chunk) })
  const exited = once(server, "exit")
  t.after(async () => {
    server.kill("SIGTERM")
    const timer = setTimeout(() => server.kill("SIGKILL"), 5_000)
    await exited
    clearTimeout(timer)
    await rm(fixture, { recursive: true, force: true })
  })
  const url = await new Promise<string>((resolveUrl, reject) => {
    const lines = createInterface({ input: server.stdout })
    const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${diagnostics}`)), 30_000)
    server.once("error", reject)
    server.once("exit", () => reject(new Error(`Server exited before startup: ${diagnostics}`)))
    lines.on("line", (line) => {
      if (!line.startsWith('{"url":')) return
      clearTimeout(timer)
      resolveUrl((JSON.parse(line) as { url: string }).url)
    })
  })
  const client = OpenCode.make({
    baseUrl: url,
    headers: { authorization: `Basic ${Buffer.from("opencode:flat-review-fixture").toString("base64")}` },
  })
  const location = { directory: workspace }
  const info = await client.server.info()
  t.diagnostic(`OpenCode ${info.version}; multi-repo provider 1.0.2; client 2.4.4`)
  const readyProvider = async (directory: string) => {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15_000)
    const events = client.event.subscribe({ types: ["plugin.updated"], signal: controller.signal })[Symbol.asyncIterator]()
    try {
      await events.next() // server.connected: the live subscription is established before location boot.
      let info = await client.vcs.get({ location: { directory } })
      while (!info.data.provider) {
        const event = await events.next()
        if (event.done) throw new Error("Provider did not activate.")
        info = await client.vcs.get({ location: { directory } })
      }
      return info
    } finally {
      controller.abort()
      clearTimeout(timeout)
      await events.return?.()
    }
  }
  await readyProvider(workspace)
  const actionSession = await client.session.create({ location, title: "Rootless integration fixture" })
  await client.agent.list({ location })
  const metadata = await client.location.get({ location })
  t.diagnostic(`Project metadata: ${JSON.stringify(metadata)}`)
  const inventory = await client.plugin.list({ location })
  const gui = inventory.data.find((entry) => entry.id === "opencode-flat-review")
  assert.equal(gui?.features.gui, true)
  assert.equal(gui?.state.status, "active")
  const vcs = await client.vcs.get({ location })
  assert.equal(vcs.data.provider, "multi-repo")
  assert.deepEqual(vcs.data.branch, {})
  const status = await client.vcs.status({ location })
  const diff = await client.vcs.diff({ location, mode: "working", untracked: "files" })
  assert.deepEqual(status.data.map((row) => row.file).sort(), ["repo-a/sample.txt", "repo-b/sample.txt"])
  assert.deepEqual(diff.data.map((row) => row.file).sort(), ["repo-a/sample.txt", "repo-b/sample.txt"])
  for (const row of diff.data) {
    assert.match(row.patch, /@@/)
    assert.match(row.patch, /-before repo-/)
    assert.match(row.patch, /\+after repo-/)
    assert.equal(row.status, "modified")
    assert.equal(row.additions, 1)
    assert.equal(row.deletions, 1)
  }
  t.diagnostic(`Full patch sample: ${JSON.stringify(diff.data[0])}`)
  await assert.rejects(access(join(workspace, ".git")))
  const before = await Promise.all(["repo-a", "repo-b"].map(async (repo) => ({
    refs: git(join(workspace, repo), "show-ref"),
    index: await readFile(join(workspace, repo, ".git/index")),
  })))
  const traceEntries: DiagnosticEntry[] = []
  const trace = createDiagnostics((entry) => traceEntries.push(entry))
  const source = new ReviewDataSource(Date.now, trace)
  source.setTarget({ serverID: url, client, directory: workspace, connected: true })
  await source.refresh()
  assert.equal(source.state.status, "ready")
  assert.deepEqual(source.state.files.map((file) => file.file), ["repo-a/sample.txt", "repo-b/sample.txt"])
  assert.deepEqual(source.state.files.map((file) => file.patch), diff.data.map((file) => file.patch))
  assert.equal(traceEntries.some((entry) => entry.fields.operation === "vcs.diff" && entry.fields.phase === "end"), true)
  assert.equal(JSON.stringify(traceEntries).includes("before repo-"), false)
  const projectIDsBeforeLookup = new Set((await client.project.list()).map((project) => project.id))
  const locationsBeforeLookup = (await client.debug.location.list()).map((entry) => entry.directory).sort()
  for (const repo of ["repo-a", "repo-b"]) {
    assert.equal(await repositoryForFile(client, workspace, source.state.root!, `${repo}/sample.txt`, AbortSignal.timeout(10_000)), join(workspace, repo))
  }
  const discovered = (await client.project.list()).filter((project) => !projectIDsBeforeLookup.has(project.id))
  assert.deepEqual(discovered, [])
  t.diagnostic("Ownership helpers do not register source-directory or checkout locations; the parent workspace identity remains unchanged.")
  const memberships = await resolveRepositories(client, workspace, source.state.root!, source.state.files.map((file) => file.file), AbortSignal.timeout(10_000))
  const groups = repositoryGroups(source.state.files, memberships)
  assert.deepEqual([...groups.keys()], ["repo-a", "repo-b"].map((repo) => join(workspace, repo)))
  assert.deepEqual([...groups.values()].map((files) => files.length), [1, 1])
  const branches = await loadRepositoryBranches(client, workspace, workspace, [...groups.keys()], AbortSignal.timeout(10_000))
  assert.deepEqual(Object.values(branches), ["main", "main"])
  assert.deepEqual((await client.debug.location.list()).map((entry) => entry.directory).sort(), locationsBeforeLookup)
  t.diagnostic("Ownership and branch batches created zero additional server locations.")
  assert.deepEqual(await client.location.get({ location }), metadata)
  const project = (await client.project.list()).find((project) => project.id === metadata.project.id)
  assert.equal(project?.vcs, undefined)
  await assert.rejects(access(join(workspace, ".git")))
  for (const [i, repo] of ["repo-a", "repo-b"].entries()) {
    assert.equal(git(join(workspace, repo), "show-ref"), before[i].refs)
    assert.deepEqual(await readFile(join(workspace, repo, ".git/index")), before[i].index)
  }

  // Return both independent repositories to clean without altering refs or indexes.
  for (const repo of ["repo-a", "repo-b"]) {
    await writeFile(join(workspace, repo, "sample.txt"), `before ${repo}\n`)
  }
  assert.deepEqual((await client.vcs.diff({ location, mode: "working" })).data, [])
  assert.deepEqual((await client.vcs.status({ location })).data, [])
  await source.refresh()
  assert.deepEqual(source.state.files, [])
  assert.equal(source.state.status, "ready")

  await t.test("committed feature-branch differences never appear as uncommitted changes", async () => {
    const directory = join(workspace, "repo-a")
    // Branch refresh must not depend on watchers in checkout locations we intentionally never boot.
    git(directory, "switch", "--quiet", "-c", "feature")
    await writeFile(join(directory, "sample.txt"), "committed branch-only change\n")
    git(directory, "add", "sample.txt")
    git(directory, "commit", "--quiet", "-m", "Committed branch-only fixture")
    await source.refresh("manual")
    assert.equal(source.state.status, "ready")
    assert.deepEqual(source.state.files, [])
    const branches = await loadRepositoryBranches(client, workspace, workspace, [directory, join(workspace, "repo-b")], AbortSignal.timeout(10_000))
    assert.equal(branches[directory], "feature")
    assert.equal(branches[join(workspace, "repo-b")], "main")
  })

  await t.test("deep Unicode paths, untracked, staged addition, deletion, rename, binary and large patches", async () => {
    const directory = join(workspace, "repo-a")
    const deep = "src/main/java/example/shipping/Пример.java"
    await mkdir(join(directory, "src/main/java/example/shipping"), { recursive: true })
    await writeFile(join(directory, deep), "class Example {}\n")
    await writeFile(join(directory, "untracked.txt"), "untracked content\n")
    await writeFile(join(directory, "binary.dat"), Buffer.from([0, 1, 0, 2]))
    await writeFile(join(directory, "large.txt"), "long line\n".repeat(10_000))
    git(directory, "add", deep, "binary.dat", "large.txt")
    git(directory, "mv", "sample.txt", "renamed.txt")
    await rm(join(workspace, "repo-b/sample.txt"))
    await source.refresh()
    const files = new Map(source.state.files.map((file) => [file.file, file]))
    assert.match(files.get(`repo-a/${deep}`)!.patch, /\+class Example/)
    assert.match(files.get("repo-a/untracked.txt")!.patch, /\+untracked content/)
    assert.equal(files.get("repo-b/sample.txt")?.status, "deleted")
    assert.match(files.get("repo-a/renamed.txt")!.patch, /rename (from|to)/)
    assert.match(files.get("repo-a/binary.dat")!.patch, /Binary files/)
    assert.ok(files.get("repo-a/large.txt")!.patch.length > 50_000)
    git(directory, "add", ".")
    git(directory, "commit", "--quiet", "-m", "Commit fixture changes")
    git(join(workspace, "repo-b"), "add", ".")
    git(join(workspace, "repo-b"), "commit", "--quiet", "-m", "Commit fixture deletion")
    await source.refresh()
    assert.deepEqual(source.state.files, [])
  })

  await t.test("ordinary repository uses the built-in Git provider", async () => {
    const directory = join(fixture, "ordinary")
    await mkdir(directory)
    git(directory, "init", "--quiet", "-b", "main")
    await writeFile(join(directory, "Example.java"), "before\n")
    git(directory, "add", ".")
    git(directory, "commit", "--quiet", "-m", "Ordinary fixture")
    await writeFile(join(directory, "Example.java"), "after\n")
    assert.equal((await readyProvider(directory)).data.provider, "git")
    source.setTarget({ serverID: url, client, directory, connected: true })
    await source.refresh()
    assert.equal(source.state.status, "ready")
    assert.deepEqual(source.state.files.map((file) => file.file), ["Example.java"])
    assert.match(source.state.files[0].patch, /\+after/)
  })

  await t.test("subdirectory sessions in linked Git worktrees resolve paths inside the owning checkout", async () => {
    const main = join(fixture, "ordinary")
    const checkout = join(fixture, "linked-checkout")
    git(main, "worktree", "add", "--quiet", "-b", "linked-fixture", checkout)
    const directory = join(checkout, "src")
    await mkdir(directory)
    await writeFile(join(directory, "Example.java"), "worktree baseline\n")
    git(checkout, "add", ".")
    git(checkout, "commit", "--quiet", "-m", "Linked worktree baseline")
    await writeFile(join(directory, "Example.java"), "linked worktree modification\n")
    assert.equal((await readyProvider(directory)).data.provider, "git")
    const metadata = await client.location.get({ location: { directory } })
    assert.equal(metadata.directory, directory)
    assert.equal(metadata.project.directory, checkout)
    assert.equal(metadata.project.canonical, main)
    source.setTarget({ serverID: url, client, directory, connected: true })
    await source.refresh()
    assert.equal(source.state.status, "ready")
    assert.equal(source.state.root, checkout)
    const file = source.state.files.find((file) => file.file === "src/Example.java")
    assert.ok(file)
    const beforeMetadata = (await client.debug.location.list()).map((entry) => entry.directory).sort()
    assert.equal(await repositoryForFile(client, directory, source.state.root!, file.file, AbortSignal.timeout(10_000)), checkout)
    assert.equal((await loadRepositoryBranches(client, directory, checkout, [checkout], AbortSignal.timeout(10_000)))[checkout], "linked-fixture")
    assert.deepEqual((await client.debug.location.list()).map((entry) => entry.directory).sort(), beforeMetadata)
    assert.match(file.patch, /\+linked worktree modification/)
    const absolute = absoluteFile(source.state.root, file.file)
    assert.equal(absolute, join(directory, "Example.java"))
    assert.equal(await readFile(absolute!, "utf8"), "linked worktree modification\n")
    assert.equal(await readFile(join(main, "Example.java"), "utf8"), "after\n")
  })

  await t.test("rootless file context grows by provider requests and can be shown independently above/below", async () => {
    const repository = join(workspace, "repo-b")
    const directory = join(repository, "deep/context")
    await mkdir(directory, { recursive: true })
    const content = Array.from({ length: 3005 }, (_, index) => `line ${index + 1}`)
    await writeFile(join(directory, "Context.java"), content.join("\n") + "\n")
    git(repository, "add", ".")
    git(repository, "commit", "--quiet", "-m", "Context fixture baseline")
    content[39] = "changed line 40"
    content[69] = "changed line 70"
    await writeFile(join(directory, "Context.java"), content.join("\n") + "\n")
    source.setTarget({ serverID: url, client, directory: workspace, connected: true })
    await source.refresh()
    const base = source.state.files.find((file) => file.file === "repo-b/deep/context/Context.java")
    assert.ok(base)
    const expanded = await loadFileContext(client, source.state.root!, base, 13, AbortSignal.timeout(20_000))
    assert.equal(expanded.file, base.file)
    assert.ok(expanded.patch.length > base.patch.length)
    const rows = parsePatch(expanded.patch).lines
    const above = visibleContext(rows, 13, 3)
    assert.ok(above.some((line) => line.next === 27 && line.kind === "context"))
    assert.equal(above.some((line) => line.next === 53), false)
    const below = visibleContext(rows, 3, 13)
    assert.ok(below.some((line) => line.next === 53 && line.kind === "context"))
    assert.equal(below.some((line) => line.next === 27), false)
    const merged = await loadFileContext(client, source.state.root!, base, 23, AbortSignal.timeout(20_000))
    assert.equal(parsePatch(merged.patch).lines.filter((line) => line.kind === "hunk").length, 1)
    const whole = await loadFileContext(client, source.state.root!, base, FULL_CONTEXT, AbortSignal.timeout(20_000))
    const parsedWhole = parsePatch(whole.patch, Infinity)
    assert.equal(parsedWhole.truncated, false)
    const [segment] = contextSegments(parsedWhole.lines, FULL_CONTEXT, FULL_CONTEXT, FULL_CONTEXT, false)
    assert.equal(segment.lines.at(-1)?.next, 3005)
    assert.equal(segment.moreAbove, false)
    assert.equal(segment.moreBelow, false)
  })

  await t.test("technical marker root with excluded nested repositories produces no duplicate entries", async () => {
    const directory = join(fixture, "marker")
    await mkdir(directory)
    git(directory, "init", "--quiet", "-b", "main")
    await writeFile(join(directory, ".git/info/exclude"), "/*\n")
    git(directory, "commit", "--quiet", "--allow-empty", "-m", "Technical fixture marker")
    const nested = join(directory, "nested")
    await mkdir(nested)
    git(nested, "init", "--quiet", "-b", "main")
    await writeFile(join(nested, "file.txt"), "before\n")
    git(nested, "add", ".")
    git(nested, "commit", "--quiet", "-m", "Nested fixture")
    await writeFile(join(nested, "file.txt"), "after\n")
    assert.equal((await readyProvider(directory)).data.provider, "multi-repo")
    source.setTarget({ serverID: url, client, directory, connected: true })
    await source.refresh()
    assert.deepEqual(source.state.files.map((file) => file.file), ["nested/file.txt"])
    assert.match(source.state.files[0].patch, /\+after/)
  })
  await t.test("session.shell runs scoped Git/file actions and collects staged generation context", async () => {
    const repository = join(workspace, "action repo")
    await mkdir(repository)
    git(repository, "init", "--quiet", "-b", "main")
    git(repository, "config", "user.name", "Flat Review Test")
    git(repository, "config", "user.email", "test@example.invalid")
    const path = join(repository, "A ' quoted.txt")
    await writeFile(path, "before\n")
    git(repository, "add", ".")
    git(repository, "commit", "--quiet", "-m", "Action fixture")
    await writeFile(path, "after\n")
    const otherIndex = await readFile(join(workspace, "repo-b/.git/index"))
    const execute = (command: string[], file = path, message = "", description = "", prompt = "") =>
      runSessionCommand(client, actionSession.id, buildActionCommand({ label: "Fixture", command },
        actionVariables(repository, file, message, description, prompt)), AbortSignal.timeout(15_000))
    await execute(["git", "switch", "-c", "{prompt}"], path, "", "", "feature/prompt-input")
    assert.equal(git(repository, "branch", "--show-current"), "feature/prompt-input\n")
    await execute(["git", "add", "--", "{path}"])
    assert.match(git(repository, "diff", "--cached", "--name-only"), /quoted/)
    await execute(["git", "restore", "--staged", "--", "{path}"])
    assert.equal(git(repository, "diff", "--cached", "--name-only"), "")
    const removed = join(repository, "remove ' $(printf bad).txt")
    await writeFile(removed, "disposable\n")
    await execute(["rm", "--", "{path}"], removed)
    await assert.rejects(access(removed))
    await execute(["git", "add", "-A"])
    let generatedPrompt = ""
    let generatedModel: unknown
    let generationSessionID = ""
    const originalHistory = await client.session.context({ sessionID: actionSession.id })
    const generationClient = {
      session: {
        ...client.session,
        create: async (input: Parameters<typeof client.session.create>[0], options: Parameters<typeof client.session.create>[1]) => {
          const created = await client.session.create(input, options)
          generationSessionID = created.id
          return created
        },
      }, event: client.event, message: client.message, agent: client.agent,
      experimental: { generate: { text: async ({ prompt, model }: { prompt: string; model?: unknown }) => {
        generatedPrompt = prompt
        generatedModel = model
        return { text: '{"message":"Combined staged","description":""}' }
      } } },
    } as unknown as Parameters<typeof generateCommitFields>[0]
    assert.deepEqual(await generateCommitFields(generationClient, { id: actionSession.id, directory: workspace },
      [repository, join(workspace, "repo-b")], "Fixture prompt", AbortSignal.timeout(15_000)),
    { message: "Combined staged", description: "" })
    assert.match(generatedPrompt, /after/)
    assert.match(generatedPrompt, /Rootless integration fixture/)
    assert.deepEqual(generatedModel, { providerID: "openai", id: "gpt-6-luna", variant: "high" })
    assert.notEqual(generationSessionID, actionSession.id)
    await assert.rejects(client.session.get({ sessionID: generationSessionID }))
    assert.deepEqual(await client.session.context({ sessionID: actionSession.id }), originalHistory)
    const message = 'fix: user\'s "quotes" $(printf bad)'
    const description = "First line\nSecond 'line'"
    await execute(["git", "commit", "-m", "{message}", "-m", "{description}"], path, message, description)
    assert.equal(git(repository, "log", "-1", "--format=%B").trimEnd(), `${message}\n\n${description}`)
    await writeFile(path, "another change\n")
    await execute(["git", "add", "-A"])
    await execute(["git", "commit", "-m", "{message}", "-m", "{description}"], path, "Optional body", "")
    assert.equal(git(repository, "log", "-1", "--format=%B").trimEnd(), "Optional body")
    await writeFile(path, "final change\n")
    await execute(["git", "add", "-A"])
    await execute(["git", "restore", "--staged", ":/"])
    assert.equal(git(repository, "diff", "--cached", "--name-only"), "")
    assert.deepEqual(await readFile(join(workspace, "repo-b/.git/index")), otherIndex)
  })
  await t.test("checkbox commands use session.shell for literal staging, partial renames and untracked files without touching refs or peers", async () => {
    const repository = join(workspace, "checkbox repo")
    await mkdir(repository)
    git(repository, "init", "--quiet", "-b", "main")
    for (const name of ["partial.txt", "rename.txt", "delete.txt"]) await writeFile(join(repository, name), "before\n")
    git(repository, "add", ".")
    git(repository, "commit", "--quiet", "-m", "Checkbox fixture")
    const refs = git(repository, "show-ref")
    const peerIndex = await readFile(join(workspace, "repo-b/.git/index"))
    const primaryHistory = await client.session.context({ sessionID: actionSession.id })
    await writeFile(join(repository, "partial.txt"), "staged\n")
    git(repository, "add", "partial.txt")
    await writeFile(join(repository, "partial.txt"), "staged\nunstaged\n")
    git(repository, "mv", "rename.txt", "renamed ' *.txt")
    await writeFile(join(repository, "renamed ' *.txt"), "before\nextra\n")
    await rm(join(repository, "delete.txt"))
    await writeFile(join(repository, "literal*.txt"), "untracked\n")
    await writeFile(join(repository, "literal-other.txt"), "peer\n")
    const status = async () => {
      const result = await readStaging(client, workspace, [repository], AbortSignal.timeout(15_000))
      const state = result[repository]
      if ("error" in state) throw new Error(state.error)
      return state
    }
    const execute = async (file: string | undefined, stage: boolean) => {
      const state = await status()
      const target = file ? state.files.get(file) : undefined
      if (file) assert.ok(target, `Missing Git status for ${file}`)
      const signal = AbortSignal.timeout(15_000)
      await withTemporarySession(client, workspace, "Flat Review: action — checkbox fixture", signal,
        (sessionID) => runSessionCommand(client, sessionID, stagingCommand(repository, target, stage, state.excludedPaths), signal), true)
    }
    let state = await status()
    assert.equal(state.files.get("partial.txt")?.staged, false)
    assert.equal(state.files.get("renamed ' *.txt")?.staged, false)
    assert.equal(state.files.get("literal*.txt")?.staged, false)
    await execute("literal*.txt", true)
    state = await status()
    assert.equal(state.files.get("literal*.txt")?.staged, true)
    assert.equal(state.files.get("literal-other.txt")?.staged, false)
    await execute("literal*.txt", false)
    await execute("partial.txt", true)
    assert.equal((await status()).files.get("partial.txt")?.staged, true)
    await execute("renamed ' *.txt", true)
    assert.equal((await status()).files.get("renamed ' *.txt")?.staged, true)
    await execute("renamed ' *.txt", false)
    assert.equal(git(repository, "diff", "--cached", "--name-only").includes("rename"), false)
    await execute("delete.txt", true)
    assert.equal((await status()).files.get("delete.txt")?.staged, true)
    await execute(undefined, true)
    assert.equal((await status()).staged, true)
    await execute(undefined, false)
    assert.equal((await status()).staged, false)
    assert.equal(git(repository, "diff", "--cached", "--name-only"), "")
    assert.equal(await readFile(join(repository, "literal*.txt"), "utf8"), "untracked\n")
    assert.equal(await readFile(join(repository, "partial.txt"), "utf8"), "staged\nunstaged\n")
    assert.equal(git(repository, "show-ref"), refs)
    assert.deepEqual(await readFile(join(workspace, "repo-b/.git/index")), peerIndex)
    assert.deepEqual(await client.session.context({ sessionID: actionSession.id }), primaryHistory)
    const nested = join(repository, "embedded*[checkout]")
    await mkdir(nested)
    git(nested, "init", "--quiet")
    await writeFile(join(nested, "nested.txt"), "preserve nested\n")
    git(nested, "add", ".")
    git(nested, "commit", "--quiet", "-m", "Embedded fixture")
    const nestedIndex = await readFile(join(nested, ".git/index"))
    assert.deepEqual((await status()).excludedPaths, ["embedded*[checkout]"])
    await execute(undefined, true)
    assert.equal((await status()).staged, true)
    assert.doesNotMatch(git(repository, "ls-files", "--stage"), /160000/)
    assert.deepEqual(await readFile(join(nested, ".git/index")), nestedIndex)
    assert.equal(git(repository, "show-ref"), refs)
    const observer = new AbortController()
    const events = client.event.subscribe({
      types: ["session.created", "session.deleted", "session.idle", "session.status"],
      signal: AbortSignal.any([observer.signal, AbortSignal.timeout(10_000)]),
    })[Symbol.asyncIterator]()
    const activity: { type: string; sessionID: string; title?: string }[] = []
    await events.next()
    const collecting = (async () => {
      try {
        while (true) {
          const event = await events.next()
          if (event.done) return
          if (event.value.type === "server.connected") continue
          activity.push({ type: event.value.type, sessionID: event.value.data.sessionID,
            title: event.value.type === "session.created" ? event.value.data.title : undefined })
        }
      } catch (error) {
        if (!observer.signal.aborted) throw error
      }
    })()
    try {
      await status()
      // Observe delayed completion/cleanup events beyond the GUI's 100ms refresh debounce.
      await new Promise((resolve) => setTimeout(resolve, 150))
      observer.abort()
      await collecting
      const helpers = new Set(activity.filter((event) => event.type === "session.created" &&
        event.title === "Flat Review: stage status").map((event) => event.sessionID))
      assert.equal(helpers.size, 1)
      assert.equal(activity.filter((event) => event.type === "session.idle" && helpers.has(event.sessionID)).length, 0)
      t.diagnostic("Read-only staging helper emitted no session.idle through cleanup plus the refresh-debounce window.")
    } finally {
      observer.abort()
      await events.return?.()
      await collecting
    }
    let failedSessionID = ""
    await assert.rejects(withTemporarySession(client, workspace, "Flat Review: action — failure fixture", AbortSignal.timeout(15_000),
      (sessionID) => {
        failedSessionID = sessionID
        return runSessionCommand(client, sessionID, "false", AbortSignal.timeout(15_000))
      }, true), /Inspect command session/)
    assert.equal((await client.session.get({ sessionID: failedSessionID })).id, failedSessionID)
    assert.ok((await client.session.context({ sessionID: failedSessionID })).length > 0)
    assert.deepEqual(await client.session.context({ sessionID: actionSession.id }), primaryHistory)
    await client.session.remove({ sessionID: failedSessionID })
  })
  await t.test("aborting a live SDK subscriber releases command waiting without cancelling the server shell", async () => {
    const observer = new AbortController()
    const events = client.event.subscribe({
      types: ["session.shell.started", "session.shell.ended"],
      signal: AbortSignal.any([observer.signal, AbortSignal.timeout(10_000)]),
    })[Symbol.asyncIterator]()
    const controller = new AbortController()
    try {
      await events.next()
      const command = "sleep 1"
      const pending = runSessionCommand(client, actionSession.id, command, controller.signal)
      let shellID = ""
      while (!shellID) {
        const event = await events.next()
        assert.equal(event.done, false)
        if (event.value?.type === "session.shell.started" && event.value.data.sessionID === actionSession.id &&
          event.value.data.shell.command.startsWith(command)) shellID = event.value.data.shell.id
      }
      controller.abort()
      await assert.rejects(pending, /completion is unknown[\s\S]*may still be running/)
      while (true) {
        const event = await events.next()
        assert.equal(event.done, false)
        if (event.value?.type !== "session.shell.ended" || event.value.data.shell.id !== shellID) continue
        assert.equal(event.value.data.shell.status, "exited")
        assert.equal(event.value.data.shell.exit, 0)
        break
      }
    } finally {
      controller.abort()
      observer.abort()
      await events.return?.()
    }
  })
  source.dispose()
})
