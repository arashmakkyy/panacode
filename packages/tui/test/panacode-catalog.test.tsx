import { expect, test } from "bun:test"
import type { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { TextareaRenderable } from "@opentui/core"
import { Schema } from "effect"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

test("finds a Persian search result by its pinned path and runs it through the Session TUI", async () => {
  const sessionID = "ses_catalog_tui_fixture"
  const session = {
    id: sessionID,
    title: "Catalog TUI fixture",
    agent: "build",
    model: { providerID: "demo", id: "first" },
    projectID: "project",
    location: { directory },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    time: { created: 0, updated: 0, idle: Date.now() },
  }
  const target: PanacodeCapability.Entry = {
    id: "grok-54ce698ed5ee96893aa32fdd",
    kind: "skill",
    name: "browser-use",
    source: { repository: "https://github.com/browser-use/plugins", commit: "a".repeat(40) },
    path: "grok/skills/browser-use/SKILL.md",
    prepared: false,
    enabled: false,
    userInvocable: true,
  }
  const other: PanacodeCapability.Entry = {
    ...target,
    id: "grok-e01af074f3101608995bd3ca",
    path: ".kimi-plugin/skills/browser-use/SKILL.md",
  }
  const datadogID = "grok-plugin-datadog"
  const mcpName = "panacode.grok.datadog.datadog"
  const datadog: PanacodeCapability.Entry = {
    id: datadogID,
    kind: "plugin",
    name: "datadog",
    source: { repository: "https://github.com/DataDog/example", commit: "d".repeat(40) },
    path: ".",
    prepared: true,
    enabled: false,
    plugin: { commands: [], servers: [{ id: mcpName, name: "datadog", transport: "http", setup: "datadog-site" }] },
  }
  let selectedSite = "us1"
  let activeSkill = target
  let activePlugin = datadog
  let connection: "needs_auth" | "connected" = "needs_auth"
  const queries: string[] = []
  const changes: unknown[] = []
  const readID = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))
  const readSite = Schema.decodeUnknownSync(Schema.Struct({ site: Schema.String }))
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
      if (url.pathname === "/api/experimental/session/" + sessionID + "/skill") {
        changes.push({ action: "run", id: readID(await request.json()).id })
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/mcp")
        return json({
          location: { directory },
          data: activePlugin.enabled
            ? [
                {
                  name: mcpName,
                  integrationID: "mcp.fixture.datadog",
                  status: { status: connection, error: "Sign in" },
                },
              ]
            : [],
        })
      const prefix = "/api/experimental/panacode/"
      if (!url.pathname.startsWith(prefix)) return
      const method = url.pathname.slice(prefix.length)
      if (method === "list") return json({ location: { directory }, data: { entries: [activePlugin], total: 1 } })
      if (method === "search") {
        queries.push(url.searchParams.get("query") ?? "")
        return json({ location: { directory }, data: { entries: [other, activeSkill], total: 2 } })
      }
      if (method === "describe") {
        const id = url.searchParams.get("id")
        return json({
          location: { directory },
          data: id === datadogID ? activePlugin : id === target.id ? activeSkill : other,
        })
      }
      if (method === "prepare" || method === "enable") {
        const id = readID(await request.json()).id
        changes.push({ action: method, id })
        if (method === "prepare") activeSkill = { ...activeSkill, prepared: true }
        if (method === "enable") activeSkill = { ...activeSkill, enabled: true }
        return json({
          location: { directory },
          data: method === "prepare" ? { sourceCount: 2, preparedSources: 2, enabledEntries: 0 } : activeSkill,
        })
      }
      if (method === "datadog") {
        if (request.method === "POST") {
          selectedSite = readSite(await request.json()).site
          changes.push({ action: "site", site: selectedSite })
        }
        return json({
          location: { directory },
          data: {
            server: mcpName,
            site: selectedSite,
            defaultSite: "us1",
            sites: [
              { value: "us1", label: "US1" },
              { value: "eu", label: "EU" },
            ],
          },
        })
      }
    },
  })
  const input = setup.inputFilterFocused
  const prompt = setup.textareaFocused
  const when = (label: string, accept: Parameters<typeof setup.waitForFrame>[0]) =>
    setup.waitForFrame(accept).catch((error: unknown) => {
      throw new Error("Catalog TUI did not reach " + label, { cause: error })
    })
  const enter = async (text: string, label = text) => {
    await when(label + " selection", (frame) => frame.includes(label) && input())
    await setup.mockInput.typeText(text)
    await when(label + " filtered selection", (frame) => frame.includes(label) && input())
    setup.mockInput.pressEnter()
  }
  const open = async (step: string) => {
    await when("the focused Session composer", (frame) => frame.includes(session.title) && prompt())
    await setup.mockInput.typeText("/capabilities")
    const target = setup.renderer.currentFocusedRenderable
    if (target instanceof TextareaRenderable)
      expect({ step, text: target.plainText }).toEqual({ step, text: "/capabilities" })
    await when("the capabilities slash command for " + step, (frame) => frame.includes("Panacode capabilities"))
    setup.mockInput.pressEnter()
  }
  await setup.ready
  await open("skill search")
  await enter("Search catalog")
  await setup.waitForFrame((frame) => frame.includes("Search Panacode capabilities") && prompt())
  await setup.mockInput.pasteBracketedText("مرورگر")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) => frame.includes("grok/skills/browser-use") && frame.includes(".kimi-plugin/skills"),
  )
  setup.resize(56, 28)
  await setup.renderOnce()
  await enter("grok/skills/browser-use", "grok/skills/browser-use")
  await enter("Prepare capability")
  await enter("Enable capability")
  await enter("Run skill in this Session")
  await setup.waitForFrame(() => prompt())

  setup.resize(96, 28)
  await setup.renderOnce()
  await open("site setup")
  await enter("datadog")
  await enter("Choose Datadog site")
  await enter("EU")
  await setup.waitForFrame((frame) => frame.includes("Datadog site setup"))
  activePlugin = { ...activePlugin, enabled: true }
  setup.events.emit({ id: "evt_catalog_enable", created: 2, type: "panacode.capability.updated", data: {} })
  await setup.waitForFrame((frame) => frame.includes("Sign-in required"))
  connection = "connected"
  setup.events.emit({
    id: "evt_catalog_connection",
    created: 3,
    type: "mcp.status.changed",
    location: { directory },
    data: { server: mcpName },
  })
  await setup.waitForFrame((frame) => frame.includes("datadog · Connected"))
  expect(queries).toContain("مرورگر")
  expect(changes).toEqual([
    { action: "prepare", id: target.id },
    { action: "enable", id: target.id },
    { action: "run", id: target.id },
    { action: "site", site: "eu" },
  ])
}, 30_000)
