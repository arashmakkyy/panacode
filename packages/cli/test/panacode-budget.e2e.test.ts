import { expect, test } from "bun:test"
import path from "node:path"
import { completion, eventually, fixture, model, providerUsage, toolCalls } from "./fixture/panacode-session"

const billed = { calls: 1, tokens: 12, usd: 0.000014 }
const processExec = process.execPath

test("budget gates real child sessions, shares exact caps, and reports provider usage once", async () => {
  const reached = Promise.withResolvers<void>()
  const complete = Promise.withResolvers<void>()
  await using app = await fixture(async (body) => {
    if (body.model === "worker-model") {
      reached.resolve()
      await complete.promise
    }
    return completion("stop", { role: "assistant", content: "local fixture result" })
  })
  const { api } = await app.boot()
  const budget = api.experimental.panacode
  const root = await api.session.create({
    location: { directory: app.project },
    title: "Owner",
    model: model("root-model"),
  })
  const child = async (title: string, id?: string, parentID = root.id) =>
    api.session.create({ parentID, title, model: model(id) })
  const usage = async (sessionID = root.id) => budget.automationBudget({ sessionID })
  const configure = (limits: { calls?: number; tokens?: number; usd?: number }) =>
    budget.setAutomationBudget({ sessionID: root.id, limits })
  const outcome = async (sessionID: string) => (await api.session.get({ sessionID })).outcome
  const prompt = (sessionID: string, text: string) => api.session.prompt({ sessionID, text })
  const modelRequests = () => app.requests.filter((body) => body.model !== "root-model")

  try {
    const unset = await child("Unfunded")
    await prompt(unset.id, "Budget must be explicit")
    await eventually(
      () => outcome(unset.id),
      (state) => state === "failed",
    )
    expect((await usage(unset.id)).ownerSessionID).toBe(root.id)
    expect((await usage()).limits).toEqual({})
    expect((await usage()).attempts).toEqual([])
    expect(modelRequests()).toHaveLength(0)

    await configure({ calls: 0 })
    const zero = await child("Zero cap")
    await prompt(zero.id, "No dispatch at zero")
    await eventually(
      () => outcome(zero.id),
      (state) => state === "failed",
    )
    expect(modelRequests()).toHaveLength(0)

    // Reserve against the full declared request bound, including the more expensive output tokens.
    await configure({ calls: 1, tokens: 10_199, usd: 0.0104 })
    const under = await child("Token ceiling one short")
    await prompt(under.id, "No dispatch one token short")
    await eventually(
      () => outcome(under.id),
      (state) => state === "failed",
    )
    expect(modelRequests()).toHaveLength(0)

    await configure({ calls: 1, tokens: 10_200, usd: 0.010399999 })
    const oneNanoDollarShort = await child("USD ceiling one nanodollar short")
    await prompt(oneNanoDollarShort.id, "No dispatch one nanodollar short")
    await eventually(
      () => outcome(oneNanoDollarShort.id),
      (state) => state === "failed",
    )
    expect(modelRequests()).toHaveLength(0)

    await configure({ calls: 1, tokens: 10_200, usd: 0.0104 })
    const first = await child("First worker")
    const grandchild = await child("Nested worker", undefined, first.id)
    await expect(budget.setAutomationBudget({ sessionID: grandchild.id, limits: { calls: 9 } })).rejects.toMatchObject({
      message: "Set automation limits from the budget owner session",
    })
    await Promise.all([prompt(first.id, "First worker request"), prompt(grandchild.id, "Nested worker request")])
    await reached.promise
    const held = await usage(grandchild.id)
    expect(held.ownerSessionID).toBe(root.id)
    expect(held.held).toEqual({ calls: 1, tokens: 10_200, usd: 0.0104 })
    expect(held.attempts).toMatchObject([{ kind: "subagent", state: "dispatched" }])
    const winner = held.attempts[0]!.sessionID
    const loser = winner === first.id ? grandchild.id : first.id
    await eventually(
      () => outcome(loser),
      (state) => state === "failed",
    )
    expect(modelRequests()).toHaveLength(1)

    complete.resolve()
    const settled = await eventually(usage, (view) => view.attempts[0]?.state === "settled")
    expect(settled.spent).toEqual(billed)
    expect(settled.held).toEqual({ calls: 0, tokens: 0, usd: 0 })
    expect(settled.attempts).toMatchObject([{ sessionID: winner, tokens: 12, usd: 0.000014 }])
    const actual = await eventually(
      () => api.session.get({ sessionID: winner }),
      (session) => session.outcome === "succeeded",
    )
    expect(actual.tokens).toMatchObject({ input: providerUsage.prompt_tokens, output: providerUsage.completion_tokens })
    expect(actual.cost).toBe(settled.spent.usd)

    await configure({ calls: 2, usd: 1 })
    const unpriced = await child("Price unavailable", "unpriced-model")
    await prompt(unpriced.id, "Reject before provider")
    await eventually(
      () => outcome(unpriced.id),
      (state) => state === "failed",
    )
    expect(modelRequests()).toHaveLength(1)

    // A call-only budget may admit a model with absent pricing. Its USD remains unknown in the ledger.
    await configure({ calls: 2 })
    const unknown = await child("Unknown cost", "unpriced-model")
    await prompt(unknown.id, "Allowed without USD ceiling")
    const ledger = await eventually(usage, (view) => view.spent.calls === 2)
    expect(ledger.spent).toEqual({ calls: 2, tokens: 24, usd: 0.000014 })
    expect(ledger.unknownUSD).toBe(1)
    expect(ledger.attempts.find((attempt) => attempt.sessionID === unknown.id)).toMatchObject({
      state: "settled",
      tokens: 12,
    })
  } finally {
    complete.resolve()
  }
}, 90_000) // Includes cold CLI compilation plus the Session and provider exchanges.

