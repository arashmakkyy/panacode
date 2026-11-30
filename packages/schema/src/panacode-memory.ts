export * as PanacodeMemory from "./panacode-memory.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { Session } from "./session.js"

export const Mode = Schema.Literals(["flush", "delta-flush", "dream", "batch-dream", "v2-capture", "v2-dream"])
export type Mode = typeof Mode.Type
export const Automatic = Schema.Literals(["manual", "legacy", "v2", "v2-batch"])
export type Automatic = typeof Automatic.Type

export const Entry = Schema.Struct({
  id: Schema.String,
  mode: Mode,
  text: Schema.String,
  sessionID: Session.ID,
  status: Schema.Literals(["observation", "memory", "archived"]),
})
export type Entry = typeof Entry.Type

const Input = Schema.Struct({ sessionID: Session.ID })
const State = Schema.Struct({
  enabled: Schema.Boolean,
  automatic: Automatic,
  entries: Schema.Array(Entry),
})
const Run = Schema.Struct({
  status: Schema.Literals(["applied", "skipped", "rejected"]),
  reason: Schema.String,
  entries: Schema.Array(Entry),
})
export type Run = typeof Run.Type

const standard = Schema.toStandardSchemaV1

export const Definition = Rpc.define({
  id: "experimental.panacode.memory",
  methods: {
    state: { input: standard(Input), output: standard(State) },
    configure: {
      input: standard(
        Schema.Struct({
          ...Input.fields,
          enabled: Schema.Boolean,
          automatic: Schema.optionalKey(Automatic),
        }),
      ),
      output: standard(State),
    },
    clear: { input: standard(Input), output: standard(State) },
    run: {
      input: standard(Schema.Struct({ ...Input.fields, mode: Mode })),
      output: standard(Run),
    },
  },
  events: {},
})
