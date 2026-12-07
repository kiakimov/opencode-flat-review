import { Schema } from "effect"
import { Ipc } from "@opencode/plugin/gui"

const Input = Schema.Struct({
  action: Schema.Number,
  configuration: Schema.String,
  repository: Schema.String,
  file: Schema.optional(Schema.String),
  message: Schema.String,
  description: Schema.String,
  prompt: Schema.String,
})

export type LocalActionInput = typeof Input.Type

/** Session execution never uses IPC; this explicit opt-in route is only for local:true. */
export const LocalActions = Ipc.define({
  id: "opencode-flat-review.local-actions",
  methods: { run: { input: Input } },
})