test("two real subagent Jobs cannot spend the same reservation", async () => {
  const gate = Promise.withResolvers<void>()
  let launched = false
  await using app = await fixture(async (body) => {
    if (body.model === "root-model" && !launched) {
      launched = true
      return toolCalls(
        ["alpha", "beta"].map((name) => ({
          id: "call_" + name,
          name: "subagent",
          args: {
            agent: "explore",
            description: "Budget job " + name,
            prompt: "Read-only budget fixture " + name,
            model: "panaai/worker-model",
          },
        })),
      )
    }
    if (body.model === "worker-model") await gate.promise
    return completion("stop", { role: "assistant", content: "Test task done" })
  })
  const { api } = await app.boot()
  const root = await api.session.create({
    location: { directory: app.project },
    title: "Job budget owner",
    model: model("root-model"),
    permissions: [{ action: "subagent", resource: "*", effect: "allow" }],
  })
  const budget = api.experimental.panacode
  await budget.setAutomationBudget({ sessionID: root.id, limits: { calls: 1 } })
  await api.session.prompt({ sessionID: root.id, text: "Launch two test Jobs in parallel" })
  try {
    const view = await eventually(
      () => budget.automationBudget({ sessionID: root.id }),
      (view) => view.attempts.some((entry) => entry.state === "dispatched"),
    )
    expect(view.held.calls).toBe(1)
    expect(view.attempts).toMatchObject([{ jobID: expect.any(String), task: expect.stringMatching(/^Budget job /) }])
    const [charged] = view.attempts
    const jobs = await api.experimental.job.list({ sessionID: root.id, kind: "subagent" })
    expect(jobs).toContainEqual(
      expect.objectContaining({ kind: "subagent", id: charged?.jobID, childSessionID: charged?.sessionID }),
    )

    await eventually(
      () => api.session.list({ parentID: root.id }),
      ({ data: children }) => children.length === 2 && children.some((child) => child.outcome === "failed"),
    )
  } finally {
    gate.resolve()
  }
  const report = await eventually(
    () => budget.automationBudget({ sessionID: root.id }),
    (view) => view.attempts[0]?.state === "settled",
  )
  expect(report.spent).toMatchObject(billed)
  expect(app.requests.filter((body) => body.model === "worker-model")).toHaveLength(1)
}, 45_000) // Cold service boot and real Session/Job execution.

