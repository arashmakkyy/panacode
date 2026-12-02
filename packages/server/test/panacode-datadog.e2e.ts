import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { McpClient } from "@opencode/core/mcp/client"
import { PanacodeDatadog } from "@opencode/core/panacode/marketplace-datadog"
import { PanacodeMarketplace } from "@opencode/core/panacode/marketplace"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Global } from "@opencode/util/global"
import { Effect, Schedule, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import path from "node:path"
import { isolatedEnv } from "../../cli/test/fixture/environment"
import { hostEnvironmentLayer } from "../../core/test/fixture/environment"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { testEffect } from "../../core/test/lib/effect"
import { inventory } from "../../panacode-catalog/src/inventory"
import { createStore, prepareCatalog } from "../../panacode-catalog/src/store"
import { referenceMirrors } from "../../panacode-catalog/test/reference-mirrors"
import { ServerFetch } from "../src/fetch"

const it = testEffect(hostEnvironmentLayer)
const id = "grok-plugin-datadog"
const fixtureToken = "ddpat_fixture_only"
const fixtureApi = "testApiKey"
const fixtureApplication = "ddapp_fixture_only"
const regions = {
  us1: "mcp.datadoghq.com",
  us3: "mcp.us3.datadoghq.com",
  us5: "mcp.us5.datadoghq.com",
  eu: "mcp.datadoghq.eu",
  ap1: "mcp.ap1.datadoghq.com",
  ap2: "mcp.ap2.datadoghq.com",
  uk1: "mcp.uk1.datadoghq.com",
} as const

const decodeRequest = Schema.decodeUnknownSync(
  Schema.Struct({
    method: Schema.String,
    id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  }),
)

function datadogFixture() {
  const requests: { host: string; method: string; auth: "oauth" | "token" | "keys"; referrer: string | null }[] = []
  const fetchFixture: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (!Object.values<string>(regions).includes(url.hostname)) throw new Error("Unexpected fixture host")
      if (request.method !== "POST" || url.pathname !== "/v1/mcp") return new Response(null, { status: 404 })
      const payload = decodeRequest(await request.json())
      const auth =
        request.headers.get("authorization") === `Bearer ${fixtureToken}`
          ? "token"
          : request.headers.get("dd-api-key") === fixtureApi &&
              request.headers.get("dd-application-key") === fixtureApplication
            ? "keys"
            : "oauth"
      requests.push({
        host: url.hostname,
        method: payload.method,
        auth,
        referrer: request.headers.get("x-datadog-mcp-referrer-name"),
      })
      if (auth === "oauth") return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } })
      if (payload.id === undefined) return new Response(null, { status: 202 })
      const base = { jsonrpc: "2.0", id: payload.id }
      switch (payload.method) {
        case "initialize":
          return Response.json({
            ...base,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "local Datadog fixture", version: "1" },
            },
          })
        case "tools/list":
          return Response.json({
            ...base,
            result: {
              tools: [
                { name: "fixture_read", description: "Read local fixture data", inputSchema: { type: "object" } },
              ],
            },
          })
        case "tools/call":
          return Response.json({ ...base, result: { content: [{ type: "text", text: "Datadog fixture result" }] } })
        default:
          return Response.json({ ...base, error: { code: -32601, message: "Unknown fixture method" } })
      }
    },
    { preconnect: fetch.preconnect },
  )
  return { requests, fetch: fetchFixture }
}

