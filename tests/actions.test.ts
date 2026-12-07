import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { test } from "node:test"
import { actionsForScope, actionVariables, buildActionArgs, buildActionCommand, defaultActionsJSON, parseActionsJSON, usesVariable, type CustomAction } from "../src/actions.ts"
import { generateCommitFields } from "../src/generate.ts"
import { runSessionCommand, withTemporarySession } from "../src/shell-actions.ts"
import { actionClient } from "./action-fixture.ts"

const sourceSession = { id: "source-session", directory: "/workspace" }

test("JSON actions have no count limit, validate argv/options and reject old or malformed formats", () => {
  assert.equal(parseActionsJSON(defaultActionsJSON).error, undefined)
  assert.equal(parseActionsJSON(JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ label: `Action ${i}`, command: ["tool"] })))).actions.length, 20)
  for (const text of ['[{"label":"A","command":["tool"],}]', '{}', 'null', '[null]',
    '[{"title":"Old","command":"tool"}]', '[{"label":"A","command":[]}]',
    '[{"label":"A","command":["tool","{line}"]}]', '[{"label":"-","command":[]}]',
    '[{"label":"A","command":["tool"],"local":"yes"}]']) {
    const result = parseActionsJSON(text)
    assert.ok(result.error)
    assert.deepEqual(result.actions, [])
  }
  assert.deepEqual(parseActionsJSON("[]").actions, [])
})

test("scope uses path variables and separators are normalized after filtering", () => {
  const entries = parseActionsJSON(JSON.stringify([
    { label: "-" }, { label: "Repo", command: ["tool", "{repository}"] }, { label: "-" },
    { label: "File", command: ["tool", "{path}"] }, { label: "-" }, { label: "-" },
  ])).actions
  assert.deepEqual(actionsForScope(entries, "repository").map((entry) => entry.label), ["Repo"])
  assert.deepEqual(actionsForScope(entries, "file").map((entry) => entry.label), ["File"])
  assert.deepEqual(actionsForScope(entries, "all").map((entry) => entry.label), ["Repo", "-", "File"])
})