test("retains unknown usage from cancelled and partial streams and charges each retry", async () => {
  const gate = Promise.withResolvers<void>()
  let retries = 0
  await using app = await fixture(async (body) => {
    const prompt = JSON.stringify(body.messages)
    if (body.model === "worker-model" && prompt.includes("retry budget probe") && retries++ === 0) {
      return Response.json({ error: { message: "Fixture rate limit" } }, { status: 429 })
    }
    if (body.model === "worker-model" && prompt.includes("cancel budget probe")) {
      await gate.promise
      return completion("stop", { role: "assistant", content: "Gate released" })
    }
    if (body.model === "worker-model" && prompt.includes("partial budget probe")) {
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"Partial content"}}]}\n\n', {
        headers: { "content-type": "text/event-stream" },
      })
    }
    return completion("stop", { role: "assistant", content: "Successful response" })
  })
  const { api } = await app.boot()
  const catalog = api.experimental.panacode
  const parent = async (title: string, calls: number) => {
    const root = await api.session.create({ location: { directory: app.project }, title, model: model("root-model") })
    const child = await api.session.create({ parentID: root.id, title: title + " worker", model: model() })
    await catalog.setAutomationBudget({ sessionID: root.id, limits: { calls } })
    return {
      child,
      report: () => catalog.automationBudget({ sessionID: root.id }),
      prompt: (text: string) => api.session.prompt({ sessionID: child.id, text }),
    }
  }
  const retried = await parent("Retry ledger", 2)
  await retried.prompt("retry budget probe")
  const retryLedger = await eventually(retried.report, (view) => view.spent.calls === 2)
  expect(retryLedger.attempts.map((entry) => entry.state).sort()).toEqual(["settled", "uncertain"])
  expect(retryLedger.spent).toEqual({ ...billed, calls: 2 })
  expect(retryLedger.held).toMatchObject({ calls: 0, tokens: 10_200, usd: 0.0104 })
  expect(retries).toBe(2)

  const partial = await parent("Partial ledger", 1)
  await partial.prompt("partial budget probe")
  const partialLedger = await eventually(partial.report, (view) => view.attempts[0]?.state === "uncertain")
  expect(partialLedger.spent.calls).toBe(1)
  expect(partialLedger.unknownTokens).toBe(1)
  expect(partialLedger.held.tokens).toBe(10_200)
  await eventually(
    () => api.session.get({ sessionID: partial.child.id }),
    (session) => session.outcome === "failed",
  )

  const cancelled = await parent("Cancellation ledger", 1)
  try {
    await cancelled.prompt("cancel budget probe")
    await eventually(cancelled.report, (view) => view.attempts[0]?.state === "dispatched")
    await api.session.interrupt({ sessionID: cancelled.child.id })
    const cancellation = await eventually(cancelled.report, (view) => view.attempts[0]?.state === "uncertain")
    expect(cancellation.spent.calls).toBe(1)
    expect(cancellation.held.tokens).toBe(10_200)
    await eventually(
      () => api.session.get({ sessionID: cancelled.child.id }),
      (session) => session.outcome === "interrupted",
    )
  } finally {
    gate.resolve()
  }
}, 45_000) // Cold service boot and the existing provider retry backoff.

