import { expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client"
import { Goal } from "@opencode/schema/goal"
import path from "node:path"
import { completion, eventually, fixture, model, toolCalls } from "./fixture/panacode-session"

const options = { flags: "panacode_goal_workflow,panacode_automation_budget" }
const objective = "Analyze the invoice report from evidence.txt"
const criterion = "Read evidence.txt and confirm the report uses the staging ledger"
const finding = "Open evidence.txt and check which ledger the report uses"
const sourceText = "All invoice entries use the staging ledger"
const answer = (value: string | Record<string, unknown>) =>
  completion("stop", { role: "assistant", content: typeof value === "string" ? value : JSON.stringify(value) })

function verifierInput(prompt: string): { evidence: { id: string; kind: string; output: string }[] } {
  return JSON.parse(prompt.trim().split("\n").at(-1)!)
}

const readGoal = (api: OpenCodeClient, sessionID: string, directory: string) =>
  api
    .rpc(Goal.Definition)
    .get({ sessionID }, { location: { directory } })
    .catch((error: unknown) => {
      if (error && typeof error === "object" && "type" in error && error.type === "rpc.unavailable") return null
      throw error
    })

test("plans before implementation and refuses completion until a real receipt supports the goal", async () => {
  const repairs = Promise.withResolvers<void>()
  const waitingForRepair = Promise.withResolvers<void>()
  const stages: string[] = []
  let verified = 0
  await using app = await fixture(async (request) => {
    const last = String(request.messages.at(-1)?.content ?? "")
    if (last.includes("You are the Goal Planner")) {
      stages.push("plan")
      return answer({ kind: "analysis", criteria: [criterion] })
    }
    if (last.includes("Stop acting as the assistant")) {
      stages.push("judge")
      return answer({ verdict: "done", reason: "The implementer says the analysis is complete" })
    }
    if (last.includes("You are the Goal Verifier")) {
      stages.push("verify")
      verified++
      const input = verifierInput(last)
      const receipt = input.evidence.find((item) => item.output.includes(sourceText))
      return answer({
        passed: true,
        reason: receipt ? sourceText : finding,
        checks: [{ criterion: 1, receipts: [receipt?.id ?? "fabricated-receipt"] }],
      })
    }
    if (last.includes("You are the Goal Summarizer")) {
      stages.push("summary")
      return answer("The staging ledger analysis is ready in the session.")
    }
    if (last.includes(finding)) {
      stages.push("repair")
      waitingForRepair.resolve()
      await repairs.promise
      return toolCalls([{ id: "call_source_read", name: "read", args: { path: "evidence.txt" } }])
    }
    if (verified === 0) stages.push(last.includes(criterion) ? "work-with-plan" : "work-without-plan")
    return answer("The report uses the staging ledger.")
  }, options)
  await Bun.write(path.join(app.project, "evidence.txt"), sourceText)
  const first = await app.boot(true)
  const { api } = first
  const { id: sessionID } = await api.session.create({
    location: { directory: app.project },
    title: "Goal evidence",
    model: model("root-model"),
    permissions: [{ action: "read", resource: "*", effect: "allow" }],
  })
  const command = (text: string) => api.session.command({ sessionID, name: "goal", text })
  try {
    await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 10 } })
    await command(objective)
    await Promise.race([
      waitingForRepair.promise,
      Bun.sleep(9_000).then(() => {
        throw new Error("No repair was requested. Stages: " + stages.join(", "))
      }),
    ])
    const goal = api.rpc(Goal.Definition)
    const active = await goal.get({ sessionID })
    expect(active).toMatchObject({
      status: "active",
      rounds: 1,
      reason: finding,
      plan: { kind: "analysis", criteria: [criterion] },
    })
    expect(active?.verification).toBeUndefined()
    expect(stages).toEqual(["plan", "work-with-plan", "judge", "verify", "repair"])
    repairs.resolve()
    const complete = await eventually(
      () => goal.get({ sessionID }),
      (current) => current?.status === "complete",
    )
    expect(complete?.verification?.checks).toEqual([
      { criterion: 1, receipts: [expect.stringContaining(":call_source_read")] },
    ])
    expect(complete?.verification?.reason).toBe(sourceText)
    expect(complete?.summary).toBe("The staging ledger analysis is ready in the session.")
    const ledger = await api.experimental.panacode.automationBudget({ sessionID })
    expect(ledger.attempts.filter((entry) => entry.task === "Goal planner")).toHaveLength(1)
    expect(ledger.attempts.filter((entry) => entry.task === "Goal verifier")).toHaveLength(2)
    expect(ledger.attempts.filter((entry) => entry.task === "Goal summarizer")).toHaveLength(1)
    expect(ledger.attempts.filter((entry) => entry.task === "Goal continuation")).toHaveLength(2)
    expect(ledger.attempts.every((entry) => entry.state === "settled" && (entry.usd ?? 0) > 0)).toBe(true)
    await first.kill()
    const { api: restarted } = await app.boot(true)
    expect(
      await eventually(
        () => readGoal(restarted, sessionID, app.project),
        (state) => state !== null,
      ),
    ).toEqual(complete)
  } finally {
    repairs.resolve()
  }
}, 60_000)

