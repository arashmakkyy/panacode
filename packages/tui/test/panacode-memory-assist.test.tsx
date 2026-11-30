import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

test("opens the project memory and recap commands in a real TUI session", async () => {
  const sessionID = "ses_panacode_memory_fixture"
  const session = {
    id: sessionID,
    title: "Memory and recap fixture",
    agent: "build",
    model: { providerID: "demo", id: "first" },
    projectID: "project",
    location: { directory },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    time: { created: 0, updated: 0, idle: Date.now() - 5 * 60 * 1000 },
  }
  let enabled = false
  const changes: unknown[] = []
  const reports: unknown[] = []
  await using setup = await createAppFixture({
    width: 96,
    height: 28,
    args: { sessionID },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session/" + sessionID) return json({ data: session })
      if (url.pathname === "/api/session/" + sessionID + "/view") return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (url.pathname === "/api/rpc/experimental.panacode.memory/state") {
        return json({
          output: {
            enabled,
            automatic: "manual",
            entries: enabled
              ? [{ id: "utc", text: "Use UTC for staging dates", sessionID, mode: "flush", status: "memory" }]
              : [],
          },
        })
      }
      if (url.pathname === "/api/rpc/experimental.panacode.memory/configure") {
        changes.push(await request.json())
        enabled = true
        return json({ output: { enabled, automatic: "manual", entries: [] } })
      }
      if (url.pathname === "/api/rpc/experimental.panacode.session-assist/report") {
        const body: { input: { automatic?: boolean } } = await request.json()
        reports.push(body)
        if (body.input.automatic) return json({ output: { status: "skipped", text: "No new recap" } })
        return json({ output: { status: "ready", text: "Reviewed the ledger using UTC dates." } })
      }
    },
  })

  await setup.ready
  await setup.waitForFrame(
    (frame) => frame.includes(session.title) && setup.renderer.currentFocusedRenderable instanceof TextareaRenderable,
  )
  await setup.mockInput.typeText("/memory")
  await setup.waitForFrame((frame) => frame.includes("Project memory"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Enable manual memory") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await setup.mockInput.typeText("Enable manual memory")
  await setup.waitForFrame(
    (frame) => frame.includes("Enable manual memory") && !frame.includes("Capture before compaction"),
  )
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Project memory") && frame.includes("Turn off memory"))
  expect(changes).toEqual([{ input: { sessionID, enabled: true, automatic: "manual" } }])
  await setup.mockInput.typeText("UTC for staging")
  await setup.waitForFrame((frame) => frame.includes("Use UTC for staging dates"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Memory note") && frame.includes("Use UTC for staging dates"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)

  await setup.mockInput.typeText("/recap")
  await setup.waitForFrame((frame) => frame.includes("Session recap"))
  setup.mockInput.pressEnter()
  await waitForHighlightedFrame(
    setup,
    (frame) => frame.includes("Session recap") && frame.includes("Reviewed the ledger using UTC dates."),
  )
  expect(reports).toEqual([
    { input: { sessionID, kind: "recap", automatic: true } },
    { input: { sessionID, kind: "recap" } },
  ])
}, 30_000)
