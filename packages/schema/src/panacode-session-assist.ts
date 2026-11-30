export * as PanacodeSessionAssist from "./panacode-session-assist.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { Session } from "./session.js"

export const Report = Schema.Literals([
  "session-summary",
  "turn-summary",
  "recap",
  "prompt-suggestion",
  "side-question",
])
export type Report = typeof Report.Type
export const Result = Schema.Struct({
  status: Schema.Literals(["ready", "skipped", "rejected"]),
  text: Schema.String,
})
export type Result = typeof Result.Type
export const Classifiers = Schema.Struct({
  permission: Schema.Boolean,
  completion: Schema.Boolean,
})
export type Classifiers = typeof Classifiers.Type

const standard = Schema.toStandardSchemaV1
export const Definition = Rpc.define({
  id: "experimental.panacode.session-assist",
  methods: {
    configure: {
      input: standard(Schema.Struct({ sessionID: Session.ID, ...Classifiers.fields })),
      output: standard(Classifiers),
    },
    report: {
      input: standard(
        Schema.Struct({
          sessionID: Session.ID,
          kind: Report,
          question: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
          automatic: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      output: standard(Result),
    },
  },
  events: {},
})
