import type { OpenCodeClient } from "@opencode/client"
import { silentDiagnostics, type Diagnostics } from "./diagnostics.ts"

/** Completion is observed through the public shell events, never inferred from HTTP submission. */
export async function runSessionCommand(
  client: Pick<OpenCodeClient, "session" | "event">,
  sessionID: string,
  command: string,
  signal: AbortSignal,
  trace: Diagnostics = silentDiagnostics,
): Promise<{ output: string; truncated: boolean }> {
  signal.throwIfAborted()
  const controller = new AbortController()
  // Stop waiting after two minutes; the server command may still be running.
  const requestSignal = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(120_000)])
  // The harmless comment uniquely correlates concurrent commands without relying on private event-ID rules.
  const submitted = `${command}\n# Flat Review ${crypto.randomUUID()}`
  const events = client.event.subscribe({
    types: ["session.shell.started", "session.shell.ended"], signal: requestSignal,
  })[Symbol.asyncIterator]()
  let dispatched = false
  let completed = false
  try {
    const connected = await trace.run("shell.events.connected", () => events.next(), { helperSessionID: sessionID }, requestSignal)
    if (connected.done) throw new Error("Shell event connection is unavailable.")
    requestSignal.throwIfAborted()
    const completion = trace.run("shell.completion", async () => {
      let shellID: string | undefined
      while (true) {
        const event = await events.next()
        if (event.done) throw new Error("Shell completion is unknown; inspect the session before retrying.")
        if (event.value.type === "server.connected" || event.value.data.sessionID !== sessionID) continue
        if (event.value.type === "session.shell.started" && event.value.data.shell.command === submitted) {
          shellID = event.value.data.shell.id
          trace.event("shell.started", { helperSessionID: sessionID, shellID })
        }
        if (!shellID || event.value.type !== "session.shell.ended" || event.value.data.shell.id !== shellID) continue
        const { shell, output } = event.value.data
        trace.event("shell.result", { helperSessionID: sessionID, shellID, status: shell.status, exit: shell.exit,
          outputChars: output.output.length, truncated: output.truncated })
        completed = true
        if (shell.status !== "exited" || shell.exit !== 0) {
          throw new Error(`Command ${shell.status}, exit ${shell.exit ?? "unknown"}.\n${output.output.slice(-4_000)}`)
        }
        return { output: output.output, truncated: output.truncated }
      }
    }, { helperSessionID: sessionID }, requestSignal)
    dispatched = true
    const [, result] = await Promise.all([
      trace.run("shell.submit", () => Promise.resolve().then(() =>
        client.session.shell({ sessionID, command: submitted }, { signal: requestSignal })), { helperSessionID: sessionID }, requestSignal),
      completion,
    ])
    return result
  } catch (error) {
    if (dispatched && !completed) throw new Error(
      `Command completion is unknown; the server command may still be running. Inspect the session before retrying.\n${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
    throw error
  } finally {
    controller.abort()
    await trace.run("shell.events.close", async () => events.return?.(), { helperSessionID: sessionID }, null)
  }
}

/** Footer drafts/jobs belong to the originating session, even while another session is displayed. */
interface ActionDraft {
  message: string
  description: string
  revision: number
  running?: string
  generating?: string
}

export interface ActionDraftMemory {
  sessions: Record<string, ActionDraft | undefined>
}

export function emptyActionDraft(): ActionDraft {
  return { message: "", description: "", revision: 0 }
}

/** Independent shell work stays out of the active conversation and cannot report back as a child. */
export async function withTemporarySession<T>(
  client: Pick<OpenCodeClient, "session">,
  directory: string,
  title: string,
  signal: AbortSignal,
  work: (sessionID: string) => Promise<T>,
  keepOnFailure = false,
  trace: Diagnostics = silentDiagnostics,
): Promise<T> {
  const session = await trace.run("helper.create", () =>
    client.session.create({ location: { directory }, title }, { signal }), {}, signal)
  trace.event("helper.created", { helperSessionID: session.id })
  let failed = false
  let failure: unknown
  try {
    return await work(session.id)
  } catch (error) {
    failed = true
    failure = error
    trace.event("helper.failed", { helperSessionID: session.id, retained: keepOnFailure })
    if (keepOnFailure) throw new Error(
      `Inspect command session ${session.id} (${title}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
    throw error
  } finally {
    if (!failed || !keepOnFailure) {
      try {
        // Cleanup gets its own deadline even when the read was cancelled.
        const cleanupSignal = AbortSignal.timeout(10_000)
        await trace.run("helper.remove", () => client.session.remove({ sessionID: session.id }, { signal: cleanupSignal }),
          { helperSessionID: session.id }, cleanupSignal)
      } catch (error) {
        throw new Error(`${failed ? `${failure instanceof Error ? failure.message : String(failure)}\n` : ""}` +
          `Could not remove temporary session ${session.id}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: failure ?? error })
      }
    }
  }
}
