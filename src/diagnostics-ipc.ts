import { Schema } from "effect"
import { Ipc } from "@opencode/plugin/gui"

/** Only flat metadata crosses into the desktop's persistent log, never application payloads. */
export const DiagnosticLog = Ipc.define({
  id: "opencode-flat-review.diagnostics",
  methods: {
    write: { input: Schema.Array(Schema.Struct({
      event: Schema.String,
      fields: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
    })) },
  },
})
