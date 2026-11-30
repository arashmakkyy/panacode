export * as PanacodeResearch from "./panacode-research.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { Session } from "./session.js"

export const Phase = Schema.Literals(["planner", "investigator", "verifier", "synthesis"])
export type Phase = typeof Phase.Type
export const Source = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  status: Schema.Literals(["pending", "read", "unavailable", "denied"]),
  digest: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
})
export type Source = typeof Source.Type
export const Evidence = Schema.Struct({
  sourceID: Schema.String,
  quote: Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(800)),
})
export const Finding = Schema.Struct({
  id: Schema.String,
  claim: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  status: Schema.Literals(["candidate", "supported", "conflict", "unsupported"]),
  evidence: Schema.Array(Evidence).check(Schema.isMaxLength(8)),
})
export type Finding = typeof Finding.Type
export const State = Schema.Struct({
  id: Schema.String,
  sessionID: Session.ID,
  objective: Schema.String,
  status: Schema.Literals(["running", "paused", "partial", "complete"]),
  phase: Phase,
  detail: Schema.optionalKey(Schema.String),
  questions: Schema.Array(Schema.String),
  sources: Schema.Array(Source),
  findings: Schema.Array(Finding),
  jobs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      phase: Phase,
      status: Schema.Literals(["running", "complete", "stopped"]),
    }),
  ),
  report: Schema.optionalKey(Schema.String),
})
export type State = typeof State.Type

const Input = Schema.Struct({ sessionID: Session.ID })
const standard = Schema.toStandardSchemaV1
export const Definition = Rpc.define({
  id: "experimental.panacode.research",
  methods: {
    state: { input: standard(Input), output: standard(Schema.NullOr(State)) },
    start: {
      input: standard(
        Schema.Struct({
          ...Input.fields,
          objective: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
          sources: Schema.optionalKey(
            Schema.Array(Schema.String.check(Schema.isMaxLength(2048))).check(Schema.isMaxLength(8)),
          ),
        }),
      ),
      output: standard(Schema.NullOr(State)),
    },
    pause: { input: standard(Input), output: standard(Schema.NullOr(State)) },
    cancel: { input: standard(Input), output: standard(Schema.NullOr(State)) },
    resume: { input: standard(Input), output: standard(Schema.NullOr(State)) },
  },
  events: { changed: { schema: standard(State) } },
})
