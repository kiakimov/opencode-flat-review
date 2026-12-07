import type { OpenCodeClient } from "@opencode/client"

export interface ShellOutcome {
  output?: string | ((command: string) => string)
  exit?: number
  truncated?: boolean
  transportError?: boolean
  endStream?: boolean
  hold?: boolean
}

/** A live event stream, not a pre-recorded array: submission occurs only after subscription. */
export function actionClient(outcomes: ShellOutcome[] = [], generated = '{"message":"Update changes","description":""}') {
  const calls: { sessionID: string; command: string }[] = []
  const prompts: { prompt: string; model?: unknown }[] = []
  const sessionReads: { sessionID: string }[] = []
  const messageReads: { sessionID: string; type?: string; order?: string; limit?: number }[] = []
  const agentReads: { agentID: string; location?: { directory?: string } }[] = []
  const sourceMessages = [{ type: "user", text: "Related work: ZDL-456" }]
  const created: unknown[] = []
  const removed: { sessionID: string; signal?: AbortSignal }[] = []
  const streams = new Set<{ queue: unknown[]; wake?: () => void; ended: boolean }>()
  let closed = 0
  const publish = (event: unknown) => {
    for (const stream of streams) { stream.queue.push(event); stream.wake?.() }
  }
  const client = {
    event: { subscribe: ({ signal }: { signal: AbortSignal }) => (async function* () {
      const stream = { queue: [] as unknown[], wake: undefined as (() => void) | undefined, ended: false }
      const abort = () => stream.wake?.()
      signal.addEventListener("abort", abort)
      streams.add(stream)
      try {
        yield { type: "server.connected" }
        while (true) {
          signal.throwIfAborted()
          if (stream.queue.length) yield stream.queue.shift()
          else if (stream.ended) return
          else await new Promise<void>((resolve) => { stream.wake = resolve })
        }
      } finally {
        signal.removeEventListener("abort", abort)
        streams.delete(stream)
        closed++
      }
    })() },
    session: {
      get: async (input: { sessionID: string }) => {
        sessionReads.push(input)
        return { id: input.sessionID, title: "RLPR-123 Current task", location: { directory: "/workspace" } }
      },
      create: async (input: unknown) => { created.push(input); return { id: "temporary-generation" } },
      remove: async (input: { sessionID: string }, options?: { signal: AbortSignal }) => {
        removed.push({ ...input, signal: options?.signal })
      },
      shell: async (input: { sessionID: string; command: string }) => {
      const outcome = outcomes.shift() ?? {}
      calls.push(input)
      if (outcome.transportError) throw new Error("Submission failed")
      const shell = { id: `shell-${calls.length}`, command: input.command, status: "running" }
      publish({ type: "session.shell.started", data: { sessionID: "foreign", shell } })
      publish({ type: "session.shell.started", data: { sessionID: input.sessionID, shell } })
      if (outcome.endStream) {
        for (const stream of streams) { stream.ended = true; stream.wake?.() }
        return
      }
      if (outcome.hold) return
      publish({ type: "session.shell.ended", data: {
        sessionID: input.sessionID, shell: { ...shell, status: "exited", exit: outcome.exit ?? 0 },
         output: { output: typeof outcome.output === "function" ? outcome.output(input.command) : outcome.output ?? "", truncated: outcome.truncated ?? false },
      } })
    } },
    message: { list: async (input: { sessionID: string; type?: string; order?: string; limit?: number }) => {
      messageReads.push(input)
      return { data: sourceMessages, cursor: {} }
    } },
    agent: { get: async (input: { agentID: string; location?: { directory?: string } }) => {
      agentReads.push(input)
      return { data: { model: { providerID: "title-provider", id: "title-model", variant: "low" } } }
    } },
    experimental: { generate: { text: async (input: { prompt: string; model?: unknown }) => {
      prompts.push(input)
      return { text: generated }
    } } },
  } as unknown as Pick<OpenCodeClient, "session" | "event" | "experimental" | "message" | "agent">
  return { client, calls, prompts, created, removed, sessionReads, messageReads, agentReads, sourceMessages,
    streams: () => streams.size, closed: () => closed }
}
