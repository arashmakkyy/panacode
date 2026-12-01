import { expect } from "bun:test"
import { OpenCode, type OpenCodeClient } from "@opencode/client"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import path from "node:path"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { inventory } from "../../panacode-catalog/src/inventory"
import { createStore, prepareCatalog } from "../../panacode-catalog/src/store"
import { referenceMirrors } from "../../panacode-catalog/test/reference-mirrors"
import { ServerFetch } from "../src/fetch"

const sourceRoot = process.env.PANACODE_GROK_SOURCE_ROOT
if (!sourceRoot) throw new Error("Set PANACODE_GROK_SOURCE_ROOT to the directory containing pinned checkouts")

const sha256 = (body: string) => createHash("sha256").update(body).digest("hex")

const snapshot = async (client: OpenCodeClient, sessionID: string) => {
  const messages = new Map<string, string>()
  let cursor: string | undefined
  do {
    const page = await client.message.list({ sessionID, type: "skill", limit: 100, cursor })
    for (const item of page.data) {
      if (item.type === "skill") messages.set(item.skill, sha256(item.text))
    }
    cursor = page.cursor.next ?? undefined
  } while (cursor)
  return messages
}

it.live(
  "activates, retrieves and replays all 713 pinned skill IDs through the server and generated client",
  () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("panacode-corpus-session-")).path
      const data = path.join(root, "data")
      const store = createStore(path.join(data, "capabilities"))
      yield* Effect.promise(async () => {
        await prepareCatalog(store, inventory, { mirrorFor: referenceMirrors(sourceRoot) })
        await store.activate("grok-reference", inventory.sources, inventory)
      })

      const clientFor = Effect.fn(function* () {
        const handler = yield* ServerFetch.make(
          {
            app: { version: "test", channel: "test" },
            config: {
              directory: root,
              project: false,
              content: JSON.stringify({ experimental: { panacode_capabilities: true } }),
            },
            database: { path: path.join(root, "sessions.db") },
            models: { fetch: false },
            fs: { filewatcher: false },
          },
          {
            overrides: [
              Global.node.replace(
                Global.layerWith({
                  home: root,
                  config: root,
                  data,
                  state: path.join(root, "state"),
                  bin: path.join(root, "bin"),
                  repos: path.join(root, "repos"),
                  log: path.join(root, "log"),
                  tmp: path.join(root, "tmp"),
                  cache: path.join(root, "cache"),
                }),
              ),
            ],
          },
        )
        return OpenCode.make({
          baseUrl: "http://panacode.local",
          fetch: Object.assign(
            (input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)),
            {
              preconnect: fetch.preconnect,
            },
          ),
        })
      })
      const records = yield* Effect.gen(function* () {
        const client = yield* clientFor()
        return yield* Effect.promise(async () => {
          const location = { directory: root }
          const session = await client.session.create({
            location,
            permissions: [{ action: "skill", resource: "grok-*", effect: "allow" }],
          })
          const byName = Map.groupBy(inventory.skills, (skill) => skill.name)
          const colliding = [...byName.values()].find((matches) => matches.length > 1)
          if (!colliding) throw new Error("Expected at least one duplicate display name")
          const ambiguous = await client.experimental.panacode.search({
            query: colliding[0].name,
            kind: "skill",
            location,
            limit: 100,
          })
          expect(ambiguous.data.entries.map((entry) => entry.id)).toEqual(
            expect.arrayContaining(colliding.map((skill) => skill.id)),
          )
          for (const skill of colliding) {
            const described = await client.experimental.panacode.describe({ id: skill.id, location })
            expect(described.data.source).toEqual({ repository: skill.repository, commit: skill.commit })
          }
          const results = []
          for (const skill of inventory.skills) {
            await client.experimental.session.skill({ sessionID: session.id, id: skill.id, resume: false })
            const hash = createHash("sha256")
            let offset = 0
            while (true) {
              const result = await client.experimental.panacode.resource({
                sessionID: session.id,
                id: skill.id,
                location,
                operation: "read",
                offset,
                limit: 65536,
              })
              if (result.kind !== "read") throw new Error(`Expected pinned bytes for ${skill.id}`)
              hash.update(Buffer.from(result.page.bytes, "base64"))
              if (result.page.done) break
              if (result.page.nextOffset === undefined || result.page.nextOffset <= offset)
                throw new Error(`Invalid resource offset for ${skill.id}`)
              offset = result.page.nextOffset
            }
            const digest = hash.digest("hex")
            expect(digest).toBe(skill.sha256)
            results.push({ id: skill.id, commit: skill.commit, expected: skill.sha256, digest, manual: "allowed" })
          }
          return { sessionID: session.id, results, messages: await snapshot(client, session.id) }
        })
      }).pipe(Effect.scoped)
      expect(records.results).toHaveLength(713)
      expect(records.messages.size).toBe(713)
      const first = inventory.skills[0]
      if (!first) return yield* Effect.die("Missing bundled skills")
      yield* Effect.promise(() =>
        store.activate("grok-reference-upgrade", inventory.sources, {
          ...inventory,
          skills: inventory.skills.map((skill) =>
            skill.id === first.id ? { ...skill, description: "Release-switch fixture" } : skill,
          ),
        }),
      )
      const restarted = yield* clientFor()
      const location = { directory: root }
      expect(
        (yield* Effect.promise(() => restarted.experimental.panacode.describe({ location, id: first.id }))).data
          .description,
      ).toBe("Release-switch fixture")
      expect(yield* Effect.promise(() => snapshot(restarted, records.sessionID))).toEqual(records.messages)
      yield* Effect.promise(() => restarted.experimental.panacode.rollback({ location }))
      expect(
        (yield* Effect.promise(() => restarted.experimental.panacode.describe({ location, id: first.id }))).data
          .description,
      ).toBe(first.description || undefined)
      const report = process.env.PANACODE_GROK_SKILL_REPORT
      if (report) {
        yield* Effect.promise(() =>
          Bun.write(
            report,
            JSON.stringify(
              {
                results: records.results.map((entry) => ({ ...entry, replayDigest: records.messages.get(entry.id) })),
              },
              null,
              2,
            ) + "\n",
          ),
        )
      }
    }),
  600_000,
)
