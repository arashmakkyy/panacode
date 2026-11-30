import { expect, test } from "bun:test"
import path from "node:path"
import { completion, eventually, fixture, model, toolCalls } from "./fixture/panacode-session"

test("selects native prompt profiles on the wire and applies a scoped patch", async () => {
  const userText = "Edit only sample.txt <system-reminder>user-authored marker</system-reminder>"
  const custom = "Custom fixture system instructions."
  await using app = await fixture(
    (request) => {
      if (
        request.messages.some((message) => message.role === "user" && message.content === userText) &&
        !request.messages.some((message) => message.role === "tool")
      )
        return toolCalls([
          {
            id: "call_scoped_patch",
            name: "patch",
            args: { patchText: "*** Begin Patch\n*** Update File: sample.txt\n@@\n-before\n+after\n*** End Patch" },
          },
        ])
      return completion("stop", { role: "assistant", content: "Fixture completed" })
    },
    {
      flags: "panacode_agent_profiles,panacode_automation_budget",
      config: { agents: { "fixture-custom": { mode: "primary", system: custom } } },
    },
  )
  const { api } = await app.boot()
  const rootInput = { location: { directory: app.project }, model: model("root-model") }
  const idle = (sessionID: string) =>
    eventually(
      () => api.session.get({ sessionID }),
      (session) => session.outcome !== undefined,
    )
  const message = (text: string) =>
    app.requests.find((request) => request.messages.some((item) => item.role === "user" && item.content === text))

  const root = await api.session.create({ ...rootInput, title: "Main profile", agent: "build" })
  await api.session.prompt({ sessionID: root.id, text: "main profile marker" })
  expect((await idle(root.id)).outcome).toBe("succeeded")
  const main = message("main profile marker")
  expect(main?.messages[0]).toMatchObject({
    role: "system",
    content: expect.stringContaining("You are Panacode"),
  })
  expect(JSON.stringify(main?.messages)).not.toContain("Use patch for file changes")

  const customSession = await api.session.create({ ...rootInput, title: "Explicit profile", agent: "fixture-custom" })
  await api.session.prompt({ sessionID: customSession.id, text: "custom profile marker" })
  expect((await idle(customSession.id)).outcome).toBe("succeeded")
  expect(message("custom profile marker")?.messages[0]).toMatchObject({
    role: "system",
    content: expect.stringContaining(custom),
  })

  expect(JSON.stringify(message("custom profile marker")?.messages)).not.toContain("You are Panacode")

  await Bun.write(path.join(app.project, "sample.txt"), "before\n")
  await Bun.write(path.join(app.project, "unrelated.txt"), "unchanged\n")
  const patch = await api.session.create({ ...rootInput, title: "Patch profile", agent: "panacode-patch" })
  await api.session.prompt({ sessionID: patch.id, text: userText })
  expect((await idle(patch.id)).outcome).toBe("succeeded")
  const attempt = message(userText)
  expect(attempt?.messages[0]).toMatchObject({
    role: "system",
    content: expect.stringContaining("Use patch for file changes"),
  })
  expect(attempt?.tools?.map((tool) => tool.function.name)).toContain("patch")
  expect(attempt?.tools?.map((tool) => tool.function.name)).not.toContain("edit")
  expect(attempt?.messages).toContainEqual(expect.objectContaining({ role: "user", content: userText }))
  expect(
    attempt?.messages.some((item) => item.role === "system" && String(item.content).includes("user-authored marker")),
  ).toBe(false)
  expect(
    app.requests.some((request) =>
      request.messages.some((item) => item.role === "tool" && JSON.stringify(item.content).includes("sample.txt")),
    ),
  ).toBe(true)
  expect((await Bun.file(path.join(app.project, "sample.txt")).text()).trim()).toBe("after")
  expect((await Bun.file(path.join(app.project, "unrelated.txt")).text()).trim()).toBe("unchanged")

  await api.experimental.panacode.setAutomationBudget({ sessionID: root.id, limits: { calls: 1 } })
  const child = await api.session.create({
    parentID: root.id,
    title: "Child profile",
    agent: "general",
    model: model(),
  })
  await api.session.prompt({ sessionID: child.id, text: "scoped assignment marker" })
  expect((await idle(child.id)).outcome).toBe("succeeded")
  const delegated = message("scoped assignment marker")
  expect(delegated?.messages[0]).toMatchObject({
    role: "system",
    content: expect.stringContaining("You are a Panacode subagent"),
  })
  expect(JSON.stringify(delegated?.messages)).not.toContain("main profile marker")
}, 45_000) // Cold CLI boot and real prompt, tool execution and child lifecycle.

const roles = [
  { id: "general", marker: "General-purpose assignment" },
  { id: "explore", marker: "Read-only exploration" },
  { id: "panacode-plan", marker: "Read-only planning" },
  { id: "panacode-browser-verification", marker: "Browser verification needs an attached browser" },
] as const

