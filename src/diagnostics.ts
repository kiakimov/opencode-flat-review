/** Diagnostics accept metadata only: never pass source, prompts, shell arguments or error messages. */
export type DiagnosticFields = Record<string, string | number | boolean | undefined>
/** Defer statistics and reactive reads until diagnostics actually need a record. */
export type DiagnosticData = DiagnosticFields | (() => DiagnosticFields)
export interface DiagnosticEntry {
  event: string
  fields: Record<string, string | number | boolean>
}

export interface Diagnostics {
  event(operation: string, fields?: DiagnosticData): void
  /** Explicit null observes cleanup independently of its cancelled parent request. */
  run<T>(operation: string, work: (trace: Diagnostics) => Promise<T>, fields?: DiagnosticData, signal?: AbortSignal | null): Promise<T>
  measure<T>(operation: string, work: () => T, fields?: DiagnosticData): T
}

/** Disabled diagnostics add no timers, IPC or changes to request completion. */
export const silentDiagnostics: Diagnostics = {
  event: () => {},
  run: (_operation, work) => work(silentDiagnostics),
  measure: (_operation, work) => work(),
}

function failureFields(error: unknown): DiagnosticFields {
  const cause = error instanceof Error ? error.cause : undefined
  return {
    errorType: error instanceof Error ? error.name : typeof error,
    httpStatus: cause && typeof cause === "object" && "status" in cause && typeof cause.status === "number" ? cause.status : undefined,
  }
}

function diagnosticFields(data?: DiagnosticData): DiagnosticFields {
  try { return (typeof data === "function" ? data() : data) ?? {} }
  catch { return {} }
}

/** Each async operation gets a parent-linked span and one slow-work marker, including requests that ignore abort. */
export function createDiagnostics(
  write: (entry: DiagnosticEntry) => void,
  context: () => DiagnosticFields = () => ({}),
): Diagnostics {
  const snapshot = () => {
    try { return context() }
    catch { return {} }
  }
  const scope = (fixed: DiagnosticFields = {}, inheritedSignal?: AbortSignal | null): Diagnostics => {
    const emit = (event: string, operation: string, fields?: DiagnosticData) => {
      try {
        const values: DiagnosticFields = { ...snapshot(), ...fixed, ...diagnosticFields(fields), operation, timestamp: Date.now() }
        write({ event, fields: Object.fromEntries(Object.entries(values)
          .filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined)
          .map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 1_024) : value])) })
      } catch {
        // A broken diagnostic sink must never break workspace work.
      }
    }
    const trace: Diagnostics = {
      event: (operation, fields) => emit("event", operation, fields),
      run: async (operation, work, fields = {}, signal = inheritedSignal) => {
        const id = crypto.randomUUID()
        const child = scope({ ...snapshot(), ...fixed, ...diagnosticFields(fields), traceID: fixed.traceID ?? id, parentID: fixed.spanID, spanID: id }, signal)
        const started = performance.now()
        child.event(operation, { phase: "start" })
        const aborted = () => child.event(operation, { phase: "abort", elapsedMs: performance.now() - started, ...failureFields(signal?.reason) })
        signal?.addEventListener("abort", aborted, { once: true })
        if (signal?.aborted) aborted()
        const timer = setTimeout(() => child.event(operation, { phase: "slow", elapsedMs: performance.now() - started, aborted: signal?.aborted ?? false }), 5_000)
        try {
          const value = await work(child)
          child.event(operation, { phase: "end", elapsedMs: performance.now() - started, outcome: "success", aborted: signal?.aborted ?? false })
          return value
        } catch (error) {
          child.event(operation, { phase: "end", elapsedMs: performance.now() - started, outcome: signal?.aborted ? "aborted" : "error", ...failureFields(error) })
          throw error
        } finally {
          clearTimeout(timer)
          signal?.removeEventListener("abort", aborted)
        }
      },
      measure: (operation, work, fields) => {
        const started = performance.now()
        try { return work() }
        finally {
          const elapsedMs = performance.now() - started
          if (elapsedMs >= 25) emit("slow.sync", operation, () => ({ ...diagnosticFields(fields), elapsedMs }))
        }
      },
    }
    return trace
  }
  return scope()
}

/** Batch desktop IPC and bound backlog so diagnostics cannot amplify an already overloaded window. */
export function diagnosticWriter(send: (entries: readonly DiagnosticEntry[]) => Promise<void>) {
  const queue: DiagnosticEntry[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let sending = false
  let disposed = false
  let dropped = 0
  const schedule = () => {
    if (disposed || sending || timer || !queue.length) return
    timer = setTimeout(() => {
      timer = undefined
      const entries = queue.splice(0, 100)
      if (dropped) {
        entries.push({ event: "event", fields: { operation: "diagnostics.dropped", count: dropped, timestamp: Date.now() } })
        dropped = 0
      }
      sending = true
      Promise.resolve().then(() => send(entries)).catch(() => {
        // Logging is best-effort; do not retry failed batches or affect the original operation.
      }).finally(() => { sending = false; schedule() })
    }, 250)
  }
  return {
    write(entry: DiagnosticEntry) {
      if (disposed) return
      if (queue.length < 500) queue.push(entry)
      else dropped++
      schedule()
    },
    dispose() {
      disposed = true
      clearTimeout(timer)
      queue.length = 0
    },
  }
}
