/** Custom commands are argv templates; separators deliberately have no executable. */
export type CustomAction = { label: string; command: string[]; confirm?: boolean; local?: boolean }
type ActionEntry = CustomAction | { label: "-" }
export type ActionScope = "file" | "repository" | "all"
type ActionVariables = Record<"repository" | "folder" | "path" | "message" | "description" | "prompt", string>

const variableNames = new Set(["repository", "folder", "path", "message", "description", "prompt"])
const variablePattern = /\{([A-Za-z]\w*)\}/g

/** JSON.stringify supplies JSON quoting; shell quoting is applied only when running an action. */
export const defaultActionsJSON = JSON.stringify([
  { label: "Open in IDEA", command: ["idea", "{repository}", "{path}"] },
  { label: "Open in VS Code", command: ["code", "{repository}"] },
  { label: "Open in Sublime Merge", command: ["smerge", "{repository}"] },
  { label: "-" },
  { label: "Commit staged", command: ["git", "commit", "-m", "{message}", "-m", "{description}"] },
  { label: "-" },
  { label: "Delete file", command: ["rm", "--", "{path}"], confirm: true },
], null, 2)

/** Invalid drafts remain editable but cannot supply partially validated commands to a menu. */
export function parseActionsJSON(text: string): { actions: ActionEntry[]; error?: string } {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) throw new Error("Expected an array of action objects.")
    const actions = parsed.map((entry: unknown, index): ActionEntry => {
      const fail = (message: string): never => { throw new Error(`Action ${index + 1}: ${message}`) }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return fail("expected an object.")
      const value = entry as Record<string, unknown>
      if (typeof value.label !== "string" || !value.label.trim()) return fail("label must be a nonempty string.")
      if (Object.keys(value).some((key) => !["label", "command", "confirm", "local"].includes(key))) return fail("unknown property.")
      if (value.label.trim() === "-") {
        if (Object.keys(value).length !== 1) return fail("a separator has only label.")
        return { label: "-" }
      }
      if (!Array.isArray(value.command) || !value.command.length ||
        !value.command.every((argument) => typeof argument === "string" && !argument.includes("\0")) ||
        !value.command[0].trim()) return fail("command must be a nonempty string array with an executable.")
      if (value.confirm !== undefined && typeof value.confirm !== "boolean") return fail("confirm must be boolean.")
      if (value.local !== undefined && typeof value.local !== "boolean") return fail("local must be boolean.")
      for (const argument of value.command as string[]) {
        for (const match of argument.matchAll(variablePattern)) {
          if (!variableNames.has(match[1])) return fail(`unknown variable {${match[1]}}.`)
        }
      }
      return { label: value.label.trim(), command: value.command as string[],
        confirm: value.confirm as boolean | undefined, local: value.local as boolean | undefined }
    })
    return { actions }
  } catch (error) {
    return { actions: [], error: error instanceof Error ? error.message : String(error) }
  }
}

export function usesVariable(action: CustomAction, variable: keyof ActionVariables): boolean {
  return action.command.some((argument) => argument.includes(`{${variable}}`))
}

/** Filtering retains authored section breaks without leading, trailing or duplicate separators. */
export function actionsForScope(actions: readonly ActionEntry[], scope: ActionScope): ActionEntry[] {
  const result: ActionEntry[] = []
  for (const action of actions) {
    if (!("command" in action)) {
      if (result.length && "command" in result[result.length - 1]) result.push(action)
    } else if (scope === "all" || usesVariable(action, "path") === (scope === "file")) result.push(action)
  }
  if (result.length && !("command" in result[result.length - 1])) result.pop()
  return result
}

/** Every argument is a POSIX-shell literal, including quotes/newlines supplied by file paths or text fields. */
function quoteShell(value: string): string {
  if (value.includes("\0")) throw new Error("NUL is not allowed in a shell argument.")
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function shellCommand(repository: string, args: readonly string[]): string {
  if (!repository.startsWith("/") || !args[0]?.trim()) throw new Error("A repository and executable are required.")
  return `cd -- ${quoteShell(repository)} && ${args.map(quoteShell).join(" ")}`
}

/** Local and session execution share identical substitution and required-message validation. */
export function buildActionArgs(action: CustomAction, values: ActionVariables): string[] {
  if (usesVariable(action, "message") && !values.message.trim()) throw new Error("Message is required for this action.")
  if (usesVariable(action, "prompt") && !values.prompt.trim()) throw new Error("Prompt is required for this action.")
  if (usesVariable(action, "path") && !values.path) throw new Error("This action requires a file.")
  const args = action.command.map((argument) => argument.replace(variablePattern,
    (_match, variable: string) => values[variable as keyof ActionVariables]))
  if (!args[0]?.trim()) throw new Error("The action executable cannot be empty.")
  if (args.some((argument) => argument.includes("\0"))) throw new Error("NUL is not allowed in an action argument.")
  return args
}

export function buildActionCommand(action: CustomAction, values: ActionVariables): string {
  return shellCommand(values.repository, buildActionArgs(action, values))
}

/** Repository menus have no file context; their folder is the repository itself. */
export function actionVariables(repository: string, file: string | undefined, message: string, description: string, prompt = ""): ActionVariables {
  const root = repository.replace(/\/+$/, "") || "/"
  if (!repository.startsWith("/") || root.includes("\0") || root.split("/").some((part) => part === ".." || part === ".")) {
    throw new Error("Invalid repository path.")
  }
  if (file !== undefined && (!file.startsWith(root === "/" ? "/" : `${root}/`) || file === root ||
    file.includes("\0") || file.split("/").some((part) => part === ".." || part === "."))) {
    throw new Error("The action file must belong to the selected repository.")
  }
  return { repository: root, path: file ?? "", folder: file ? file.slice(0, file.lastIndexOf("/")) || "/" : root, message, description, prompt }
}