test("paths and message/description stay literal shell arguments, including quotes and newlines", () => {
  const message = `a' "$(printf injected)"; printf bad`
  const description = "first line\nsecond 'line'"
  const values = actionVariables("/", "/a {message}.java", message, description)
  const action: CustomAction = { label: "Print", command: ["printf", "%s\\n", "{path}", "{message}", "{description}"] }
  const command = buildActionCommand(action, values)
  assert.equal(execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" }), `${values.path}\n${message}\n${description}\n`)
  assert.deepEqual(buildActionArgs(action, values).slice(2), [values.path, message, description])
})

test("prompt variables need no flags, retain scope and substitute once as literal arguments", () => {
  const parsed = parseActionsJSON(JSON.stringify([
    { label: "Create branch", command: ["git", "switch", "-c", "{prompt}"] },
    { label: "File input", command: ["tool", "{path}", "prefix-{prompt}"] },
  ]))
  assert.equal(parsed.error, undefined)
  const action = parsed.actions[0] as CustomAction
  assert.equal(usesVariable(action, "prompt"), true)
  assert.equal(usesVariable({ label: "Plain", command: ["tool"] }, "prompt"), false)
  assert.deepEqual(actionsForScope(parsed.actions, "repository").map((entry) => entry.label), ["Create branch"])
  assert.deepEqual(actionsForScope(parsed.actions, "file").map((entry) => entry.label), ["File input"])
  const prompt = `feature/' "$(printf injected)"; {message}\nsecond line`
  const values = actionVariables("/", undefined, "not substituted", "", prompt)
  assert.deepEqual(buildActionArgs(action, values), ["git", "switch", "-c", prompt])
  const print = { label: "Print", command: ["printf", "%s\\n", "{prompt}", "prefix-{prompt}"] }
  assert.equal(execFileSync("/bin/sh", ["-c", buildActionCommand(print, values)], { encoding: "utf8" }),
    `${prompt}\nprefix-${prompt}\n`)
  for (const prompt of ["", " "]) {
    assert.throws(() => buildActionArgs(action, actionVariables("/", undefined, "", "", prompt)), /Prompt is required/)
  }
  assert.throws(() => buildActionArgs(action, actionVariables("/", undefined, "", "", "bad\0input")), /NUL/)
  assert.throws(() => buildActionArgs(action, actionVariables("/", undefined, "", "")), /Prompt is required/)
})

test("message is required only when referenced, description is optional and repository menus use repository folder", () => {
  const empty = actionVariables("/repo", undefined, " ", "")
  assert.equal(empty.folder, "/repo")
  assert.throws(() => buildActionCommand({ label: "Commit", command: ["git", "commit", "-m", "{message}"] }, empty), /Message is required/)
  assert.throws(() => buildActionCommand({ label: "File", command: ["tool", "{path}"] }, empty), /requires a file/)
  assert.deepEqual(buildActionArgs({ label: "Repo", command: ["tool", "{description}"] }, empty), ["tool", ""])
  assert.equal(actionVariables("/repo", "/repo/src/A.java", "", "").folder, "/repo/src")
  for (const path of ["/outside/A.java", "/repo/../A.java", "/repo"]) assert.throws(() => actionVariables("/repo", path, "", ""))
  assert.throws(() => actionVariables("", undefined, "", ""), /Invalid repository/)
})

test("session.shell completion uses its own live events and subscriptions always close", async () => {
  const f = actionClient([{ output: "done" }])
  const result = await runSessionCommand(f.client, "session", "printf done", new AbortController().signal)
  assert.equal(result.output, "done")
  assert.match(f.calls[0].command, /# Flat Review /)
  assert.equal(f.streams(), 0)
  assert.equal(f.closed(), 1)
  for (const outcome of [{ exit: 1, output: "failed" }, { transportError: true }, { endStream: true }]) {
    const failed = actionClient([outcome])
    await assert.rejects(runSessionCommand(failed.client, "session", "command", new AbortController().signal))
    assert.equal(failed.streams(), 0)
  }
})

test("shell cancellation/transport failures warn that server completion is unknown", async () => {
  const f = actionClient([{ hold: true }])
  const controller = new AbortController()
  const pending = runSessionCommand(f.client, "session", "command", controller.signal)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.calls.length, 1)
  controller.abort()
  await assert.rejects(pending, /completion is unknown/)
  assert.equal(f.streams(), 0)
  const synchronous = actionClient()
  const client = { ...synchronous.client, session: { ...synchronous.client.session, shell: () => { throw Error("Synchronous transport failure") } } }
  await assert.rejects(runSessionCommand(client, "session", "command", new AbortController().signal),
    /completion is unknown[\s\S]*Synchronous transport failure/)
  assert.equal(synchronous.streams(), 0)
  const exited = actionClient([{ exit: 2, output: "Git failed" }])
  await assert.rejects(runSessionCommand(exited.client, "session", "command", new AbortController().signal), /exit 2.*\nGit failed/)
})

test("the two-minute command deadline releases waiting and closes the subscription", async () => {
  const original = AbortSignal.timeout
  const deadline = new AbortController()
  AbortSignal.timeout = (milliseconds) => {
    assert.equal(milliseconds, 120_000)
    return deadline.signal
  }
  try {
    const f = actionClient([{ hold: true }])
    const pending = runSessionCommand(f.client, "session", "command", new AbortController().signal)
    await new Promise((resolve) => setImmediate(resolve))
    deadline.abort(new Error("Command wait deadline elapsed"))
    await assert.rejects(pending, /completion is unknown[\s\S]*Command wait deadline elapsed/)
    assert.equal(f.streams(), 0)
  } finally {
    AbortSignal.timeout = original
  }
})

test("Generate reads every unique repository's staged diff and requests one stateless structured response", async () => {
  const f = actionClient([{ output: "diff A" }, { output: "diff B" }], '{"message":"Update both","description":"Details"}')
  const result = await generateCommitFields(f.client, sourceSession, ["/repo-a", "/repo-b", "/repo-a"], "Custom prompt",
    new AbortController().signal)
  assert.deepEqual(result, { message: "Update both", description: "Details" })
  assert.equal(f.calls.length, 2)
  assert.ok(f.calls.every((call) => call.sessionID === "temporary-generation"))
  assert.deepEqual(f.created, [{ location: { directory: "/workspace" }, title: "Flat Review: staged changes" }])
  assert.equal(f.removed[0].sessionID, "temporary-generation")
  assert.ok(f.calls.every((call) => call.command.includes("'--cached'") && call.command.includes("'--no-textconv'")))
  assert.equal(f.prompts.length, 1)
  assert.deepEqual(f.prompts[0].model, { providerID: "title-provider", id: "title-model", variant: "low" })
  assert.deepEqual(f.sessionReads, [{ sessionID: sourceSession.id }])
  assert.deepEqual(f.messageReads, [{ sessionID: sourceSession.id, type: "user", order: "asc", limit: 3 }])
  assert.deepEqual(f.agentReads, [{ agentID: "title", location: { directory: "/workspace" } }])
  assert.match(f.prompts[0].prompt, /RLPR-123 Current task/)
  assert.match(f.prompts[0].prompt, /Related work: ZDL-456/)
  assert.match(f.prompts[0].prompt, /Custom prompt/)
  assert.match(f.prompts[0].prompt, /diff A/)
  assert.match(f.prompts[0].prompt, /diff B/)
})

test("Generate rejects empty/truncated/oversized diffs before any model request", async () => {
  for (const outcome of [{ output: "" }, { output: "diff", truncated: true }, { output: "x".repeat(100_001) }]) {
    const f = actionClient([outcome])
    await assert.rejects(generateCommitFields(f.client, sourceSession, ["/repo"], "Prompt", new AbortController().signal))
    assert.equal(f.removed.length, 1)
    assert.equal(f.prompts.length, 0)
  }
})

test("Generate refreshes after each staged read, including failures, before continuing", async () => {
  const f = actionClient([{ output: "diff A" }, { output: "diff B" }])
  const refreshed: number[] = []
  await generateCommitFields(f.client, sourceSession, ["/a", "/b"], "Prompt", new AbortController().signal,
    async () => { refreshed.push(f.calls.length) })
  assert.deepEqual(refreshed, [1, 2])
  const failed = actionClient([{ exit: 2, output: "read failed" }])
  let refreshes = 0
  await assert.rejects(generateCommitFields(failed.client, sourceSession, ["/a", "/b"], "Prompt",
    new AbortController().signal, async () => { refreshes++ }), /read failed/)
  assert.equal(refreshes, 1)
  assert.equal(failed.calls.length, 1)
  assert.equal(failed.removed.length, 1)
})

test("Generate validates model output without inventing a missing message", async () => {
  for (const text of ["not JSON", '[]', '{"message":""}', '{"message":"two\\nlines"}', '{"message":"Valid","description":123}']) {
    const f = actionClient([{ output: "diff" }], text)
    await assert.rejects(generateCommitFields(f.client, sourceSession, ["/repo"], "Prompt", new AbortController().signal))
    assert.equal(f.removed.length, 1)
  }
  const f = actionClient([{ output: "diff" }], '{"message":"Valid"}')
  assert.deepEqual(await generateCommitFields(f.client, sourceSession, ["/repo"], "Prompt", new AbortController().signal),
    { message: "Valid", description: "" })
})

test("Generate cleans up its own session on cancellation using a fresh signal", async () => {
  const f = actionClient([{ hold: true }])
  const controller = new AbortController()
  const pending = generateCommitFields(f.client, sourceSession, ["/repo"], "Prompt", controller.signal)
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  await assert.rejects(pending, /completion is unknown/)
  assert.equal(f.removed.length, 1)
  assert.equal(f.removed[0].sessionID, "temporary-generation")
  assert.equal(f.removed[0].signal?.aborted, false)
})

test("Generate reports cleanup failures without hiding the original error or returning fields", async () => {
  for (const output of ["", "diff"]) {
    const f = actionClient([{ output }])
    f.client.session.remove = async () => { throw new Error("Removal failed") }
    await assert.rejects(generateCommitFields(f.client, sourceSession, ["/repo"], "Prompt", new AbortController().signal),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /Could not remove temporary session temporary-generation: Removal failed/)
        if (!output) assert.match(error.message, /No staged changes/)
        return true
      })
  }
})

