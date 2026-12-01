import { expect, test } from "bun:test"
import type { ExperimentalPanacodeAutomationBudgetOutput } from "@opencode/client"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

test("opens the owner budget with /budget, shows a child job charge, and saves limits", async () => {
  const owner = "ses_budget_owner_fixture"
  const child = "ses_budget_child_fixture"
  const session = {
    id: owner,
    title: "Budget fixture session",
    agent: "build",
    model: { providerID: "demo", id: "first" },
    projectID: "project",
    location: { directory },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    time: { created: 0, updated: 0 },
  }
  const view: ExperimentalPanacodeAutomationBudgetOutput = {
    ownerSessionID: owner,
    limits: { calls: 1, tokens: 10_200, usd: 0.0104 },
    spent: { calls: 1, tokens: 12, usd: 0.000014 },
    held: { calls: 0, tokens: 0, usd: 0 },
    unknownTokens: 0,
    unknownUSD: 0,
    attempts: [
      {
        id: "attempt-1",
        jobID: child,
        sessionID: child,
        task: "Inspect fixture files",
        model: "demo/first",
        kind: "subagent",
        state: "settled",
        timeCreated: 1,
        tokens: 12,
        usd: 0.000014,
      },
    ],
  }
  const posts: { sessionID: string; limits: typeof view.limits }[] = []
  const loadedSession = Promise.withResolvers<void>()
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: owner },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session/" + owner) {
        loadedSession.resolve()
        return json({ data: session })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (url.pathname === "/api/experimental/panacode/automation-budget") {
        if (request.method === "POST") {
          const payload: (typeof posts)[number] = await request.json()
          posts.push(payload)
          return json({ data: { ...view, limits: payload.limits } })
        }
        return json({ data: { ...view, limits: posts.at(-1)?.limits ?? view.limits } })
      }
    },
  })

  async function frame(matches: (value: string) => boolean, stage = "navigation") {
    const deadline = performance.now() + 3_000
    for (;;) {
      const output = setup.captureCharFrame()
      if (!output.trim()) await setup.renderOnce()
      if (matches(output)) return output
      if (performance.now() >= deadline)
        throw new Error(
          "Budget dialog did not render " +
            stage +
            ". POSTs: " +
            JSON.stringify(posts) +
            " Renderer destroyed: " +
            setup.renderer.isDestroyed +
            "\n" +
            output,
        )
      await Bun.sleep(15)
    }
  }

  await setup.ready
  await loadedSession.promise
  await setup.renderOnce()
  await frame(
    (value) => value.includes(session.title) && setup.renderer.currentFocusedRenderable instanceof TextareaRenderable,
    "session entry",
  )
  await setup.mockInput.typeText("/budget")
  await frame((value) => value.includes("/budget") && value.includes("Automation budget"), "budget slash suggestion")
  setup.mockInput.pressEnter()
  const overview = await frame(
    (value) => value.includes("Edit limits") && value.includes("12 tokens"),
    "owner overview",
  )
  expect(overview).toContain(owner)
  expect(overview).toContain("$0.000014")

  await frame((value) => value.includes("Automation budget") && value.includes("12 tokens"), "budget totals")
  setup.mockInput.pressKey("a")
  await frame(
    (value) =>
      value.includes("Inspect fixture files") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    "attempt list",
  )
  setup.mockInput.pressEnter()
  const detail = await frame((value) => value.includes("12 tokens") && value.includes("settled"), "attempt detail")
  expect(detail).toContain("Inspect fixture files")
  expect(detail).toContain("$0.000014")
  setup.mockInput.pressEscape()
  await frame(
    (value) =>
      value.includes("Automation attempts") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    "returned attempt list",
  )
  setup.mockInput.pressEscape()
  await frame((value) => value.includes("Edit limits"), "returned overview")
  setup.mockInput.pressKey("e")
  await frame(
    (value) =>
      value.includes("Edit automation limits") && setup.renderer.currentFocusedRenderable instanceof TextareaRenderable,
    "editor",
  )
  for (const _ of "1 10200 0.0104") setup.mockInput.pressBackspace()
  await setup.mockInput.typeText("invalid")
  setup.mockInput.pressEnter()
  await setup.renderOnce()
  await frame((value) => value.includes("Enter whole numbers"), "validation")
  expect(posts).toEqual([])
  for (const _ of "invalid") setup.mockInput.pressBackspace()
  await setup.mockInput.typeText("2 10200 0.0104")
  setup.mockInput.pressEnter()
  await setup.renderOnce()
  await frame((value) => value.includes("2 calls") && value.includes("Automation budget"), "saved limits")
  expect(posts).toEqual([{ sessionID: owner, limits: { calls: 2, tokens: 10_200, usd: 0.0104 } }])

  await setup.resize(44, 30)
  await setup.renderOnce()
  await frame((value) => value.includes("Automation budget") && value.includes("12 tokens"), "narrow overview")
}, 60_000)
