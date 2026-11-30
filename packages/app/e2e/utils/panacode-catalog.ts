import { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { Schema } from "effect"

const decodeID = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))

const decodeSite = Schema.decodeUnknownSync(Schema.Struct({ site: Schema.Literals(["eu", "us1"]) }))

export function catalogFixture(directory: string) {
  const location = { directory }
  const source = { repository: "https://github.com/browser-use/plugins", commit: "a".repeat(40) }

  const target: PanacodeCapability.Entry = {
    id: "grok-54ce698ed5ee96893aa32fdd",
    name: "browser-use",
    kind: "skill",
    path: "grok/skills/browser-use/SKILL.md",
    source,
    prepared: false,
    enabled: false,
    userInvocable: true,
  }

  const peer: PanacodeCapability.Entry = {
    ...target,
    id: "grok-e01af074f3101608995bd3ca",
    path: ".kimi-plugin/skills/browser-use/SKILL.md",
  }

  const server = "panacode.grok.datadog.datadog"

  const datadog: PanacodeCapability.Entry = {
    id: "grok-plugin-datadog",
    kind: "plugin",
    name: "datadog",
    path: "datadog",
    source: { repository: "https://github.com/DataDog/datadog-plugin", commit: "d".repeat(40) },
    prepared: true,
    enabled: true,
    plugin: { commands: [], servers: [{ id: server, name: "datadog", transport: "http", setup: "datadog-site" }] },
  }

  const entries = new Map([target, peer, datadog].map((entry) => [entry.id, entry]))
  const queries: string[] = []
  const actions: { action: string; id: string }[] = []
  const invocations: { sessionID: string; id: string }[] = []
  let release = "fixture-release-two"
  let site: "eu" | "us1" = "us1"
  let status: "connected" | "needs_auth" = "needs_auth"
  let failPrepare = true
  const result = <Result>(data: Result) => Response.json({ location, data })

  const inventoryStatus = () => ({
    activeRelease: release,
    sourceCount: 2,
    preparedSources: Array.from(entries.values()).filter((entry) => entry.prepared).length,
    enabledEntries: Array.from(entries.values()).filter((entry) => entry.enabled).length,
  })

  return {
    target,
    peer,
    datadog,
    server,
    queries,
    actions,
    invocations,
    connect() {
      status = "connected"
    },
    async respond(request: Request) {
      const url = new URL(request.url)
      const skill = /^\/api\/experimental\/session\/([^/]+)\/skill$/.exec(url.pathname)

      if (skill?.[1] && request.method === "POST") {
        invocations.push({ sessionID: skill[1], id: decodeID(await request.json()).id })

        return new Response(null, { status: 204 })
      }

      if (url.pathname === "/api/mcp")
        return result([
          {
            name: server,
            integrationID: "mcp.fixture.datadog",
            status: status === "connected" ? { status } : { status, error: "Sign in required" },
          },
        ])

      const prefix = "/api/experimental/panacode/"

      if (!url.pathname.startsWith(prefix)) return
      const method = url.pathname.slice(prefix.length)

      if (method === "status") return result(inventoryStatus())

      if (method === "list") return result({ entries: [entries.get(datadog.id)], total: 1 })

      if (method === "search") {
        const query = url.searchParams.get("query") ?? ""
        queries.push(query)

        return result({ entries: [entries.get(peer.id), entries.get(target.id)], total: 2 })
      }

      if (method === "describe") {
        const entry = entries.get(url.searchParams.get("id") ?? "")

        if (!entry) throw new Error("Unexpected capability identifier")

        return result(entry)
      }

      if (method === "datadog") {
        if (request.method === "POST") site = decodeSite(await request.json()).site

        return result({
          site,
          defaultSite: "us1",
          server,
          sites: [
            { label: "US1", value: "us1" },
            { label: "EU", value: "eu" },
          ],
        })
      }

      if (method === "rollback") {
        release = "fixture-release-one"

        return result(inventoryStatus())
      }

      if (method === "prepare" || method === "enable" || method === "disable") {
        const id = decodeID(await request.json()).id
        const entry = entries.get(id)

        if (!entry) throw new Error("Unexpected capability mutation")
        actions.push({ action: method, id })

        if (method === "prepare" && failPrepare) {
          failPrepare = false
          const error = new PanacodeCapability.OperationFailed({ message: "Pinned source unavailable" })

          return Response.json(Schema.encodeSync(PanacodeCapability.OperationFailed)(error), { status: 409 })
        }

        const updated = method === "prepare" ? { ...entry, prepared: true } : { ...entry, enabled: method === "enable" }
        entries.set(id, updated)

        return result(method === "prepare" ? inventoryStatus() : updated)
      }

      if (method === "automation-budget")
        return Response.json({
          data: {
            ownerSessionID: url.searchParams.get("sessionID"),
            limits: { calls: 5 },
            spent: { calls: 2, tokens: 42, usd: 0 },
            held: { calls: 0, tokens: 0, usd: 0 },
            unknownTokens: 0,
            unknownUSD: 0,
            attempts: [],
          },
        })
    },
  }
}
