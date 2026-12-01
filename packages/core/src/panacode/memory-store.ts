export * as PanacodeMemoryStore from "./memory-store.js"

import type { PanacodeMemory } from "@opencode/schema/panacode-memory"
import type { Session } from "@opencode/schema/session"
import { and, asc, desc, eq, gt, inArray, lte, ne, sql } from "drizzle-orm"
import { Clock, Effect } from "effect"
import { createHash } from "node:crypto"
import type { Database } from "../database/database.js"
import { SessionHistory } from "../session/history.js"
import { SessionMessageTable } from "../session/sql.js"
import { PanacodeMemoryCursorTable, PanacodeMemoryEntryTable, PanacodeMemoryScopeTable } from "./memory.sql.js"

const hash = (input: string) => createHash("sha256").update(input).digest("hex")

// The database belongs to the Panacode profile. Include the directory because non-Git locations can share a Project ID.
export const scopeOf = (session: Session.Info) =>
  hash(JSON.stringify([session.projectID, session.location.directory, session.location.workspaceID ?? null]))

const Scope = PanacodeMemoryScopeTable
const Cursor = PanacodeMemoryCursorTable
const Entry = PanacodeMemoryEntryTable
type ScopeRow = typeof Scope.$inferSelect
type Row = typeof Entry.$inferSelect
type Lane = typeof Cursor.$inferSelect.lane
type CaptureMode = Extract<PanacodeMemory.Mode, "flush" | "delta-flush" | "v2-capture">
export type ConsolidationMode = Exclude<PanacodeMemory.Mode, CaptureMode>

const entry = (row: Row): PanacodeMemory.Entry => ({
  id: row.id,
  sessionID: row.session_id,
  mode: row.mode,
  text: row.text,
  status: row.status,
})