test("consults the strategist for repeated distinct verification gaps and preserves the original criteria", async () => {
  const recommendation = "Check the ledger map before inspecting individual entries"
  let round = 0
  let strategies = 0
  let applied = false
  await using app = await fixture((request) => {
    const tail = String(request.messages.at(-1)?.content ?? "")
    if (tail.includes("You are the Goal Planner")) return answer({ kind: "analysis", criteria: [criterion] })
    if (tail.includes("Stop acting as the assistant")) return answer({ verdict: "done", reason: "Review the evidence" })
    if (tail.includes("You are the Goal Strategist")) {
      strategies++
      return answer(recommendation)
    }
    if (tail.includes("You are the Goal Summarizer")) return answer("Ledger check completed.")
    if (tail.includes("You are the Goal Verifier")) {
      round++
      if (round <= 5) return answer({ passed: false, reason: "Check additional ledger entry " + round, checks: [] })
      const receipt = verifierInput(tail).evidence.at(-1)
      return answer({ passed: true, reason: sourceText, checks: [{ criterion: 1, receipts: [receipt?.id] }] })
    }
    if (request.messages.at(-1)?.role === "tool") return answer(sourceText)
    if (tail.includes(recommendation)) applied = true
    return toolCalls([{ id: "call_strategy_read_" + round, name: "read", args: { path: "evidence.txt" } }])
  }, options)
  await Bun.write(path.join(app.project, "evidence.txt"), sourceText)
  const { api } = await app.boot()
  const { id: sessionID } = await api.session.create({
    location: { directory: app.project },
    title: "Goal strategy",
    model: model("root-model"),
    permissions: [{ action: "read", resource: "*", effect: "allow" }],
  })
  await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 30 } })
  await api.session.command({ sessionID, name: "goal", text: objective })
  const goal = await eventually(
    () => readGoal(api, sessionID, app.project),
    (state) => state?.status === "complete" || state?.status === "paused",
  )
  expect(goal).toMatchObject({ status: "complete", plan: { kind: "analysis", criteria: [criterion] } })
  expect({ strategies, applied }).toEqual({ strategies: 1, applied: true })
  const ledger = await api.experimental.panacode.automationBudget({ sessionID })
  expect(ledger.attempts.filter((attempt) => attempt.task === "Goal strategist")).toHaveLength(1)
}, 60_000)

test("restart pauses an in-flight review, and explicit resume reuses the plan and the recorded evidence", async () => {
  const reviewing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let verifies = 0
  let plans = 0
  let reads = 0
  await using app = await fixture(async (request) => {
    const tail = String(request.messages.at(-1)?.content ?? "")
    if (tail.includes("You are the Goal Planner")) {
      plans++
      return answer({ kind: "analysis", criteria: [criterion] })
    }
    if (tail.includes("Stop acting as the assistant"))
      return answer({ verdict: "done", reason: "The analysis is ready" })
    if (tail.includes("You are the Goal Summarizer")) return answer("The verified analysis is available.")
    if (tail.includes("You are the Goal Verifier")) {
      if (++verifies === 1) {
        reviewing.resolve()
        await release.promise
      }
      const receipt = verifierInput(tail).evidence.find((item) => item.output.includes(sourceText))
      return answer({
        passed: true,
        reason: receipt ? sourceText : finding,
        checks: [{ criterion: 1, receipts: [receipt?.id ?? "missing-source"] }],
      })
    }
    if (!request.messages.some((item) => item.role === "tool")) {
      reads++
      return toolCalls([{ id: "call_existing_read", name: "read", args: { path: "evidence.txt" } }])
    }
    return answer(sourceText)
  }, options)
  await Bun.write(path.join(app.project, "evidence.txt"), sourceText)
  const first = await app.boot(true)
  const { api } = first
  const { id: sessionID } = await api.session.create({
    location: { directory: app.project },
    title: "Interrupted goal review",
    model: model("root-model"),
    permissions: [{ action: "read", resource: "*", effect: "allow" }],
  })
  try {
    await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 12 } })
    await api.session.command({ sessionID, name: "goal", text: objective })
    await Promise.race([
      reviewing.promise,
      Bun.sleep(9_000).then(() => {
        throw new Error("The verifier never dispatched")
      }),
    ])
    const active = await readGoal(api, sessionID, app.project)
    expect(active?.status).toBe("active")
    await first.kill()
    release.resolve()
    const { api: restarted } = await app.boot(true)
    const get = () => readGoal(restarted, sessionID, app.project)
    const paused = await eventually(get, (state) => state?.status === "paused")
    expect(paused).toMatchObject({ id: active?.id, plan: active?.plan })
    expect(verifies).toBe(1)
    await restarted.session.command({ sessionID, name: "goal", text: "resume" })
    const completed = await eventually(get, (state) => state?.status === "complete")
    expect(completed?.id).toBe(paused?.id)
    expect(completed?.runID).not.toBe(paused?.runID)
    expect(completed?.plan).toEqual(paused?.plan)
    expect(completed?.verification?.checks[0]?.receipts[0]).toContain(":call_existing_read")
    const attempts = (await restarted.experimental.panacode.automationBudget({ sessionID })).attempts
    expect(
      attempts
        .filter((attempt) => attempt.task === "Goal verifier")
        .map((attempt) => attempt.state)
        .sort(),
    ).toEqual(["interrupted", "settled"])
    expect([plans, reads, verifies]).toEqual([1, 1, 2])
  } finally {
    release.resolve()
  }
}, 60_000)

