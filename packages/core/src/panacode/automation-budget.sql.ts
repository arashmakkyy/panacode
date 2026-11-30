import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { PanacodeBudget } from "@opencode/schema/panacode-budget"
import type { Session } from "@opencode/schema/session"
import { SessionTable } from "../session/sql.js"

export const PanacodeBudgetTable = sqliteTable("panacode_budget", {
  session_id: text()
    .$type<Session.ID>()
    .primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  calls: integer(),
  tokens: integer(),
  usd_nanos: integer(),
})

export const PanacodeBudgetAttemptTable = sqliteTable(
  "panacode_budget_attempt",
  {
    id: text().primaryKey(),
    owner_session_id: text()
      .$type<Session.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    // Keep the charge if a child is deleted. Only deletion of the owner removes its ledger.
    session_id: text().$type<Session.ID>().notNull(),
    job_id: text(),
    task: text(),
    task_key: text(),
    kind: text().$type<PanacodeBudget.Kind>().notNull(),
    model: text().notNull(),
    state: text().$type<PanacodeBudget.State>().notNull(),
    tokens_reserved: integer(),
    usd_nanos_reserved: integer(),
    tokens: integer(),
    usd_nanos: integer(),
    process_id: text().notNull(),
    step_pending: integer({ mode: "boolean" }).notNull(),
    time_created: integer().notNull(),
  },
  (table) => [
    index("panacode_budget_attempt_owner").on(table.owner_session_id, table.time_created, table.id),
    index("panacode_budget_attempt_session").on(table.session_id, table.kind, table.state),
  ],
)