it.live(
  "selects every Datadog site, refreshes open locations and isolates OAuth identities across sites",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("pnc-datadog-")
      const data = path.join(tmp.path, "panacode")
      const store = createStore(path.join(data, "capabilities"))
      const openCodeSite = path.join(tmp.path, "opencode", "capabilities", "datadog-site")
      yield* Effect.promise(() => Bun.write(openCodeSite, "ap1"))
      const sourceRoot = process.env.PANACODE_GROK_SOURCE_ROOT
      const plugin = inventory.plugins.find((item) => item.name === PanacodeDatadog.plugin)
      const source = inventory.sources.find(
        (item) => item.repository === plugin?.repository && item.commit === plugin?.commit,
      )
      if (!sourceRoot || !plugin || !source) return yield* Effect.die("Pinned Datadog checkout is required")
      const fixture = datadogFixture()
      const location = { directory: tmp.path }
      const boot = (deny = false) =>
        ServerFetch.make(
          {
            // This fixture prepares a single pinned source and supplies every MCP response.
            app: { version: "test", channel: "local" },
            database: { path: ":memory:" },
            config: {
              directory: tmp.path,
              project: false,
              content: JSON.stringify({
                experimental: { panacode_capabilities: true },
                ...(deny && { policies: [{ action: "mcp.use", resource: PanacodeDatadog.name, effect: "deny" }] }),
              }),
            },
            models: { fetch: false },
            fs: { filewatcher: false },
          },
          {
            overrides: [
              Global.node.replace(
                Global.layerWith({
                  home: tmp.path,
                  config: tmp.path,
                  data,
                  state: path.join(data, "state"),
                  bin: path.join(data, "bin"),
                  repos: path.join(data, "repos"),
                  log: path.join(data, "log"),
                  tmp: path.join(data, "tmp"),
                  cache: path.join(data, "cache"),
                }),
              ),
              LayerNodePlatform.httpFetch.replace(LayerNodePlatform.fetchLayer(fixture.fetch)),
            ],
          },
        )
      const api = (handler: (request: Request) => Promise<Response>) =>
        OpenCode.make({
          baseUrl: "http://panacode.local",
          fetch: Object.assign(
            (input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)),
            {
              preconnect: fetch.preconnect,
            },
          ),
        })
      const status = (
        client: ReturnType<typeof api>,
        wanted: "disabled" | "needs_auth",
        host?: string,
        identity?: string,
        previousIdentity?: string,
      ) => {
        let last: { status?: string; integrationID?: string } = {}
        return Effect.tryPromise(async (signal) => {
          const item = (await client.mcp.list({ location }, { signal })).data.find((entry) => entry.name === PanacodeDatadog.name)
          last = { status: item?.status.status, integrationID: item?.integrationID }
          return item
        }).pipe(
          Effect.repeat({
            until: (item) =>
              item?.status.status === wanted &&
              (!identity || item.integrationID === identity) &&
              (!previousIdentity || item.integrationID !== previousIdentity) &&
              (!host || fixture.requests.some((request) => request.host === host && request.method === "initialize")),
            schedule: Schedule.spaced("25 millis"),
          }),
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () => Effect.die(new Error(
              `Datadog did not reach ${wanted} for ${host ?? "no site"}: ${JSON.stringify(last)}; initialized: ${[
                ...new Set(fixture.requests.filter((item) => item.method === "initialize").map((item) => item.host)),
              ].join(", ")}`,
            )),
          }),
        )
      }
      const identities = new Map<string, string>()
      yield* Effect.scoped(
        Effect.gen(function* () {
          const handler = yield* boot()
          const client = api(handler)
          const catalog = client.experimental.panacode
          const query = `?location[directory]=${encodeURIComponent(tmp.path)}`
          const endpoint = `http://panacode.local/api/experimental/panacode/datadog${query}`
          expect((yield* Effect.promise(() => handler(new Request(endpoint)))).status).toBe(409)
          yield* Effect.promise(() =>
            prepareCatalog(store, { sources: [source], skills: [] }, { mirrorFor: referenceMirrors(sourceRoot) }),
          )
          const setup = (yield* Effect.tryPromise(() => catalog.datadogSetup({ location }))).data
          expect(setup.defaultSite).toBe("us1")
          expect(setup.site).toBeUndefined()
          expect(setup.sites.map((item): string => item.value)).toEqual(Object.keys(regions))
          const hostile = yield* Effect.promise(() =>
            handler(
              new Request(endpoint, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ site: "https://example.invalid" }),
              }),
            ),
          )
          expect(hostile.status).toBe(400)
          yield* Effect.tryPromise(() => catalog.enable({ location, id }))
          expect((yield* status(client, "disabled"))?.integrationID).toBeUndefined()
          expect(fixture.requests).toEqual([])

          let previousIdentity: string | undefined
          for (const item of setup.sites) {
            const selected = (yield* Effect.tryPromise(() => catalog.setDatadogSite({ location, site: item.value })))
              .data
            expect(selected.site).toBe(item.value)
            const ready = yield* status(client, "needs_auth", regions[item.value], undefined, previousIdentity)
            if (!ready?.integrationID) return yield* Effect.die(`No OAuth identity for ${item.value}`)
            previousIdentity = ready.integrationID
            identities.set(item.value, ready.integrationID)
          }

          // Run the user's command against the same HttpApi on an ephemeral loopback listener.
          yield* Effect.tryPromise(() => catalog.disable({ location, id }))
          const listener = yield* Effect.acquireRelease(
            Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => handler(request) })),
            (server) => Effect.promise(() => server.stop(true)),
          )
          const cli = path.resolve(import.meta.dir, "../../cli")
          const result = yield* Effect.tryPromise(async (signal) => {
            const command = Bun.spawn(
              [process.execPath, "run", "src/index.ts", "capability", "datadog", "eu", "--server", listener.url.origin],
              {
                cwd: cli,
                env: isolatedEnv(tmp.path),
                signal,
                stdout: "pipe",
                stderr: "pipe",
              },
            )
            return Promise.all([
              command.exited,
              new Response(command.stdout).text(),
              new Response(command.stderr).text(),
            ])
          }).pipe(Effect.timeout("30 seconds"))
          if (result[0] !== 0) return yield* Effect.die(result[2])
          expect(result[1]).toContain('"site":"eu"')
          const eu = identities.get("eu")
          if (!eu) return yield* Effect.die("EU integration was not registered")
          expect((yield* status(client, "needs_auth", regions.eu, eu))?.integrationID).toBe(eu)
        }),
      )
      expect(new Set(identities.values()).size).toBe(7)
      expect(yield* Effect.promise(() => Bun.file(openCodeSite).text())).toBe("ap1")
      expect(
        fixture.requests
          .filter((item) => item.method === "initialize")
          .every((item) => item.auth === "oauth" && item.referrer === "panacode"),
      ).toBe(true)
      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = api(yield* boot())
          expect(
            (yield* Effect.tryPromise(() => client.experimental.panacode.datadogSetup({ location }))).data.site,
          ).toBe("eu")
          expect((yield* status(client, "needs_auth", regions.eu))?.integrationID).toBeDefined()
        }),
      )
      yield* Effect.scoped(
        Effect.gen(function* () {
          const handler = yield* boot(true)
          const response = yield* Effect.promise(() =>
            handler(
              new Request(
                `http://panacode.local/api/experimental/panacode/datadog?location[directory]=${encodeURIComponent(tmp.path)}`,
              ),
            ),
          )
          expect(response.status).toBe(404)
          expect(
            (yield* Effect.tryPromise(() => api(handler).mcp.list({ location }))).data.some(
              (item) => item.name === PanacodeDatadog.name,
            ),
          ).toBe(false)
        }),
      )

      const definition = (yield* Effect.promise(() => PanacodeMarketplace.mcpServers(store, plugin)))[0]?.definition
      if (!definition) return yield* Effect.die("Pinned Datadog MCP definition is missing")
      const invalid = PanacodeDatadog.configuration(definition, "eu", { PANACODE_DATADOG_EU_TOKEN: "pana-fixture" })
      expect(invalid.disabled).toBe(true)
      expect(invalid.headers).toBeUndefined()
      expect(
        PanacodeDatadog.configuration(definition, "eu", { PANACODE_DATADOG_EU_API_KEY: fixtureApi }).disabled,
      ).toBe(true)
      expect(
        PanacodeDatadog.configuration(definition, "eu", { PANACODE_DATADOG_US1_TOKEN: fixtureToken }).headers,
      ).not.toHaveProperty("Authorization")
      for (const credentials of [
        { PANACODE_DATADOG_EU_TOKEN: fixtureToken },
        { PANACODE_DATADOG_EU_API_KEY: fixtureApi, PANACODE_DATADOG_EU_APPLICATION_KEY: fixtureApplication },
      ]) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const config = PanacodeDatadog.configuration(definition, "eu", credentials)
            expect(config.oauth).toBe(false)
            const connection = yield* McpClient.connect({ server: PanacodeDatadog.name, config, directory: tmp.path })
            expect((yield* connection.tools()).map((tool) => tool.name)).toEqual(["fixture_read"])
            expect((yield* connection.callTool({ name: "fixture_read" })).content).toEqual([
              { type: "text", text: "Datadog fixture result" },
            ])
          }).pipe(Effect.provideService(FetchHttpClient.Fetch, fixture.fetch)),
        )
      }
      expect(fixture.requests.filter((item) => item.method === "tools/call").map((item) => item.auth)).toEqual([
        "token",
        "keys",
      ])
    }),
  120_000,
)
