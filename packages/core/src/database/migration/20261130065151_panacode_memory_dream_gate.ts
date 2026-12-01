import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261130065151_panacode_memory_dream_gate",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`panacode_memory_scope\` ADD \`dream_at\` integer DEFAULT 0 NOT NULL;`)
    })
  },
}

export default migration