test("custom Jira instructions receive original-session metadata rather than helper history", async () => {
  const prompt = "Use the Jira ticket from the session name or opening user messages as the message prefix."
  const f = actionClient([{ output: "diff" }], '{"message":"RLPR-123 Add refund contracts","description":""}')
  f.sourceMessages.push({ type: "assistant", text: "Private assistant history must not be sent" })
  const fields = await generateCommitFields(f.client, sourceSession, ["/repo"], prompt, new AbortController().signal)
  assert.equal(fields.message, "RLPR-123 Add refund contracts")
  assert.ok(f.prompts[0].prompt.startsWith(`${prompt}\n\n`))
  assert.match(f.prompts[0].prompt, /"title":"RLPR-123 Current task"/)
  assert.match(f.prompts[0].prompt, /"openingUserMessages":\["Related work: ZDL-456"\]/)
  assert.match(f.prompts[0].prompt, /source session title as the primary task identity/)
  assert.doesNotMatch(f.prompts[0].prompt, /Private assistant history/)
  assert.notEqual(f.sessionReads[0].sessionID, f.calls[0].sessionID)
})

test("opening user messages remain available when the source session has no title", async () => {
  const f = actionClient([{ output: "diff" }])
  const get = f.client.session.get
  f.client.session.get = async (...args) => ({ ...await get(...args), title: undefined })
  f.sourceMessages[0].text = "Original task RLPR-246"
  await generateCommitFields(f.client, sourceSession, ["/repo"], "Use the opening ticket", new AbortController().signal)
  assert.match(f.prompts[0].prompt, /"title":""/)
  assert.match(f.prompts[0].prompt, /Original task RLPR-246/)
})

