export * as PanacodeAutomaticInput from "./automatic-input.js"

import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"
import { SessionMessageTable } from "../session/sql.js"
import type { PanacodeAutomationBudget } from "./automation-budget.js"

const sources = ["goal", "panacode-completion"]

export const task = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  messages: ReadonlyArray<SessionMessage.Info>,
) {
  const input = messages.findLast(
    (item) =>
      item.type === "user" ||
      (item.type === "synthetic" &&
        typeof item.metadata?.source === "string" &&
        sources.includes(item.metadata.source)),
  )
  if (input) {
    if (input.type !== "synthetic") return
    return classify(input.metadata?.source, input.metadata?.automaticRunID ?? input.metadata?.goalAutomationRunID)
  }
  if (!messages.some((item) => item.type === "compaction" && item.status === "completed")) return
  // A compacted window may hide the last admitted input without changing who owns its dispatch.
  const row = yield* db
    .get<{ source: string | null; run_id: string | null }>(
      sql`
    SELECT CASE WHEN type = 'synthetic' THEN json_extract(data, '$.metadata.source') END AS source,
      CASE WHEN type = 'synthetic' THEN coalesce(json_extract(data, '$.metadata.automaticRunID'),
        json_extract(data, '$.metadata.goalAutomationRunID')) END AS run_id
    FROM ${SessionMessageTable}
    WHERE session_id = ${sessionID} AND (type = 'user' OR
      (type = 'synthetic' AND json_extract(data, '$.metadata.source') IN (${sql.join(
        sources.map((item) => sql`${item}`),
        sql`, `,
      )})))
    ORDER BY seq DESC LIMIT 1
  `,
    )
    .pipe(Effect.orDie)
  return classify(row?.source, row?.run_id)
})

function classify(source: unknown, runID: unknown): PanacodeAutomationBudget.Task | undefined {
  if (typeof runID !== "string") return
  if (source === "goal") return { label: "Goal continuation", runID }
  if (source === "panacode-completion") return { label: "Session completion continuation", runID }
}
