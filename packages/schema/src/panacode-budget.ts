export * as PanacodeBudget from "./panacode-budget.js"

import { Schema } from "effect"
import { optional } from "./schema.js"
import { Session } from "./session.js"

export const USD_SCALE = 1_000_000_000

export const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
export const USD = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER / USD_SCALE }))

export const Limits = Schema.Struct({
  calls: Count.pipe(optional),
  tokens: Count.pipe(optional),
  usd: USD.pipe(optional),
})
export type Limits = typeof Limits.Type

const Usage = Schema.Struct({
  calls: Count,
  tokens: Count,
  usd: USD,
})

export const Kind = Schema.Literals(["subagent", "title", "compaction", "generation"])
export type Kind = typeof Kind.Type

export const State = Schema.Literals(["reserved", "dispatched", "settled", "cancelled", "uncertain", "interrupted"])
export type State = typeof State.Type

export const Attempt = Schema.Struct({
  id: Schema.String,
  sessionID: Session.ID,
  jobID: Schema.String.pipe(optional),
  task: Schema.String.pipe(optional),
  kind: Kind,
  model: Schema.String,
  state: State,
  tokensReserved: Count.pipe(optional),
  usdReserved: USD.pipe(optional),
  tokens: Count.pipe(optional),
  usd: USD.pipe(optional),
  timeCreated: Count,
})
export type Attempt = typeof Attempt.Type

export const View = Schema.Struct({
  ownerSessionID: Session.ID,
  limits: Limits,
  spent: Usage,
  held: Usage,
  unknownTokens: Count,
  unknownUSD: Count,
  attempts: Schema.Array(Attempt),
  nextOffset: Count.pipe(optional),
})
export type View = typeof View.Type
