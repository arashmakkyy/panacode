import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { PanacodeMemory } from "@opencode/schema/panacode-memory"
import type { Session } from "@opencode/schema/session"
import { SessionTable } from "../session/sql.js"

export const PanacodeMemoryScopeTable = sqliteTable("panacode_memory_scope", {
  id: text().primaryKey(),
  enabled: integer({ mode: "boolean" }).notNull(),
  automatic: text().$type<PanacodeMemory.Automatic>().notNull(),
  epoch: text().notNull(),
  cleared_at: integer().notNull(),
  dream_at: integer().notNull().default(0),
})

export const PanacodeMemoryCursorTable = sqliteTable(
  "panacode_memory_cursor",
  {
    scope: text()
      .notNull()
      .references(() => PanacodeMemoryScopeTable.id, { onDelete: "cascade" }),
    session_id: text()
      .$type<Session.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    lane: text().$type<"legacy" | "v2">().notNull(),
    seq: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.session_id, table.lane] })],
)

export const PanacodeMemoryEntryTable = sqliteTable(
  "panacode_memory_entry",
  {
    scope: text()
      .notNull()
      .references(() => PanacodeMemoryScopeTable.id, { onDelete: "cascade" }),
    id: text().notNull(),
    session_id: text().$type<Session.ID>().notNull(),
    mode: text().$type<PanacodeMemory.Mode>().notNull(),
    text: text().notNull(),
    status: text().$type<PanacodeMemory.Entry["status"]>().notNull(),
    created_at: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.id] }),
    index("panacode_memory_entry_scope_status").on(table.scope, table.status, table.created_at, table.id),
  ],
)
