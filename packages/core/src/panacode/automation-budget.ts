export * as PanacodeAutomationBudget from "./automation-budget.js"

import type { Usage } from "@opencode/ai/effect"
import { PanacodeBudget } from "@opencode/schema/panacode-budget"
import type { Session } from "@opencode/schema/session"
import { and, desc, eq, isNotNull, or, sql } from "drizzle-orm"
import { Clock, Data, Effect } from "effect"
import type { Database } from "../database/database.js"
import type { SessionRunnerModel } from "../session/runner/model.js"
import { SessionUsage } from "../session/usage.js"
import { PanacodeBudgetAttemptTable, PanacodeBudgetTable } from "./automation-budget.sql.js"

type Attempt = typeof PanacodeBudgetAttemptTable.$inferSelect

export class Rejected extends Data.TaggedError("PanacodeAutomationBudget.Rejected")<{
  readonly message: string
}> {}

export type Task = { readonly label: string; readonly runID: string; readonly jobID?: string }

interface Work {
  readonly sessionID: Session.ID
  readonly kind: PanacodeBudget.Kind
  readonly task?: Task
  readonly model: SessionRunnerModel.Resolved
  readonly maxTokens?: number
}

const processID = crypto.randomUUID()

const finiteCount = (value: number | undefined): value is number =>
  value !== undefined && Number.isSafeInteger(value) && value >= 0

const nanos = (usd: number) => {
  if (!Number.isFinite(usd) || usd < 0) return undefined
  const value = Math.ceil(usd * PanacodeBudget.USD_SCALE)
  return finiteCount(value) ? value : undefined
}

const dollars = (value: number | null | undefined) => (value == null ? undefined : value / PanacodeBudget.USD_SCALE)

export const hasLimits = (limits: PanacodeBudget.Limits) =>
  limits.calls !== undefined || limits.tokens !== undefined || limits.usd !== undefined

function ancestry(sessionID: Session.ID) {
  return sql`WITH RECURSIVE lineage(id, parent_id) AS (
    SELECT id, parent_id FROM session_v2 WHERE id = ${sessionID}
    UNION
    SELECT session_v2.id, session_v2.parent_id FROM session_v2 JOIN lineage ON session_v2.id = lineage.parent_id
  ), owner AS (SELECT id FROM lineage WHERE parent_id IS NULL)`
}

// One definition serves both admission and reporting. Unknown charges retain their upper bound until reconciled.
const charges = sql`SELECT
  COUNT(*) FILTER (WHERE state IN ('settled', 'uncertain', 'interrupted')) AS calls_spent,
  COUNT(*) FILTER (WHERE state IN ('reserved', 'dispatched')) AS calls_held,
  COALESCE(SUM(tokens), 0) AS tokens_spent,
  COALESCE(SUM(usd_nanos), 0) AS usd_spent,
  COALESCE(SUM(tokens_reserved) FILTER (WHERE tokens IS NULL), 0) AS tokens_held,
  COALESCE(SUM(usd_nanos_reserved) FILTER (WHERE usd_nanos IS NULL), 0) AS usd_held,
  COUNT(*) FILTER (WHERE tokens IS NULL AND state IN ('settled', 'uncertain', 'interrupted')) AS unknown_tokens,
  COUNT(*) FILTER (WHERE usd_nanos IS NULL AND state IN ('settled', 'uncertain', 'interrupted')) AS unknown_usd,
  COUNT(*) FILTER (WHERE tokens IS NULL AND tokens_reserved IS NULL) AS unbounded_tokens,
  COUNT(*) FILTER (WHERE usd_nanos IS NULL AND usd_nanos_reserved IS NULL) AS unbounded_usd
  FROM panacode_budget_attempt
  WHERE owner_session_id = (SELECT id FROM owner) AND state <> 'cancelled'`

interface Charges {
  calls_spent: number
  calls_held: number
  tokens_spent: number
  usd_spent: number
  tokens_held: number
  usd_held: number
  unknown_tokens: number
  unknown_usd: number
}

