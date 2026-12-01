import type { PanacodeResearch } from "@opencode/schema/panacode-research"
import type { Session } from "@opencode/schema/session"
import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { SessionTable } from "../session/sql.js"

export const PanacodeResearchTable = sqliteTable(
  "panacode_research",
  {
    scope: text().notNull(),
    session_id: text()
      .$type<Session.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    revision: integer().notNull(),
    process_id: text().notNull(),
    run_id: text().notNull(),
    view: text({ mode: "json" }).$type<PanacodeResearch.State>().notNull(),
    documents: text({ mode: "json" }).$type<Record<string, string>>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.session_id] })],
)
