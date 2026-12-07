import { spawn } from "node:child_process"
import { actionVariables, buildActionArgs, parseActionsJSON } from "./actions.ts"
import type { LocalActionInput } from "./local-action-ipc.ts"

/** Only explicitly local entries from main's own current JSON can launch a Desktop process. */
export async function launchLocalAction(
  input: LocalActionInput,
  configuration: string,
  signal: AbortSignal,
  start: typeof spawn = spawn,
): Promise<void> {
  signal.throwIfAborted()
  if (input.configuration !== configuration) throw new Error("Action settings changed; reopen the menu and retry.")
  const parsed = parseActionsJSON(configuration)
  if (parsed.error) throw new Error(parsed.error)
  if (!Number.isInteger(input.action) || input.action < 0 || input.action >= parsed.actions.length) throw new Error("Invalid local action.")
  const action = parsed.actions[input.action]
  if (!("command" in action) || !action.local) throw new Error("The action is not configured for local execution.")
  const values = actionVariables(input.repository, input.file, input.message, input.description, input.prompt)
  const [command, ...args] = buildActionArgs(action, values)
  await new Promise<void>((resolve, reject) => {
    const child = start(command, args, { cwd: values.repository, detached: true, stdio: "ignore", shell: false })
    child.once("error", (error) => reject(new Error(`Could not start ${action.label}. Check its executable and local repository path.`, { cause: error })))
    child.once("spawn", () => { child.unref(); resolve() })
  })
}
