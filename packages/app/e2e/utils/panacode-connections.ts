import { datadogServer } from "@opencode/util/panacode-capability"
import { Schema } from "effect"

const decodeSite = Schema.decodeUnknownSync(Schema.Struct({ site: Schema.Literals(["eu", "us1"]) }))

export function connectionFixture(directory: string) {
  const location = { directory }
  const sites = [{ value: "us1", label: "US1" }, { value: "eu", label: "EU" }]
  const changes: string[] = []
  const inventoryReads: string[] = []
  let site: "eu" | "us1" = "us1"
  let status: "connected" | "needs_auth" = "needs_auth"
  let offline = false
  const result = <Result>(data: Result) => Response.json({ location, data })

  return {
    server: datadogServer,
    changes,
    inventoryReads,
    offline(value: boolean) { offline = value },
    connect() { status = "connected" },
    async respond(request: Request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/api/mcp")
        return result([
          { name: "panacode.grok.browser-use.browser-use", status: { status: "connected" } },
          {
            name: datadogServer,
            integrationID: "mcp.fixture.datadog",
            status: status === "connected" ? { status } : { status, error: "Sign in required" },
          },
          { name: "User MCP", status: { status: "connected" } },
        ])
      if (!pathname.startsWith("/api/experimental/panacode/")) return
      if (pathname !== "/api/experimental/panacode/datadog") {
        inventoryReads.push(pathname)
        return
      }
      if (offline) return new Response(null, { status: 503 })
      if (request.method === "POST") {
        site = decodeSite(await request.json()).site
        changes.push(site)
      }
      return result({ site, defaultSite: "us1", server: datadogServer, sites })
    },
  }
}