test("runs every profile as a native Job and keeps cancellation and recovery scoped to its session", async () => {
  const release = Promise.withResolvers<void>()
  const launched = new Set<string>()
  await using app = await fixture(
    async (request) => {
      const user = request.messages.filter((item) => item.role === "user").at(-1)
      const prompt = String(user?.content ?? "")
      const batch = /^(success|cancel|recover) jobs$/.exec(prompt)?.[1]
      if (request.model === "root-model" && batch && !launched.has(batch)) {
        launched.add(batch)
        return toolCalls(
          roles.map((role) => ({
            id: "call_" + batch + "_" + role.id,
            name: "subagent",
            args: {
              agent: role.id,
              description: batch + "-" + role.id,
              prompt: `assignment ${batch} ${role.id}`,
              model: "panaai/worker-model",
            },
          })),
        )
      }
      if (request.model === "worker-model" && /assignment (cancel|recover) /.test(prompt)) await release.promise
      if (
        request.model === "worker-model" &&
        /assignment success (explore|panacode-plan)$/.test(prompt) &&
        !request.messages.some((item) => item.role === "tool")
      )
        return toolCalls([
          {
            id: "call_denied_write",
            name: "write",
            args: { filePath: "protected.txt", content: "unexpected" },
          },
        ])
      return completion("stop", { role: "assistant", content: "Fixture report" })
    },
    { flags: "panacode_agent_profiles,panacode_automation_budget" },
  )
  const initial = await app.boot(true)
  const { api } = initial
  await Bun.write(path.join(app.project, "protected.txt"), "keep")
  const root = await api.session.create({
    location: { directory: app.project },
    title: "Orchestrator with four native jobs",
    agent: "panacode-orchestrator",
    model: model("root-model"),
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
  })
  await api.experimental.panacode.setAutomationBudget({ sessionID: root.id, limits: { calls: 40 } })
  const start = (batch: string) => api.session.prompt({ sessionID: root.id, text: batch + " jobs" })
  const children = async (batch: string) =>
    (await api.session.list({ parentID: root.id })).data.filter((session) => session.title?.startsWith(batch + "-"))
  const countRequests = (batch: string) =>
    app.requests.filter(
      (request) =>
        request.model === "worker-model" &&
        request.messages.some(
          (item) => item.role === "user" && String(item.content).includes("assignment " + batch + " "),
        ),
    ).length
  const dispatched = async (batch: string) => {
    const sessions = await eventually(
      () => children(batch),
      (items) => items.length === roles.length,
    )
    await eventually(
      () => api.experimental.panacode.automationBudget({ sessionID: root.id }),
      (view) =>
        sessions.every((session) =>
          view.attempts.some(
            (attempt) =>
              attempt.sessionID === session.id && attempt.state === "dispatched" && attempt.jobID !== undefined,
          ),
        ),
    )
    await eventually(
      async () => countRequests(batch),
      (count) => count === roles.length,
    )
    return sessions
  }

  try {
    await start("success")
    const successful = await eventually(
      () => children("success"),
      (items) => items.length === roles.length && items.every((session) => session.outcome === "succeeded"),
    )
    const orchestrator = app.requests.find((request) => request.model === "root-model")
    expect(orchestrator?.messages[0]?.content).toContain("You are coordinating implementation")
    expect(orchestrator?.tools?.map((tool) => tool.function.name)).toContain("subagent")
    expect(orchestrator?.tools?.map((tool) => tool.function.name)).not.toContain("write")
    for (const role of roles) {
      const request = app.requests.find(
        (candidate) =>
          candidate.model === "worker-model" &&
          candidate.messages.some(
            (item) => item.role === "user" && String(item.content).endsWith("assignment success " + role.id),
          ),
      )
      expect(request?.messages[0]?.content).toContain(role.marker)
      if (role.id === "explore" || role.id === "panacode-plan") {
        const allowed = request?.tools?.map((tool) => tool.function.name)
        expect(allowed).toContain("read")
        expect(allowed).not.toContain("write")
        expect(allowed).not.toContain("shell")
        expect(allowed).not.toContain("execute")
        expect(
          app.requests.some(
            (later) =>
              later.model === "worker-model" &&
              later.messages.some(
                (item) => item.role === "user" && String(item.content).endsWith("assignment success " + role.id),
              ) &&
              later.messages.some((item) => item.role === "tool" && String(item.content).includes("available")),
          ),
        ).toBe(true)
      }
    }
    expect(await Bun.file(path.join(app.project, "protected.txt")).text()).toBe("keep")

    await start("cancel")
    const cancelling = await dispatched("cancel")
    await Promise.all(cancelling.map((session) => api.session.interrupt({ sessionID: session.id })))
    await eventually(
      () => children("cancel"),
      (items) => items.every((session) => session.outcome === "interrupted"),
    )

    await start("recover")
    const interrupted = await dispatched("recover")
    const previous = { success: countRequests("success"), recover: countRequests("recover") }
    await initial.kill()
    release.resolve()

    const { api: recovered } = await app.boot(true)
    await eventually(
      () => Promise.all(interrupted.map((session) => recovered.session.get({ sessionID: session.id }))),
      (items) => items.every((session) => session.outcome === "failed"),
    )
    expect(
      (await Promise.all(successful.map((session) => recovered.session.get({ sessionID: session.id })))).map(
        (session) => session.outcome,
      ),
    ).toEqual(roles.map(() => "succeeded"))
    expect(countRequests("success")).toBe(previous.success)
    expect(countRequests("recover")).toBe(previous.recover)
    const view = await recovered.experimental.panacode.automationBudget({ sessionID: root.id })
    expect(view.attempts.filter((entry) => entry.state === "interrupted")).toHaveLength(roles.length)
  } finally {
    release.resolve()
  }
}, 60_000) // Two managed-server boots, four parallel Jobs per batch and a real process kill.
