import { expect } from "bun:test"
import { OpenCode, watchPanacodeCapability } from "@opencode/client"
import { Location } from "@opencode/schema/location"
import { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { Global } from "@opencode/util/global"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Effect, Fiber, Schedule, Schema } from "effect"
import { createHash } from "node:crypto"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { inventory } from "../../panacode-catalog/src/inventory"
import { createStore, prepareCatalog } from "../../panacode-catalog/src/store"
import { referenceMirrors } from "../../panacode-catalog/test/reference-mirrors"
import { ServerFetch } from "../src/fetch"

const liveMcp = process.env.PANACODE_GROK_LIVE_MCP === "1"

it.live(
  "serves the cold Panacode catalog and keeps ordinary skill routes available with either flag value",
  () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("panacode-capability-api-")))
      const data = path.join(directory.path, "panacode-data")
      for (const enabled of [false, true]) {
        const handler = yield* ServerFetch.make(
          {
            // Start with an unprepared catalog and let the test choose when to prepare it.
            app: { version: "test", channel: "local" },
            database: { path: ":memory:" },
            config: {
              directory: directory.path,
              project: false,
              content: JSON.stringify({
                experimental: { panacode_capabilities: enabled },
                policies: [{ action: "mcp.use", resource: "panacode.grok.vercel.*", effect: "deny" }],
              }),
            },
            models: { fetch: false },
            fs: { filewatcher: false },
          },
          {
            overrides: [
              ...(liveMcp ? [LayerNodePlatform.httpFetch.replace(LayerNodePlatform.fetchLayer(fetch))] : []),
              Global.node.replace(
                Global.layerWith({
                  home: directory.path,
                  config: directory.path,
                  data,
                  state: path.join(directory.path, "panacode-state"),
                  bin: path.join(directory.path, "panacode-bin"),
                  repos: path.join(directory.path, "panacode-repos"),
                  log: path.join(directory.path, "panacode-log"),
                  tmp: path.join(directory.path, "panacode-tmp"),
                  cache: path.join(directory.path, "panacode-cache"),
                }),
              ),
            ],
          },
        )
        const request = (route: string, body?: Record<string, unknown>) =>
          Effect.promise(() =>
            handler(
              new Request(`http://panacode.local${route}`, {
                method: body ? "POST" : "GET",
                body: body ? JSON.stringify(body) : undefined,
                headers: {
                  "x-opencode-directory": encodeURIComponent(directory.path),
                  "content-type": "application/json",
                },
              }),
            ),
          )
        const list = yield* request("/api/experimental/panacode/list?kind=skill&limit=2")
        expect(list.status).toBe(enabled ? 200 : 404)
        expect((yield* request("/api/skill")).status).toBe(200)
        if (!enabled) continue

        const page = Schema.decodeUnknownSync(Location.response(PanacodeCapability.Page))(
          yield* Effect.promise(() => list.json()),
        ).data
        expect(page.total).toBe(713)
        expect(page.entries).toHaveLength(2)
        expect(page.nextCursor).toBe("2")
        expect(page.entries[0]).not.toHaveProperty("content")
        const id = page.entries[0]?.id
        expect(id).toMatch(/^grok-/)
        const details = yield* request(`/api/experimental/panacode/describe?id=${id}`)
        expect(details.status).toBe(200)
        const entry = Schema.decodeUnknownSync(Location.response(PanacodeCapability.Entry))(
          yield* Effect.promise(() => details.json()),
        ).data
        expect(entry.id).toBe(id)
        expect(entry.source.commit).toMatch(/^[0-9a-f]{40}$/)
        const search = yield* request(`/api/experimental/panacode/search?query=${id}`)
        expect(search.status).toBe(200)
        expect(
          Schema.decodeUnknownSync(Location.response(PanacodeCapability.Page))(
            yield* Effect.promise(() => search.json()),
          ).data.total,
        ).toBe(1)
        expect((yield* request("/api/experimental/panacode/describe?id=missing")).status).toBe(404)
        expect((yield* request("/api/experimental/panacode/list?limit=0")).status).toBe(400)
        const plugins = yield* request("/api/experimental/panacode/list?kind=plugin&limit=2")
        expect(plugins.status).toBe(200)
        expect(
          Schema.decodeUnknownSync(Location.response(PanacodeCapability.Page))(
            yield* Effect.promise(() => plugins.json()),
          ).data.total,
        ).toBe(36)
        const status = yield* request("/api/experimental/panacode/status")
        expect(status.status).toBe(200)
        expect(
          Schema.decodeUnknownSync(Location.response(PanacodeCapability.Status))(
            yield* Effect.promise(() => status.json()),
          ).data.preparedSources,
        ).toBe(0)
        expect((yield* request("/api/experimental/panacode/enable", { id })).status).toBe(409)
        expect((yield* request("/api/experimental/panacode/disable", { id })).status).toBe(200)
        expect((yield* request("/api/experimental/panacode/prepare", { id: "missing" })).status).toBe(404)
        expect((yield* request("/api/experimental/panacode/rollback", {})).status).toBe(409)

        const client = OpenCode.make({
          baseUrl: "http://panacode.local",
          fetch: Object.assign(
            (input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)),
            {
              preconnect: fetch.preconnect,
            },
          ),
        })
        const localized = yield* Effect.promise(() =>
          client.experimental.panacode.search({
            query: "ساخت هشدار و مديريت اعلان‌ها",
            kind: "skill",
            limit: 10,
            location: { directory: directory.path },
          }),
        )
        expect(localized.data.entries.some((item) => item.name === "axiom-alerting")).toBe(true)
        const updates = watchPanacodeCapability(client, {
          id,
          location: { directory: directory.path },
        })
        yield* Effect.addFinalizer(() => Effect.promise(() => updates.return(undefined)))
        expect((yield* Effect.promise(() => updates.next())).value).toMatchObject({
          id,
          prepared: false,
          enabled: false,
        })
        expect((yield* request("/api/experimental/panacode/disable", { id })).status).toBe(200)
        expect((yield* Effect.promise(() => updates.next())).value).toMatchObject({
          id,
          prepared: false,
          enabled: false,
        })
        yield* Effect.promise(() => updates.return(undefined))

        if (process.env.PANACODE_GROK_LIVE_PREPARE === "1") {
          const plugin = "grok-plugin-axiom"
          const skill = "grok-bb86990ec5b38d3129b866f0"
          const create = (effect: "allow" | "ask" | "deny") =>
            request("/api/session", {
              title: "Pinned capability activation",
              location: { directory: directory.path },
              permissions: [{ action: "skill", resource: skill, effect }],
            }).pipe(
              Effect.flatMap((response) =>
                Effect.promise(async () => {
                  const value = await response.json()
                  expect(response.status).toBe(200)
                  const session = Schema.decodeUnknownSync(
                    Schema.Struct({ data: Schema.Struct({ id: Schema.String }) }),
                  )(value).data
                  expect(session.id).toMatch(/^ses_/)
                  return session.id
                }),
              ),
            )
          const allowed = yield* create("allow")
          const denied = yield* create("deny")
          const activateSkill = (session: string) =>
            request(`/api/experimental/session/${session}/skill`, { id: skill, resume: false })
          const mention = (session: string) =>
            request(`/api/session/${session}/prompt`, {
              text: "Which alert types are supported?",
              skills: [{ id: skill }],
              resume: false,
            })
          expect((yield* activateSkill(allowed)).status).toBe(404)
          const prepare = yield* request("/api/experimental/panacode/prepare", { id: plugin })
          const prepared = yield* Effect.promise(() => prepare.json())
          expect({ status: prepare.status, body: prepared }).toMatchObject({
            status: 200,
            body: { data: { preparedSources: 1 } },
          })
          const selection = liveMcp ? plugin : skill
          const activate = yield* request("/api/experimental/panacode/enable", { id: selection })
          expect(activate.status).toBe(200)
          expect(yield* Effect.promise(() => activate.json())).toMatchObject({
            data: { id: selection, prepared: true, enabled: true },
          })
          const axiomMcp = () =>
            Effect.tryPromise({
              try: async (signal) => {
                const list = await client.mcp.list({ location: { directory: directory.path } }, { signal })
                return list.data.find((entry) => entry.name === "panacode.grok.axiom.axiom")
              },
              catch: (error) => error,
            })
          const poll = Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "25 seconds" }))
          if (liveMcp) {
            const status = yield* axiomMcp().pipe(
              Effect.repeat({
                until: (entry) => entry?.status.status === "needs_auth" || entry?.status.status === "connected",
                schedule: poll,
              }),
            )
            const registered = yield* Effect.promise(() =>
              client.plugin.list({ location: { directory: directory.path } }),
            )
            expect(status).toMatchObject({ status: { status: "needs_auth" }, title: "Axiom" })
            expect(registered.data.some((entry) => entry.id === "panacode.marketplace.mcp")).toBe(false)
          }
          const deactivate = yield* request("/api/experimental/panacode/disable", { id: selection })
          expect(deactivate.status).toBe(200)
          expect(yield* Effect.promise(() => deactivate.json())).toMatchObject({
            data: { id: selection, prepared: true, enabled: false },
          })
          if (liveMcp) {
            expect(
              yield* axiomMcp().pipe(Effect.repeat({ until: (entry) => entry === undefined, schedule: poll })),
            ).toBeUndefined()
          }
          expect((yield* activateSkill(denied)).status).toBe(404)
          const resource = (sessionID: string, operation: "resources" | "read", query = "") =>
            request(
              `/api/experimental/panacode/resource?sessionID=${sessionID}&id=${skill}&operation=${operation}${query}`,
            )
          expect((yield* resource(denied, "read")).status).toBe(404)
          expect((yield* mention(denied)).status).toBe(400)
          const deniedInbox = yield* request(`/api/session/${denied}/inbox`)
          expect(yield* Effect.promise(() => deniedInbox.json())).toMatchObject({ data: [] })
          expect((yield* activateSkill(allowed)).status).toBe(204)
          const admitted = yield* mention(allowed)
          const body = yield* Effect.promise(() => admitted.json())
          expect({ status: admitted.status, body }).toMatchObject({
            status: 200,
            body: {
              data: {
                payload: {
                  skills: [{ id: skill, name: "axiom-alerting", text: expect.stringContaining("# Axiom Alerting") }],
                },
              },
            },
          })
          const inbox = yield* request(`/api/session/${allowed}/inbox`)
          expect(yield* Effect.promise(() => inbox.json())).toMatchObject({
            data: [
              { payload: { skills: [{ id: skill, text: expect.stringContaining("Base directory for this skill") }] } },
            ],
          })
          const local = { directory: directory.path }
          const paths = []
          let resourceOffset: number | undefined = 0
          while (resourceOffset !== undefined) {
            const listing = yield* Effect.promise(() =>
              client.experimental.panacode.resource({
                sessionID: allowed,
                id: skill,
                location: local,
                operation: "resources",
                offset: resourceOffset,
                limit: 1,
              }),
            )
            if (listing.kind !== "resources") return yield* Effect.die("Expected a resource listing")
            paths.push(...listing.page.entries.map((entry) => entry.path))
            if (listing.page.nextOffset !== undefined && listing.page.nextOffset <= resourceOffset)
              return yield* Effect.die("Invalid directory offset")
            resourceOffset = listing.page.nextOffset
          }
          expect(paths.sort()).toEqual([".meta", "README.md", "SKILL.md", "scripts"])
          expect((yield* resource(allowed, "read", "&path=..%2FSKILL.md")).status).toBe(404)
          const hash = createHash("sha256")
          let offset = 0
          while (true) {
            const chunk = yield* Effect.promise(() =>
              client.experimental.panacode.resource({
                sessionID: allowed,
                id: skill,
                location: local,
                operation: "read",
                offset,
                limit: 4096,
              }),
            )
            if (chunk.kind !== "read") return yield* Effect.die("Expected a byte range")
            const page = chunk.page
            expect(page.offset).toBe(offset)
            hash.update(Buffer.from(page.bytes, "base64"))
            if (page.done) break
            if (page.nextOffset === undefined || page.nextOffset <= offset)
              return yield* Effect.die("Invalid resource cursor")
            offset = page.nextOffset
          }
          expect(hash.digest("hex")).toBe("714cc41bd9fd2ee0fa228310009cb67e689fd6e767cc35e5f7ca0d6ce2f6b3ff")
          const ask = yield* create("ask")
          const abort = new AbortController()
          yield* Effect.addFinalizer(() => Effect.sync(() => abort.abort()))
          const events = client.event
            .subscribe({ types: ["permission.asked"], signal: abort.signal })
            [Symbol.asyncIterator]()
          expect((yield* Effect.promise(() => events.next())).value?.type).toBe("server.connected")
          const pending = yield* activateSkill(ask).pipe(Effect.forkChild)
          const permission = (yield* Effect.promise(() => events.next())).value
          expect(permission?.type).toBe("permission.asked")
          if (permission?.type !== "permission.asked") return yield* Effect.die("Missing skill authorization request")
          expect(permission.data.resources).toEqual([skill])
          expect(
            (yield* request(`/api/session/${ask}/permission/${permission.data.id}/reply`, { decision: "once" })).status,
          ).toBe(204)
          expect((yield* Fiber.join(pending)).status).toBe(204)
          abort.abort()
          yield* Effect.promise(() =>
            client.session.update({
              sessionID: allowed,
              permissions: [{ action: "skill", resource: skill, effect: "deny" }],
            }),
          )
          expect((yield* activateSkill(allowed)).status).toBe(404)
          expect((yield* resource(allowed, "read")).status).toBe(404)

          if (process.env.PANACODE_GROK_LIVE_COMMANDS === "1") {
            const vercel = "grok-plugin-vercel"
            const reference = process.env.PANACODE_GROK_SOURCE_ROOT
            const vercelPlugin = inventory.plugins.find((item) => item.name === "vercel")
            if (!vercelPlugin || !reference) return yield* Effect.die("Vercel's pinned test checkout is required")
            const source = inventory.sources.find(
              (item) => item.repository === vercelPlugin.repository && item.commit === vercelPlugin.commit,
            )
            if (!source) return yield* Effect.die("Vercel's pinned source is missing from the catalog")
            yield* Effect.promise(() =>
              prepareCatalog(createStore(path.join(data, "capabilities")), { sources: [source], skills: inventory.skills }, {
                mirrorFor: referenceMirrors(reference),
              }),
            )
            expect((yield* request("/api/experimental/panacode/prepare", { id: vercel })).status).toBe(200)
            expect((yield* request("/api/experimental/panacode/enable", { id: vercel })).status).toBe(200)
            const command = "panacode.grok.vercel.env"
            const details = yield* Effect.promise(() => client.experimental.panacode.describe({ id: vercel, location: local }))
            expect(details.data.plugin?.commands.map((entry) => entry.name).sort()).toEqual(
              ["bootstrap", "deploy", "env", "status"].map((name) => `panacode.grok.vercel.${name}`),
            )
            for (const name of ["ai-architect", "deployment-expert", "performance-optimizer"]) {
              const agent = yield* request(`/api/agent/panacode.grok.vercel.${name}`).pipe(
                Effect.repeat({ until: (result) => result.status === 200, schedule: poll }),
              )
              expect(yield* Effect.promise(() => agent.json())).toMatchObject({ data: { mode: "subagent" } })
            }
            const commands = yield* Effect.promise(() => client.command.list({ location: local }))
            const agents = yield* Effect.promise(() => client.agent.list({ location: local }))
            expect(commands.data.some((entry) => entry.name.startsWith("panacode.grok.vercel."))).toBe(false)
            expect(agents.data.some((entry) => entry.id.startsWith("panacode.grok.vercel."))).toBe(false)
            const session = yield* Effect.promise(() =>
              client.session.create({
                location: local,
                permissions: [{ action: "skill", resource: command, effect: "deny" }],
              }),
            )
            // Agents and commands are loaded by separate adapters. A cold response can precede command registration.
            const refused = yield* request(`/api/session/${session.id}/command`, {
              name: command,
              text: "list",
            }).pipe(Effect.repeat({ until: (result) => result.status !== 404, schedule: poll }))
            expect(refused.status).toBe(500)
            expect(yield* Effect.promise(() => refused.json())).toMatchObject({ command })
            expect((yield* Effect.promise(() => client.message.list({ sessionID: session.id }))).data).toEqual([])
            expect((yield* request("/api/experimental/panacode/disable", { id: vercel })).status).toBe(200)
            const unloaded = yield* request("/api/agent/panacode.grok.vercel.ai-architect").pipe(
              Effect.repeat({ until: (result) => result.status === 404, schedule: poll }),
            )
            expect(unloaded.status).toBe(404)
          }
        }
      }
    }),
  60_000,
)

it.live("hides managed-policy denials from catalog search and describe", () =>
  Effect.gen(function* () {
    const directory = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("panacode-capability-policy-")))
    const id = "grok-bb86990ec5b38d3129b866f0"
    const handler = yield* ServerFetch.make({
      app: { version: "test", channel: "local" },
      database: { path: ":memory:" },
      config: {
        directory: directory.path,
        project: false,
        content: JSON.stringify({
          experimental: { panacode_capabilities: true },
          policies: [{ action: "skill.use", resource: id, effect: "deny" }],
        }),
      },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const client = OpenCode.make({
      baseUrl: "http://panacode.local",
      fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
        preconnect: fetch.preconnect,
      }),
    })
    const location = { directory: directory.path }
    expect(
      (yield* Effect.promise(() => client.experimental.panacode.search({ location, query: id }))).data,
    ).toMatchObject({ entries: [], total: 0 })
    const describe = yield* Effect.promise(() =>
      handler(
        new Request(`http://panacode.local/api/experimental/panacode/describe?id=${id}`, {
          headers: { "x-opencode-directory": encodeURIComponent(location.directory) },
        }),
      ),
    )
    expect(describe.status).toBe(404)
  }),
)
