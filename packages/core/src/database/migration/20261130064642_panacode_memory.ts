import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261130064642_panacode_memory",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`panacode_memory_cursor\` (
          \`scope\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`lane\` text NOT NULL,
          \`seq\` integer NOT NULL,
          CONSTRAINT \`panacode_memory_cursor_pk\` PRIMARY KEY(\`scope\`, \`session_id\`, \`lane\`),
          CONSTRAINT \`fk_panacode_memory_cursor_scope_panacode_memory_scope_id_fk\` FOREIGN KEY (\`scope\`) REFERENCES \`panacode_memory_scope\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_panacode_memory_cursor_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`panacode_memory_entry\` (
          \`scope\` text NOT NULL,
          \`id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`mode\` text NOT NULL,
          \`text\` text NOT NULL,
          \`status\` text NOT NULL,
          \`created_at\` integer NOT NULL,
          CONSTRAINT \`panacode_memory_entry_pk\` PRIMARY KEY(\`scope\`, \`id\`),
          CONSTRAINT \`fk_panacode_memory_entry_scope_panacode_memory_scope_id_fk\` FOREIGN KEY (\`scope\`) REFERENCES \`panacode_memory_scope\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`panacode_memory_scope\` (
          \`id\` text PRIMARY KEY,
          \`enabled\` integer NOT NULL,
          \`automatic\` text NOT NULL,
          \`epoch\` text NOT NULL,
          \`cleared_at\` integer NOT NULL
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`panacode_memory_entry_scope_status\` ON \`panacode_memory_entry\` (\`scope\`,\`status\`,\`created_at\`,\`id\`);`,
      )
    })
  },
}

export default migration
