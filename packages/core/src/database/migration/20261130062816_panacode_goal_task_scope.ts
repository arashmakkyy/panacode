import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261130062816_panacode_goal_task_scope",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`panacode_budget_attempt\` ADD \`task_key\` text;`)
    })
  },
}

export default migration
