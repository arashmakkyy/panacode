import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261130045348_panacode_automation_budget",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`panacode_budget_attempt\` (
          \`id\` text PRIMARY KEY,
          \`owner_session_id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`job_id\` text,
          \`task\` text,
          \`kind\` text NOT NULL,
          \`model\` text NOT NULL,
          \`state\` text NOT NULL,
          \`tokens_reserved\` integer,
          \`usd_nanos_reserved\` integer,
          \`tokens\` integer,
          \`usd_nanos\` integer,
          \`process_id\` text NOT NULL,
          \`step_pending\` integer NOT NULL,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`fk_panacode_budget_attempt_owner_session_id_session_v2_id_fk\` FOREIGN KEY (\`owner_session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`panacode_budget\` (
          \`session_id\` text PRIMARY KEY,
          \`calls\` integer,
          \`tokens\` integer,
          \`usd_nanos\` integer,
          CONSTRAINT \`fk_panacode_budget_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`panacode_budget_attempt_owner\` ON \`panacode_budget_attempt\` (\`owner_session_id\`,\`time_created\`,\`id\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`panacode_budget_attempt_session\` ON \`panacode_budget_attempt\` (\`session_id\`,\`kind\`,\`state\`);`,
      )
    })
  },
}

export default migration