function bounds(work: Work) {
  const input = work.model.limit.input ?? work.model.limit.context
  const output = Math.min(work.model.limit.output, work.maxTokens ?? work.model.limit.output)
  const rates = work.model.cost
  const priced =
    rates.some((rate) => rate.tier === undefined) &&
    rates.every((rate) =>
      [rate.input, rate.output, rate.cache.read, rate.cache.write].every((rate) => Number.isFinite(rate) && rate >= 0),
    )
  // The prompt estimate is useful for sizing context, but is not a billing upper bound.
  if (!finiteCount(input) || input === 0 || !finiteCount(output) || output === 0)
    return { tokens: undefined, usd: undefined, priced }
  const usd = priced
    ? nanos(
        Math.max(
          ...rates.map(
            (rate) =>
              (input * Math.max(rate.input, rate.cache.read, rate.cache.write) + output * rate.output) / 1_000_000,
          ),
        ),
      )
    : undefined
  return { tokens: finiteCount(input + output) ? input + output : undefined, usd, priced }
}

function actual(usage: Usage | undefined, model: Work["model"], priced: boolean) {
  if (!usage) return {}
  const tokens = finiteCount(usage.totalTokens)
    ? usage.totalTokens
    : finiteCount(usage.inputTokens) && finiteCount(usage.outputTokens)
      ? usage.inputTokens + usage.outputTokens
      : undefined
  const recorded = SessionUsage.record(usage, model.cost)
  // Untiered pricing is a fallback only when the provider reported both sides of usage. Missing fields
  // must not convert an unknown charge into a free request.
  const complete =
    finiteCount(usage.outputTokens) &&
    finiteCount(usage.inputTokens) &&
    recorded.tokens.input + recorded.tokens.cache.read + recorded.tokens.cache.write === usage.inputTokens
  return {
    tokens: finiteCount(tokens) ? tokens : undefined,
    usd: usage.cost === undefined ? (priced && complete ? nanos(recorded.cost) : undefined) : nanos(usage.cost),
  }
}

function row(attempt: Attempt): PanacodeBudget.Attempt {
  return {
    id: attempt.id,
    sessionID: attempt.session_id,
    jobID: attempt.job_id ?? undefined,
    task: attempt.task ?? undefined,
    kind: attempt.kind,
    model: attempt.model,
    state: attempt.state,
    tokensReserved: attempt.tokens_reserved ?? undefined,
    usdReserved: dollars(attempt.usd_nanos_reserved),
    tokens: attempt.tokens ?? undefined,
    usd: dollars(attempt.usd_nanos),
    timeCreated: attempt.time_created,
  }
}

export const rejection = (error: Rejected) => ({ type: "panacode.automation-budget", message: error.message })