test("Generate rereads the source title and title-model setting for each click", async () => {
  const f = actionClient([{ output: "diff" }, { output: "diff" }])
  await generateCommitFields(f.client, sourceSession, ["/repo"], "First prompt", new AbortController().signal)
  const getSession = f.client.session.get
  f.client.session.get = async (...args) => ({ ...await getSession(...args), title: "ZDL-789 Updated task" })
  const getAgent = f.client.agent.get
  f.client.agent.get = async (...args) => {
    const result = await getAgent(...args)
    return { ...result, data: { ...result.data, model: undefined } }
  }
  await generateCommitFields(f.client, sourceSession, ["/repo"], "Second prompt", new AbortController().signal)
  assert.equal(f.agentReads.length, 2)
  assert.match(f.prompts[1].prompt, /ZDL-789 Updated task/)
  assert.ok(f.prompts[1].prompt.startsWith("Second prompt\n\n"))
  assert.equal(f.prompts[1].model, undefined)
})

test("unreadable source metadata/settings, moved sessions and oversized context never generate partial results", async () => {
  for (const failure of ["settings", "session", "messages", "move", "size"]) {
    const f = actionClient([{ output: "diff" }])
    if (failure === "settings") f.client.agent.get = async () => { throw new Error("Title settings unavailable") }
    else if (failure === "session") f.client.session.get = async () => { throw new Error("Source session unavailable") }
    else if (failure === "messages") f.client.message.list = async () => { throw new Error("Opening messages unavailable") }
    else {
      const get = f.client.session.get
      f.client.session.get = async (...args) => {
        const session = await get(...args)
        return failure === "move" ? { ...session, location: { directory: "/moved" } } :
          { ...session, title: "x".repeat(100_001) }
      }
    }
    await assert.rejects(generateCommitFields(f.client, sourceSession, ["/repo"], "Prompt", new AbortController().signal))
    assert.equal(f.created.length, 0)
    assert.equal(f.calls.length, 0)
    assert.equal(f.prompts.length, 0)
  }
})

test("Generate enforces the combined session and staged-diff budget", async () => {
  const f = actionClient([{ output: "d".repeat(50_000) }])
  const get = f.client.session.get
  f.client.session.get = async (...args) => ({ ...await get(...args), title: "t".repeat(60_000) })
  await assert.rejects(generateCommitFields(f.client, sourceSession, ["/repo"], "Prompt", new AbortController().signal), /too large/)
  assert.equal(f.created.length, 1)
  assert.equal(f.calls.length, 1)
  assert.equal(f.prompts.length, 0)
  assert.equal(f.removed.length, 1)
})

test("isolated action sessions clean up success but retain failure evidence and its session ID", async () => {
  const f = actionClient([{ output: "done" }])
  const result = await withTemporarySession(f.client, "/workspace", "Flat Review: action", new AbortController().signal,
    (sessionID) => runSessionCommand(f.client, sessionID, "command", new AbortController().signal), true)
  assert.equal(result.output, "done")
  assert.equal(f.calls[0].sessionID, "temporary-generation")
  assert.equal(f.removed.length, 1)
  for (const error of [new Error("Command failed"), 0]) {
    const failed = actionClient()
    await assert.rejects(withTemporarySession(failed.client, "/workspace", "Flat Review: action", new AbortController().signal,
      async () => { throw error }, true), /Inspect command session temporary-generation/)
    assert.equal(failed.removed.length, 0)
  }
})