test("verifies code through a normal entry-point run and research through a fetched source", async () => {
  using site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("The staging archive was established in 2018."),
  })
  const inputs = {
    "code-change": {
      objective: "Create an invoice entry point report.js and run it",
      check: "report.js prints invoice-ready",
    },
    research: {
      objective: "Research when the staging archive was established",
      check: "Open the archive's charter and cite its date",
    },
  }
  const selected: Array<string[]> = []
  await using app = await fixture((request) => {
    const tail = String(request.messages.at(-1)?.content ?? "")
    const research = JSON.stringify(request.messages).includes(inputs.research.objective)
    const kind = research ? "research" : "code-change"
    if (tail.includes("You are the Goal Planner")) return answer({ kind, criteria: [inputs[kind].check] })
    if (tail.includes("Stop acting as the assistant"))
      return answer({ verdict: "done", reason: "Check the available results" })
    if (tail.includes("You are the Goal Summarizer")) return answer("The verified result is ready.")
    if (tail.includes("You are the Goal Verifier")) {
      const records = verifierInput(tail).evidence
      selected.push(records.map((item) => item.kind).sort())
      const checked = records.filter(
        (item) => item.kind === "change" || item.output.includes(research ? "established in 2018" : "invoice-ready"),
      )
      return answer({
        passed: true,
        reason: inputs[kind].check,
        checks: [{ criterion: 1, receipts: checked.map((item) => item.id) }],
      })
    }
    const results = request.messages.filter((message) => message.role === "tool").length
    const actions = research
      ? [{ id: "call_fetch_charter", name: "webfetch", args: { url: site.url.href, format: "text" } }]
      : [
          {
            id: "call_write_report",
            name: "write",
            args: { path: "report.js", content: 'console.log("invoice-ready")' },
          },
          { id: "call_run_report", name: "shell", args: { command: "bun report.js" } },
        ]
    const action = actions[results]
    return action ? toolCalls([action]) : answer("The check is finished.")
  }, options)
  const { api } = await app.boot()
  for (const input of Object.values(inputs)) {
    const { id: sessionID } = await api.session.create({
      location: { directory: app.project },
      title: input.objective,
      model: model("root-model"),
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 8 } })
    await api.session.command({ sessionID, name: "goal", text: input.objective })
    const goal = await eventually(
      () => api.rpc(Goal.Definition).get({ sessionID }),
      (state) => state?.status !== "active",
    )
    expect(goal).toMatchObject({ status: "complete", reason: input.check })
  }
  expect(selected).toEqual([["change", "run"], ["source"]])
  expect(await Bun.file(path.join(app.project, "report.js")).text()).toContain("invoice-ready")
}, 60_000)

test("a zero session budget pauses a goal before planning or implementation", async () => {
  await using app = await fixture(() => answer("Unexpected model call"), options)
  const { api } = await app.boot()
  const { id: sessionID } = await api.session.create({
    location: { directory: app.project },
    title: "Goal budget rejection",
    model: model("root-model"),
  })
  await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 0 } })
  await api.session.command({ sessionID, name: "goal", text: objective })
  expect(await api.rpc(Goal.Definition).get({ sessionID })).toMatchObject({
    status: "paused",
    reason: expect.stringContaining("insufficient automation budget"),
  })
  expect(app.requests).toEqual([])
}, 60_000)
