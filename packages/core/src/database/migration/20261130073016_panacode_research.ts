import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261130073016_panacode_research",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`panacode_research\` (
          \`scope\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`revision\` integer NOT NULL,
          \`process_id\` text NOT NULL,
          \`run_id\` text NOT NULL,
          \`view\` text NOT NULL,
          \`documents\` text NOT NULL,
          CONSTRAINT \`panacode_research_pk\` PRIMARY KEY(\`scope\`, \`session_id\`),
          CONSTRAINT \`fk_panacode_research_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
}

export default migration