export function make(db: Database.Interface["db"]) {
  const scope = (id: string) => db.select().from(Scope).where(eq(Scope.id, id)).get().pipe(Effect.orDie)
  const state = Effect.fnUntraced(function* (id: string) {
    const policy = yield* scope(id)
    const enabled = policy?.enabled === true
    const rows = enabled
      ? yield* db
          .select()
          .from(Entry)
          .where(eq(Entry.scope, id))
          .orderBy(desc(Entry.created_at), asc(Entry.id))
          .limit(128)
          .all()
          .pipe(Effect.orDie)
      : []
    return { enabled, automatic: policy?.automatic ?? ("manual" as const), entries: rows.map(entry) }
  })

  const configure = Effect.fnUntraced(function* (id: string, enabled: boolean, automatic?: PanacodeMemory.Automatic) {
    const epoch = crypto.randomUUID()
    yield* db
      .insert(Scope)
      .values({ id, enabled, epoch, automatic: automatic ?? "manual", cleared_at: 0 })
      .onConflictDoUpdate({
        target: Scope.id,
        set: { enabled, epoch, ...(automatic !== undefined && { automatic }) },
        setWhere:
          automatic === undefined
            ? ne(Scope.enabled, enabled)
            : sql`${Scope.enabled} != ${enabled} OR ${Scope.automatic} != ${automatic}`,
      })
      .pipe(Effect.orDie)
    return yield* state(id)
  })

  const clear = Effect.fnUntraced(function* (id: string) {
    const cleared = yield* Clock.currentTimeMillis
    yield* db
      .transaction((tx) =>
        Effect.gen(function* () {
          const epoch = crypto.randomUUID()
          yield* tx
            .insert(Scope)
            .values({ id, enabled: false, epoch, automatic: "manual", cleared_at: cleared })
            .onConflictDoUpdate({ target: Scope.id, set: { epoch, cleared_at: cleared, dream_at: 0 } })
          yield* tx.delete(Entry).where(eq(Entry.scope, id))
          yield* tx.delete(Cursor).where(eq(Cursor.scope, id))
        }),
      )
      .pipe(Effect.orDie)
    return yield* state(id)
  })

  const active = (id: string) => scope(id).pipe(Effect.map((row) => (row?.enabled ? row : undefined)))
  const cursor = (id: string, sessionID: Session.ID, lane: Lane) =>
    and(eq(Cursor.scope, id), eq(Cursor.session_id, sessionID), eq(Cursor.lane, lane))!

  const window = Effect.fnUntraced(function* (current: ScopeRow, sessionID: Session.ID, mode: CaptureMode) {
    const lane: Lane = mode === "v2-capture" ? "v2" : "legacy"
    const previous = yield* db
      .select({ seq: Cursor.seq })
      .from(Cursor)
      .where(cursor(current.id, sessionID, lane))
      .get()
      .pipe(Effect.orDie)
    if ((mode === "flush" && previous) || (mode === "delta-flush" && !previous)) return
    const moved = yield* db
      .select({ seq: SessionMessageTable.seq })
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "location-switched")))
      .orderBy(desc(SessionMessageTable.seq))
      .limit(1)
      .get()
      .pipe(Effect.orDie)
    const lower = Math.max(previous?.seq ?? 0, moved?.seq ?? 0)
    const rows = yield* db
      .select()
      .from(SessionMessageTable)
      .where(
        and(
          eq(SessionMessageTable.session_id, sessionID),
          gt(SessionMessageTable.seq, lower),
          gt(SessionMessageTable.time_created, current.cleared_at),
          inArray(SessionMessageTable.type, ["user", "assistant"]),
        ),
      )
      .orderBy(asc(SessionMessageTable.seq))
      .limit(80)
      .all()
      .pipe(Effect.orDie)
    const last = rows.findLastIndex(
      (row) => row.type === "assistant" && "completed" in row.data.time && row.data.time.completed !== undefined,
    )
    if (last < 0) return
    const window = yield* SessionHistory.decodeMessageRows(db, rows.slice(0, last + 1))
    const texts = window.map((message) => {
      if (message.type === "user") return message.text.trim().slice(0, 4000)
      if (message.type !== "assistant") return ""
      return message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .trim()
        .slice(0, 4000)
    })
    let size = 0
    const firstOverflow = texts.findIndex((text) => (size += text.length) > 32_000)
    const end =
      firstOverflow < 0
        ? last
        : window.findLastIndex(
            (message, index) =>
              index < firstOverflow && message.type === "assistant" && message.time.completed !== undefined,
          )
    if (end < 0) return
    const messages = texts
      .slice(0, end + 1)
      .flatMap((text, index) => (text ? [{ role: window[index]!.type, text }] : []))
    if (messages.length === 0) return
    const through = rows[end]!.seq
    const user = rows.slice(0, end + 1).findLast((row) => row.type === "user")
    // Restored processing can settle another assistant step for the same admitted user message.
    // V2 captures exchanges, so it must not advance for an assistant-only suffix.
    if (!user && (mode === "v2-capture" || previous === undefined)) return
    const anchor =
      user ??
      (yield* db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "user"),
            gt(SessionMessageTable.seq, moved?.seq ?? 0),
            gt(SessionMessageTable.time_created, current.cleared_at),
            lte(SessionMessageTable.seq, through),
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie))
    return { lane, previous: previous?.seq, through, anchor: anchor?.id, messages }
  })

  const select = (id: string, mode: ConsolidationMode) =>
    db
      .select()
      .from(Entry)
      .where(
        and(
          eq(Entry.scope, id),
          ...(mode === "dream"
            ? [eq(Entry.status, "memory"), inArray(Entry.mode, ["flush", "delta-flush"])]
            : [eq(Entry.status, "observation")]),
        ),
      )
      .orderBy(asc(Entry.created_at), asc(Entry.id))
      .limit(mode === "batch-dream" ? 20 : 16)
      .all()
      .pipe(Effect.orDie)

  const dreamReady = Effect.fnUntraced(function* (current: ScopeRow, mode: ConsolidationMode) {
    const day = 24 * 60 * 60 * 1_000
    const now = yield* Clock.currentTimeMillis
    const counts = yield* db
      .get<{ count: number; oldest: number | null }>(
        sql`
      SELECT ${mode === "dream" ? sql`count(distinct session_id)` : sql`count(*)`} AS count,
        min(created_at) AS oldest FROM ${Entry}
      WHERE scope = ${current.id} AND ${
        mode === "dream" ? sql`status = 'memory' AND mode IN ('flush', 'delta-flush')` : sql`status = 'observation'`
      }
    `,
      )
      .pipe(Effect.orDie)
    if (!counts?.count || counts.oldest === null) return false
    return mode === "dream"
      ? counts.count >= 5 && now - current.dream_at >= day
      : counts.count >= 20 || now - counts.oldest >= day
  })

  const owned = (expected: ScopeRow) =>
    and(eq(Scope.id, expected.id), eq(Scope.epoch, expected.epoch), eq(Scope.enabled, true))

  const write = (
    current: ScopeRow,
    sessionID: Session.ID,
    mode: PanacodeMemory.Mode,
    notes: ReadonlyArray<string>,
    source: { lane: Lane; previous?: number; through: number } | ReadonlyArray<Row>,
  ) =>
    db
      .transaction((tx) =>
        Effect.gen(function* () {
          // Acquire the database write lock while checking the consent epoch. A clear or disable during generation wins.
          const currentOwner = yield* tx
            .update(Scope)
            .set({ epoch: current.epoch })
            .where(owned(current))
            .returning({ id: Scope.id })
          if (currentOwner.length === 0) return
          const created_at = yield* Clock.currentTimeMillis
          if ("lane" in source) {
            const match = cursor(current.id, sessionID, source.lane)
            const previous = yield* tx.select({ seq: Cursor.seq }).from(Cursor).where(match).get()
            if (previous?.seq !== source.previous) return
            yield* tx
              .insert(Cursor)
              .values({
                scope: current.id,
                session_id: sessionID,
                lane: source.lane,
                seq: source.through,
              })
              .onConflictDoUpdate({
                target: [Cursor.scope, Cursor.session_id, Cursor.lane],
                set: { seq: source.through },
              })
          } else {
            const ids = source.map((item) => item.id)
            const enabled = yield* tx
              .select({ id: Entry.id })
              .from(Entry)
              .where(and(eq(Entry.scope, current.id), inArray(Entry.id, ids), ne(Entry.status, "archived")))
              .all()
            if (enabled.length !== ids.length) return
            yield* tx
              .update(Entry)
              .set({ status: "archived" })
              .where(and(eq(Entry.scope, current.id), inArray(Entry.id, ids)))
            if (mode === "dream") yield* tx.update(Scope).set({ dream_at: created_at }).where(owned(current))
          }
          if (notes.length === 0) return []
          const category = "lane" in source ? source.lane : "topic"
          const rows = yield* tx
            .insert(Entry)
            .values(
              notes.map((text) => ({
                scope: current.id,
                id: hash(JSON.stringify([category, text.toLowerCase().replace(/\s+/g, " ")])),
                session_id: sessionID,
                mode,
                text,
                status: mode === "v2-capture" ? ("observation" as const) : ("memory" as const),
                created_at,
              })),
            )
            .onConflictDoNothing()
            .returning()
          return rows.map(entry)
        }),
      )
      .pipe(Effect.orDie)

  const promptMemory = (id: string) =>
    db
      .select({ text: Entry.text })
      .from(Entry)
      .innerJoin(Scope, eq(Entry.scope, Scope.id))
      .where(and(eq(Entry.scope, id), eq(Scope.enabled, true), eq(Entry.status, "memory")))
      .orderBy(desc(Entry.created_at), asc(Entry.id))
      .limit(6)
      .all()
      .pipe(Effect.orDie)

  return { active, state, configure, clear, window, select, write, promptMemory, dreamReady }
}
