import { expect, test } from "bun:test"
import type { PanacodeResearch } from "@opencode/schema/panacode-research"
import { Session } from "@opencode/schema/session"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

test("starts, pauses and resumes research from the Session TUI and opens the completed report", async () => {
  const sessionID = Session.ID.make("ses_panacode_research_fixture")
  const session = {
    id: sessionID,
    title: "Research fixture",
    agent: "build",
    model: { providerID: "demo", id: "first" },
    projectID: "project",
    location: { directory },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    time: { created: 0, updated: 0, idle: 1 },
  }
  const objective = "When did the staging archive open?"
  const url = "http://127.0.0.1/registry"
  const calls: unknown[] = []
  const pauseRefresh = Promise.withResolvers<void>()
  let view: PanacodeResearch.State | null = null
  const current = () => view
  await using setup = await createAppFixture({
    width: 88,
    height: 28,
    args: { sessionID },
    fetch: async (target, request) => {
      if (target.pathname === "/api/session/" + sessionID) return json({ data: session })
      if (target.pathname === "/api/session/" + sessionID + "/view") return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(target.pathname))
        return json({ data: [], cursor: {} })
      if (target.pathname === "/api/rpc/experimental.panacode.session-assist/report")
        return json({ output: { status: "skipped", text: "No new recap" } })
      const prefix = "/api/rpc/experimental.panacode.research/"
      if (!target.pathname.startsWith(prefix)) return
      const method = target.pathname.slice(prefix.length)
      if (method === "state" && view?.status === "paused") await pauseRefresh.promise
      if (method !== "state") calls.push({ method, body: await request.json() })
      if (method === "start")
        view = {
          id: "fixture-run",
          objective,
          sessionID,
          status: "running",
          phase: "planner",
          questions: [],
          findings: [],
          jobs: [],
          sources: [{ id: "S1", url, status: "pending" }],
        }
      if (method === "pause" && view) view = { ...view, status: "paused", detail: "Paused by the user." }
      if (method === "resume" && view) view = { ...view, status: "running" }
      return json({ output: view })
    },
  })
  const focusedPrompt = setup.textareaFocused
  const select = async (title: string) => {
    await setup.waitForFrame((frame) => frame.includes(title) && setup.inputFilterFocused(""))
    await setup.mockInput.typeText(title)
    await setup.waitForFrame((frame) => frame.includes(title) && setup.inputFilterFocused(title))
    setup.mockInput.pressEnter()
  }

  await setup.ready
  await setup.waitForFrame((frame) => frame.includes(session.title) && focusedPrompt())
  await setup.mockInput.typeText("/research")
  await setup.waitForFrame((frame) => frame.includes("Deep research"))
  setup.mockInput.pressEnter()
  await select("Start research")
  await setup.waitForFrame((frame) => frame.includes("Research objective") && focusedPrompt())
  await setup.mockInput.typeText(objective)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Research sources") && focusedPrompt())
  await setup.mockInput.typeText(url)
  setup.mockInput.pressEnter()
  await select("Pause research")
  try {
    const busy = await setup.waitForFrame((frame) => frame.includes("Updating research…"))
    expect(busy).not.toContain("Resume research")
  } finally {
    pauseRefresh.resolve()
  }
  await setup.waitForFrame((frame) => frame.includes("Paused by the user.") && frame.includes("View checkpoint"))
  await select("Resume research")
  await setup.waitForFrame((frame) => frame.includes("running · planner") && frame.includes("Pause research"))

  const last = current()
  if (!last) throw new Error("TUI did not start research")
  view = {
    ...last,
    phase: "synthesis",
    status: "complete",
    sources: [{ id: "S1", url, status: "read" }],
    report: "The staging archive opened in 2018. [S1](" + url + ")",
  }
  setup.events.emit({
    id: "evt_research_report",
    created: 1,
    type: "rpc.experimental.panacode.research.changed",
    location: { directory },
    data: view,
  })
  await select("Read report")
  await setup.waitForFrame((frame) => frame.includes("Research report") && frame.includes("archive opened in 2018"))
  expect(calls).toEqual([
    { method: "start", body: { input: { sessionID, objective, sources: [url] } } },
    { method: "pause", body: { input: { sessionID } } },
    { method: "resume", body: { input: { sessionID } } },
  ])
}, 60_000)
