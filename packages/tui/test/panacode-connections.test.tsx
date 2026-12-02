import { expect, test } from "bun:test"
import { datadogServer } from "@opencode/util/panacode-capability"
import { Schema } from "effect"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

const decodeSite = Schema.decodeUnknownSync(Schema.Struct({ site: Schema.Literals(["eu", "us1"]) }))

test("opens only the account connection and saves a site at narrow and wide widths", async () => {
  const sessionID = "ses_connections_tui_fixture"
  const session = {
    id: sessionID,
    title: "Connections fixture",
    agent: "build",
    model: { providerID: "demo", id: "first" },
    projectID: "project",
    location: { directory },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    time: { created: 0, updated: 0, idle: Date.now() },
  }
  const requests: string[] = []
  const selections: string[] = []
  let site: "eu" | "us1" = "us1"
  await using setup = await createAppFixture({
    width: 96,
    height: 28,
    args: { sessionID },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session/" + sessionID) return json({ data: session })
      if (url.pathname === "/api/session/" + sessionID + "/view") return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (url.pathname === "/api/rpc/experimental.panacode.session-assist/report")
        return json({ output: { status: "skipped", text: "No new recap" } })
      if (url.pathname === "/api/mcp")
        return json({
          location: { directory },
          data: [
            { name: datadogServer, status: { status: "disabled" } },
            { name: "panacode.grok.browser-use.browser-use", status: { status: "connected" } },
            { name: "User MCP", status: { status: "connected" } },
          ],
        })
      if (!url.pathname.startsWith("/api/experimental/panacode/")) return
      requests.push(url.pathname)
      if (url.pathname !== "/api/experimental/panacode/datadog") return
      if (request.method === "POST") {
        site = decodeSite(await request.json()).site
        selections.push(site)
      }
      return json({
        location: { directory },
        data: {
          server: datadogServer,
          site,
          defaultSite: "us1",
          sites: [
            { value: "us1", label: "US1" },
            { value: "eu", label: "EU" },
          ],
        },
      })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes(session.title) && setup.textareaFocused())
  await setup.mockInput.typeText("/mcps")
  await setup.waitForFrame((frame) => frame.includes("MCP servers"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Datadog") && frame.includes("User MCP") && setup.inputFilterFocused())
  expect(setup.captureCharFrame()).not.toContain("browser-use")
  expect(setup.captureCharFrame()).not.toContain("panacode.grok")
  await setup.mockInput.typeText("Datadog")
  await setup.waitForFrame((frame) => frame.includes("Datadog") && !frame.includes("User MCP") && setup.inputFilterFocused("Datadog"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Datadog site") && frame.includes("US1") && frame.includes("EU"))
  setup.resize(56, 28)
  await setup.renderOnce()
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Datadog") && frame.includes("User MCP"))
  expect(selections).toEqual(["eu"])
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Datadog site") && frame.includes("EU"))
  expect(requests).toEqual(Array(3).fill("/api/experimental/panacode/datadog"))
})