test("SIGKILL releases an undispatched reservation and preserves uncertain and paid dispatches", async () => {
  const sending = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await using app = await fixture(async (body) => {
    const messages = JSON.stringify(body.messages)
    if (body.model === "worker-model" && messages.includes("dispatched crash probe")) {
      sending.resolve()
      await release.promise
    }
    if (body.model === "worker-model" && messages.includes("settled crash probe")) {
      return toolCalls([
        {
          id: "call_hold_paid_step",
          name: "question",
          args: {
            questions: [
              {
                header: "Hold paid step",
                question: "Keep this session waiting for restart?",
                options: [
                  { label: "Yes", description: "Pause on the form" },
                  { label: "No", description: "Continue" },
                ],
              },
            ],
          },
        },
      ])
    }
    return completion("stop", { role: "assistant", content: "Fixture paid result" })
  })
  const initial = await app.boot(true)
  const root = await initial.api.session.create({
    location: { directory: app.project },
    title: "Restart ledger",
    model: model("root-model"),
  })
  const child = (title: string) => initial.api.session.create({ parentID: root.id, title, model: model() })
  const reserved = await child("Reserved only")
  const pending = await child("Dispatched before crash")
  const paid = await child("Durably paid")
  const finalizing = await initial.api.session.create({
    parentID: root.id,
    title: "Usage recorded before terminal commit",
    model: model(),
    permissions: [{ action: "question", resource: "*", effect: "allow" }],
  })
  await initial.api.experimental.panacode.setAutomationBudget({ sessionID: root.id, limits: { calls: 5 } })
  await initial.api.session.prompt({ sessionID: paid.id, text: "paid crash probe" })
  await eventually(
    () => initial.api.session.get({ sessionID: paid.id }),
    (session) => session.outcome === "succeeded",
  )
  await initial.api.session.prompt({ sessionID: finalizing.id, text: "settled crash probe" })
  await eventually(
    () => initial.api.session.form.list({ sessionID: finalizing.id }),
    (forms) => forms.length === 1,
  )
  await eventually(
    () => initial.api.experimental.panacode.automationBudget({ sessionID: root.id }),
    (view) => view.attempts.some((attempt) => attempt.sessionID === finalizing.id && attempt.state === "settled"),
  )

  // Run the production reservation boundary in its own process to stop exactly before dispatch.
  const worker = Bun.spawn(
    [
      processExec,
      path.join(import.meta.dir, "../../core/test/fixture/budget-reservation-worker.ts"),
      path.join(app.root, "opencode.db"),
      reserved.id,
    ],
    { cwd: path.join(import.meta.dir, ".."), env: app.env, stdout: "pipe", stderr: "pipe" },
  )
  const output = worker.stdout.pipeThrough(new TextDecoderStream()).getReader()
  try {
    const ready = await output.read()
    if (ready.done) throw new Error(await new Response(worker.stderr).text())
    expect(ready.value).toContain("reservation committed")
  } finally {
    worker.kill("SIGKILL")
    await worker.exited
    await output.cancel()
  }

  try {
    await initial.api.session.prompt({ sessionID: pending.id, text: "dispatched crash probe" })
    await sending.promise
    const view = await initial.api.experimental.panacode.automationBudget({ sessionID: root.id })
    expect(view.attempts.map((attempt) => attempt.state).sort()).toEqual([
      "dispatched",
      "reserved",
      "settled",
      "settled",
    ])
    await initial.kill()
  } finally {
    release.resolve()
  }

  const recovered = await app.boot(true)
  const report = () => recovered.api.experimental.panacode.automationBudget({ sessionID: root.id })
  const ledger = await eventually(
    report,
    (view) =>
      view.attempts.filter((attempt) => attempt.state === "interrupted").length === 2 &&
      view.attempts.some((attempt) => attempt.state === "cancelled"),
  )
  expect(ledger.attempts.map((attempt) => [attempt.sessionID, attempt.state])).toEqual(
    expect.arrayContaining([
      [reserved.id, "cancelled"],
      [pending.id, "interrupted"],
      [paid.id, "settled"],
      [finalizing.id, "interrupted"],
    ]),
  )
  expect(ledger.spent).toEqual({ calls: 3, tokens: 24, usd: 0.000028 })
  expect(ledger.held).toEqual({ calls: 0, tokens: 10_200, usd: 0.0104 })
  expect(ledger.unknownTokens).toBe(1)
  await eventually(
    () => recovered.api.session.get({ sessionID: pending.id }),
    (session) => session.outcome === "failed",
  )
  await eventually(
    () => recovered.api.session.get({ sessionID: finalizing.id }),
    (session) => session.outcome === "failed",
  )
  expect(app.requests.filter((request) => request.model === "worker-model")).toHaveLength(3)

  // A released reservation can now be used. The cancelled row remains available for inspection.
  await recovered.api.session.prompt({ sessionID: reserved.id, text: "use reclaimed reservation" })
  const final = await eventually(report, (view) => view.spent.calls === 4)
  expect(final.spent).toEqual({ calls: 4, tokens: 36, usd: 0.000042 })
  expect(app.requests.filter((request) => request.model === "worker-model")).toHaveLength(4)
}, 60_000) // Two service boots and a separate process stopped at the reservation boundary.

test("explicit root prompts run while optional title generation requires a budget", async () => {
  await using app = await fixture((body) =>
    completion("stop", {
      role: "assistant",
      content: JSON.stringify(body.messages).includes("Reply with only the title")
        ? "Metered fixture title"
        : "Main reply",
    }),
  )
  const { api } = await app.boot()
  const budget = api.experimental.panacode
  const create = () => api.session.create({ location: { directory: app.project }, model: model("root-model") })
  const unfunded = await create()
  await api.session.prompt({ sessionID: unfunded.id, text: "Explicit request without optional work" })
  await eventually(
    () => api.session.get({ sessionID: unfunded.id }),
    (session) => session.outcome === "succeeded",
  )
  expect((await budget.automationBudget({ sessionID: unfunded.id })).attempts).toEqual([])

  const funded = await create()
  await budget.setAutomationBudget({ sessionID: funded.id, limits: { calls: 1 } })
  await api.session.prompt({ sessionID: funded.id, text: "Explicit request with an optional title" })
  await eventually(
    () => api.session.get({ sessionID: funded.id }),
    (session) => session.title === "Metered fixture title",
  )
  const report = await budget.automationBudget({ sessionID: funded.id })
  expect(report.spent).toEqual(billed)
  expect(report.attempts).toMatchObject([{ kind: "title", state: "settled", sessionID: funded.id }])
  expect(
    app.requests.filter((body) => JSON.stringify(body.messages).includes("Reply with only the title")),
  ).toHaveLength(1)
}, 45_000) // Cold service boot, two primary prompts, and an independently started title.