export function make(db: Database.Interface["db"]) {
  const owner = (sessionID: Session.ID) =>
    db.get<{ id: Session.ID }>(sql`${ancestry(sessionID)} SELECT id FROM owner`).pipe(Effect.orDie)
  const view = Effect.fnUntraced(function* (sessionID: Session.ID, offset = 0) {
    const root = yield* owner(sessionID)
    if (!root) return yield* new Rejected({ message: "The budget owner could not be found" })
    const pageSize = 50
    return yield* db
      .transaction((tx) =>
        Effect.gen(function* () {
          const [limit] = yield* tx
            .select()
            .from(PanacodeBudgetTable)
            .where(eq(PanacodeBudgetTable.session_id, root.id))
          const usage = (yield* tx.get<Charges>(sql`${ancestry(root.id)} ${charges}`))!
          const attempts = yield* tx
            .select()
            .from(PanacodeBudgetAttemptTable)
            .where(eq(PanacodeBudgetAttemptTable.owner_session_id, root.id))
            .orderBy(desc(PanacodeBudgetAttemptTable.time_created), desc(PanacodeBudgetAttemptTable.id))
            .limit(pageSize + 1)
            .offset(offset)
          return {
            ownerSessionID: root.id,
            limits: {
              calls: limit?.calls ?? undefined,
              tokens: limit?.tokens ?? undefined,
              usd: dollars(limit?.usd_nanos),
            },
            spent: {
              calls: usage.calls_spent,
              tokens: usage.tokens_spent,
              usd: usage.usd_spent / PanacodeBudget.USD_SCALE,
            },
            held: {
              calls: usage.calls_held,
              tokens: usage.tokens_held,
              usd: usage.usd_held / PanacodeBudget.USD_SCALE,
            },
            unknownTokens: usage.unknown_tokens,
            unknownUSD: usage.unknown_usd,
            attempts: attempts.slice(0, pageSize).map(row),
            nextOffset: attempts.length > pageSize ? offset + pageSize : undefined,
          } satisfies PanacodeBudget.View
        }),
      )
      .pipe(Effect.orDie)
  })

  const configure = Effect.fnUntraced(function* (sessionID: Session.ID, limits: PanacodeBudget.Limits) {
    const root = yield* owner(sessionID)
    if (!root || root.id !== sessionID)
      return yield* new Rejected({ message: "Set automation limits from the budget owner session" })
    if (!hasLimits(limits)) {
      yield* db.delete(PanacodeBudgetTable).where(eq(PanacodeBudgetTable.session_id, root.id)).pipe(Effect.orDie)
      return yield* view(sessionID)
    }
    if (
      limits.usd !== undefined &&
      Math.round(limits.usd * PanacodeBudget.USD_SCALE) / PanacodeBudget.USD_SCALE !== limits.usd
    )
      return yield* new Rejected({ message: "Use at most nine decimal places for the USD limit" })
    const amounts = {
      calls: limits.calls ?? null,
      tokens: limits.tokens ?? null,
      usd_nanos: limits.usd === undefined ? null : Math.round(limits.usd * PanacodeBudget.USD_SCALE),
    }
    yield* db
      .insert(PanacodeBudgetTable)
      .values({ session_id: root.id, ...amounts })
      .onConflictDoUpdate({ target: PanacodeBudgetTable.session_id, set: amounts })
      .pipe(Effect.orDie)
    return yield* view(sessionID)
  })

  const reserve = Effect.fnUntraced(function* (work: Work) {
    const bound = bounds(work)
    const id = crypto.randomUUID()
    const time = yield* Clock.currentTimeMillis
    const model = work.model.ref.providerID + "/" + work.model.ref.id
    // An INSERT/SELECT takes the write lock before reading the ledger. This is atomic across Locations, fibers,
    // and connections to the same SQLite database, including concurrent limit changes.
    const entry = yield* db
      .get<{ id: string }>(
        sql`
      ${ancestry(work.sessionID)}, usage AS (${charges}), job_info AS (
        SELECT id, title FROM job WHERE child_session_id = ${work.sessionID} ORDER BY time_created DESC LIMIT 1
      )
      INSERT INTO panacode_budget_attempt
        (id, owner_session_id, session_id, job_id, task, task_key, kind, model, state, tokens_reserved,
          usd_nanos_reserved, step_pending, process_id, time_created)
      SELECT ${id}, owner.id, ${work.sessionID}, COALESCE(${work.task?.jobID ?? null}, job_info.id), COALESCE(${work.task?.label ?? null}, job_info.title, CASE WHEN ${work.kind} = 'subagent' THEN (SELECT title FROM session_v2 WHERE id = ${work.sessionID}) END), ${work.task?.runID ?? null}, ${work.kind}, ${model}, 'reserved',
        ${bound.tokens ?? null}, ${bound.usd ?? null}, 0, ${processID}, ${time}
      FROM owner JOIN panacode_budget AS budget ON budget.session_id = owner.id
        CROSS JOIN usage LEFT JOIN job_info ON 1 = 1
      WHERE NOT EXISTS (
        SELECT 1 FROM panacode_budget_attempt
        WHERE session_id = ${work.sessionID} AND kind = ${work.kind}
          AND task_key IS ${work.task?.runID ?? null}
          AND (state = 'interrupted' OR (process_id <> ${processID} AND (state = 'dispatched' OR step_pending = 1)))
      )
      AND (budget.calls IS NULL OR calls_spent + calls_held < budget.calls)
      AND (budget.tokens IS NULL OR (unbounded_tokens = 0
        AND ${bound.tokens ?? null} <= budget.tokens - tokens_spent - tokens_held))
      AND (budget.usd_nanos IS NULL OR (unbounded_usd = 0
        AND ${bound.usd ?? null} <= budget.usd_nanos - usd_spent - usd_held))
      RETURNING id
    `,
      )
      .pipe(Effect.orDie)
    if (entry) return entry.id

    const status = yield* db
      .get<{ configured: number; usd: number | null; tokens: number | null; interrupted: number }>(
        sql`${ancestry(work.sessionID)}
        SELECT budget.session_id IS NOT NULL AS configured, budget.usd_nanos AS usd, budget.tokens,
          EXISTS (SELECT 1 FROM panacode_budget_attempt
            WHERE session_id = ${work.sessionID} AND kind = ${work.kind}
          AND task_key IS ${work.task?.runID ?? null}
          AND (state = 'interrupted' OR (process_id <> ${processID} AND (state = 'dispatched' OR step_pending = 1)))) AS interrupted
        FROM owner LEFT JOIN panacode_budget AS budget ON budget.session_id = owner.id`,
      )
      .pipe(Effect.orDie)
    return yield* new Rejected({
      message: status?.interrupted
        ? "A server restart interrupted a previous dispatch. Its charge is retained. Start a new task to continue."
        : !status?.configured
          ? "Set an automation budget on the owner session before running this task."
          : status.usd != null && bound.usd === undefined
            ? "This model has no reliable maximum USD cost."
            : status.tokens != null && bound.tokens === undefined
              ? "This model has no reliable token limit."
              : "The owner session has insufficient automation budget.",
    })
  })

  const setState = (id: string, from: PanacodeBudget.State, state: PanacodeBudget.State) =>
    db
      .update(PanacodeBudgetAttemptTable)
      .set({ state })
      .where(and(eq(PanacodeBudgetAttemptTable.id, id), eq(PanacodeBudgetAttemptTable.state, from)))
      .returning({ id: PanacodeBudgetAttemptTable.id })
      .pipe(Effect.orDie)

  const acknowledge = (id: string) =>
    db
      .update(PanacodeBudgetAttemptTable)
      .set({ step_pending: false })
      .where(eq(PanacodeBudgetAttemptTable.id, id))
      .pipe(Effect.orDie, Effect.asVoid)

  const meter = <A, E, R>(
    work: Work,
    run: Effect.Effect<A, E, R>,
    usage: () => Usage | undefined,
    options?: { readonly stepPending?: boolean; readonly shutdown?: () => boolean },
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const id = yield* reserve(work)
        // Leave a cancellation boundary while the reservation is still fully refundable.
        const ready = yield* Effect.yieldNow.pipe(Effect.interruptible, Effect.exit)
        if (ready._tag === "Failure") {
          yield* setState(id, "reserved", "cancelled")
          return yield* Effect.failCause(ready.cause)
        }
        const dispatched = yield* setState(id, "reserved", "dispatched")
        if (dispatched.length === 0)
          return yield* new Rejected({ message: "The reservation was cancelled before dispatch." })
        const outcome = yield* restore(run).pipe(Effect.exit)
        const observed = actual(usage(), work.model, bounds(work).priced)
        const state = options?.shutdown?.()
          ? "interrupted"
          : observed.tokens === undefined && observed.usd === undefined
            ? "uncertain"
            : "settled"
        yield* db
          .update(PanacodeBudgetAttemptTable)
          .set({
            state,
            tokens: observed.tokens ?? null,
            usd_nanos: observed.usd ?? null,
            step_pending: options?.stepPending ?? false,
          })
          .where(eq(PanacodeBudgetAttemptTable.id, id))
          .pipe(Effect.orDie)
        return { id, outcome }
      }),
    )

  const completeExecution = (sessionID: Session.ID) =>
    db
      .update(PanacodeBudgetAttemptTable)
      .set({ step_pending: false })
      .where(
        and(
          eq(PanacodeBudgetAttemptTable.session_id, sessionID),
          or(eq(PanacodeBudgetAttemptTable.kind, "subagent"), isNotNull(PanacodeBudgetAttemptTable.task_key)),
          eq(PanacodeBudgetAttemptTable.step_pending, true),
        ),
      )
      .pipe(Effect.orDie, Effect.asVoid)

  const recover = (active: ReadonlySet<Session.ID>) =>
    db
      .transaction((tx) =>
        Effect.gen(function* () {
          const entries = yield* tx
            .select({
              id: PanacodeBudgetAttemptTable.id,
              sessionID: PanacodeBudgetAttemptTable.session_id,
              state: PanacodeBudgetAttemptTable.state,
            })
            .from(PanacodeBudgetAttemptTable)
            .where(sql`process_id <> ${processID} AND (state IN ('reserved', 'dispatched') OR step_pending = 1)`)
          yield* Effect.forEach(
            entries.filter((entry) => !active.has(entry.sessionID)),
            (entry) =>
              tx
                .update(PanacodeBudgetAttemptTable)
                .set({ state: entry.state === "reserved" ? "cancelled" : "interrupted", step_pending: false })
                .where(eq(PanacodeBudgetAttemptTable.id, entry.id)),
            { discard: true },
          )
        }),
      )
      .pipe(Effect.orDie)

  return { view, configure, reserve, meter, acknowledge, completeExecution, recover }
}
