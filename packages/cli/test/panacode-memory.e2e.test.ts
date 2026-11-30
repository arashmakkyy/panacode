import { expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client"
import { PanacodeMemory } from "@opencode/schema/panacode-memory"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { completion, eventually, fixture, model, type ProviderRequest } from "./fixture/panacode-session"

const flags = "panacode_memory,panacode_automation_budget"
const sessionModel = model("root-model")

const stage = (request: ProviderRequest) =>
  /^Panacode memory ([a-z0-9-]+)/.exec(String(request.messages[0]?.content ?? ""))?.[1]

const output = (text: string) => completion("stop", { role: "assistant", content: text })
const notes = (...texts: string[]) => output(JSON.stringify({ notes: texts }))

async function memoryFor(api: OpenCodeClient, sessionID: string, directory: string) {
  const rpc = api.rpc(PanacodeMemory.Definition)
  const input = { sessionID }
  const request = { location: { directory } }
  await eventually(
    () =>
      rpc.state(input, request).catch((error: unknown) => {
        if (error && typeof error === "object" && "type" in error && error.type === "rpc.unavailable") return null
        throw error
      }),
    (state) => state !== null,
  )
  return {
    state: () => rpc.state(input, request),
    enable: (automatic?: PanacodeMemory.Automatic) => rpc.configure({ ...input, enabled: true, automatic }, request),
    disable: () => rpc.configure({ ...input, enabled: false }, request),
    clear: () => rpc.clear(input, request),
    run: (mode: PanacodeMemory.Mode) => rpc.run({ ...input, mode }, request),
  }
}

async function exchange(api: OpenCodeClient, sessionID: string, text: string) {
  const previous = (await api.session.get({ sessionID })).time.idle ?? 0
  await api.session.prompt({ sessionID, text })
  return eventually(
    () => api.session.get({ sessionID }),
    (session) => (session.time.idle ?? 0) > previous,
  )
}

test("runs six memory modes and preserves project-scoped memory and source positions after restart", async () => {
  const dispatches: { mode: string; request: ProviderRequest }[] = []
  await using app = await fixture(
    (request) => {
      const mode = stage(request)
      if (!mode) return output("The project answer is recorded.")
      dispatches.push({ mode, request })
      switch (mode) {
        case "flush":
          return notes("Use UTC dates")
        case "delta-flush":
          return notes("use utc dates", "Keep ledger IDs")
        case "dream":
          return notes("Keep ledger IDs and use UTC dates")
        case "v2-capture":
          return JSON.stringify(request.messages).includes("final capture detail")
            ? notes("Use EUR totals")
            : notes("Staging only", "Separate release reports")
        case "batch-dream":
          return notes("Keep staging reports separate")
        case "v2-dream":
          return notes("Show EUR totals")
        default:
          return output("Unknown mode")
      }
    },
    { flags },
  )
  const first = await app.boot(true)
  const { api } = first
  const { id: sessionID } = await api.session.create({
    location: { directory: app.project },
    model: sessionModel,
    title: "Memory lifecycle",
  })
  const memory = await memoryFor(api, sessionID, app.project)
  expect(await memory.state()).toMatchObject({ enabled: false, entries: [] })
  expect((await memory.run("flush")).status).toBe("rejected")
  await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 12 } })
  await memory.enable("manual")
  expect((await exchange(api, sessionID, "first capture detail uses UTC")).outcome).toBe("succeeded")
  expect(await memory.run("flush")).toMatchObject({
    status: "applied",
    entries: [{ mode: "flush", status: "memory", text: "Use UTC dates", sessionID }],
  })
  expect((await memory.run("flush")).status).toBe("skipped")
  await exchange(api, sessionID, "second capture detail keeps ledger IDs")
  const concurrent = await Promise.all([memory.run("delta-flush"), memory.run("delta-flush")])
  expect(concurrent.map((item) => item.status).sort()).toEqual(["applied", "skipped"])
  expect(concurrent.find((item) => item.status === "applied")?.entries.map((item) => item.text)).toEqual([
    "Keep ledger IDs",
  ])
  const delta = JSON.stringify(dispatches.find((item) => item.mode === "delta-flush")?.request.messages)
  expect(delta).toContain("second capture detail")
  expect(delta).not.toContain("first capture detail")
  expect((await memory.run("dream")).entries.map((item) => item.text)).toEqual(["Keep ledger IDs and use UTC dates"])
  expect(await memory.run("v2-capture")).toMatchObject({
    status: "applied",
    entries: [
      { status: "observation", text: "Staging only" },
      { status: "observation", text: "Separate release reports" },
    ],
  })
  expect((await memory.run("batch-dream")).entries).toMatchObject([
    { status: "memory", text: "Keep staging reports separate" },
  ])
  await exchange(api, sessionID, "final capture detail about EUR")
  expect((await memory.run("v2-capture")).entries).toMatchObject([{ status: "observation", text: "Use EUR totals" }])
  expect((await memory.run("v2-dream")).entries).toMatchObject([{ status: "memory", text: "Show EUR totals" }])
  expect((await memory.run("batch-dream")).status).toBe("skipped")
  const before = await memory.state()
  expect(before.entries.filter((item) => item.status === "archived")).toHaveLength(5)
  const batch = JSON.stringify(dispatches.find((item) => item.mode === "batch-dream")?.request.messages)
  expect(batch).toContain("Staging only")
  expect(batch).toContain("Separate release reports")
  expect(dispatches.every((item) => item.request.messages.length === 2 && !item.request.tools?.length)).toBe(true)
  expect(
    (await api.experimental.panacode.automationBudget({ sessionID })).attempts.map((item) => item.task).sort(),
  ).toEqual(dispatches.map((item) => "Memory " + item.mode).sort())

  await first.kill()
  const { api: restarted } = await app.boot(true)
  const restored = await memoryFor(restarted, sessionID, app.project)
  expect(await restored.state()).toEqual(before)
  expect((await restored.run("v2-capture")).status).toBe("skipped")
  const peer = await restarted.session.create({
    location: { directory: app.project },
    model: sessionModel,
    title: "Same project",
  })
  await exchange(restarted, peer.id, "read memory in my project")
  expect(
    JSON.stringify(
      app.requests.find((item) => JSON.stringify(item.messages).includes("read memory in my project"))?.messages,
    ),
  ).toContain("Keep staging reports separate")

  const otherDirectory = path.join(app.root, "other-project")
  await mkdir(otherDirectory)
  const other = await restarted.session.create({
    location: { directory: otherDirectory },
    model: sessionModel,
    title: "Other project",
  })
  expect(await (await memoryFor(restarted, other.id, otherDirectory)).state()).toMatchObject({
    enabled: false,
    entries: [],
  })
  expect(await (await memoryFor(restarted, sessionID, otherDirectory)).state()).toMatchObject({
    enabled: false,
    entries: [],
  })
  await exchange(restarted, other.id, "read memory in another project")
  expect(
    JSON.stringify(
      app.requests.find((item) => JSON.stringify(item.messages).includes("read memory in another project"))?.messages,
    ),
  ).not.toContain("Keep staging reports separate")
}, 60_000)

test("rejects zero budget, retries invalid results and fences a capture when memory is cleared", async () => {
  const inFlight = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let captures = 0
  await using app = await fixture(
    async (request) => {
      if (!stage(request)) return output("Handled.")
      captures++
      if (captures === 1) return output("Invalid result with no structured notes")
      if (captures === 3) {
        inFlight.resolve()
        await release.promise
      }
      return notes("Private preference retained locally")
    },
    { flags },
  )
  const { api } = await app.boot()
  const { id: sessionID } = await api.session.create({
    location: { directory: app.project },
    model: sessionModel,
    title: "Delete memory",
  })
  const memory = await memoryFor(api, sessionID, app.project)
  await memory.enable()
  await exchange(api, sessionID, "private preference original")
  await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 0 } })
  expect(await memory.run("flush")).toMatchObject({
    status: "rejected",
    reason: expect.stringContaining("insufficient automation budget"),
  })
  expect(captures).toBe(0)
  await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 6 } })
  expect(await memory.run("flush")).toMatchObject({
    status: "rejected",
    reason: expect.stringContaining("invalid memory result"),
  })
  expect((await memory.state()).entries).toEqual([])
  expect(await memory.run("flush")).toMatchObject({
    status: "applied",
    entries: [{ text: "Private preference retained locally" }],
  })

  await using otherProfile = await fixture(() => output("Other profile"), { flags })
  const { api: other } = await otherProfile.boot()
  const peer = await other.session.create({
    location: { directory: app.project },
    model: sessionModel,
    title: "Same path different profile",
  })
  const privateState = await memoryFor(other, peer.id, app.project)
  await privateState.enable()
  expect((await privateState.state()).entries).toEqual([])
  await exchange(other, peer.id, "check cross-profile memory")
  expect(JSON.stringify(otherProfile.requests)).not.toContain("Private preference retained locally")

  await memory.disable()
  expect(await memory.state()).toMatchObject({ enabled: false, entries: [] })
  expect((await memory.run("dream")).status).toBe("rejected")
  await memory.enable()
  await exchange(api, sessionID, "new work before erasure")
  const pending = memory.run("delta-flush")
  try {
    await Promise.race([
      inFlight.promise,
      Bun.sleep(9_000).then(() => {
        throw new Error("The capture did not reach the provider")
      }),
    ])
    expect(await memory.clear()).toMatchObject({ enabled: true, entries: [] })
  } finally {
    release.resolve()
  }
  expect(await pending).toMatchObject({ status: "skipped", entries: [] })
  expect((await memory.run("flush")).status).toBe("skipped")
  expect(captures).toBe(3)
  await exchange(api, sessionID, "check erased local memory")
  const after = app.requests.find((item) => JSON.stringify(item.messages).includes("check erased local memory"))
  expect(JSON.stringify(after?.messages)).not.toContain("Historical project memory")
}, 60_000)

test("captures before compaction and consolidates automatically once the v2 queue reaches its eligibility gate", async () => {
  const operations: string[] = []
  await using app = await fixture(
    (request) => {
      const mode = stage(request)
      const input = JSON.stringify(request.messages)
      if (mode) operations.push(mode)
      switch (mode) {
        case "flush":
          return notes("Legacy preference")
        case "v2-capture":
          return notes(
            ...Array.from(
              { length: 10 },
              (_, index) => (input.includes("second v2 work") ? "Second " : "First ") + index,
            ),
          )
        case "v2-dream":
          return notes("Consolidated twenty observations")
      }
      if (input.includes("You MUST summarize the conversation") || input.includes("Update the existing checkpoint"))
        return output("## Objective\n- Exercise compaction\n## Work State\n- Recording the test context")
      return output("The work is settled.")
    },
    { flags, config: { compaction: { auto: false, keep: { tokens: 0 } } } },
  )
  const { api } = await app.boot()
  const open = async (title: string) => {
    const { id } = await api.session.create({ location: { directory: app.project }, model: sessionModel, title })
    await api.experimental.panacode.setAutomationBudget({ sessionID: id, limits: { calls: 10 } })
    return id
  }
  const first = await open("Legacy pre-compaction memory")
  const legacy = await memoryFor(api, first, app.project)
  await legacy.enable("legacy")
  await exchange(api, first, "legacy user work")
  expect(operations).toEqual([])
  const compact = await api.session.compact({ sessionID: first })
  await eventually(legacy.state, (state) => state.entries.some((item) => item.mode === "flush"))
  await eventually(
    () => api.session.message.get({ sessionID: first, messageID: compact.id }),
    (message) => message.type === "compaction" && message.status === "completed",
  )
  expect(operations).toEqual(["flush"])

  const second = await open("Automatic v2 memory")
  const v2 = await memoryFor(api, second, app.project)
  await v2.enable("v2")
  await exchange(api, second, "first v2 work")
  expect(operations).toEqual(["flush", "v2-capture"])
  expect((await v2.state()).entries.filter((item) => item.status === "observation")).toHaveLength(10)
  await exchange(api, second, "second v2 work")
  const state = await eventually(v2.state, (value) => value.entries.some((item) => item.mode === "v2-dream"))
  expect(state.entries.filter((item) => item.status === "archived" && item.mode === "v2-capture")).toHaveLength(16)
  expect(state.entries.filter((item) => item.status === "observation")).toHaveLength(4)
  expect(operations).toEqual(["flush", "v2-capture", "v2-capture", "v2-dream"])
}, 60_000)

test("retains the interrupted charge and requires an explicit retry before publishing interrupted memory", async () => {
  const dispatched = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let captures = 0
  await using app = await fixture(
    async (request) => {
      if (stage(request) !== "v2-capture") return output("Recorded the latest preference.")
      if (++captures === 1) {
        dispatched.resolve()
        await release.promise
      }
      return notes("Recovered memory observation")
    },
    { flags },
  )
  const first = await app.boot(true)
  const { api } = first
  const { id: sessionID } = await api.session.create({
    location: { directory: app.project },
    model: sessionModel,
    title: "Interrupted memory",
  })
  const before = await memoryFor(api, sessionID, app.project)
  try {
    await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 4 } })
    await before.enable("v2")
    await api.session.prompt({ sessionID, text: "Keep a durable note about staging" })
    await Promise.race([
      dispatched.promise,
      Bun.sleep(9_000).then(() => {
        throw new Error("Automatic capture did not reach the provider")
      }),
    ])
    await first.kill()
    release.resolve()
    const { api: restarted } = await app.boot(true)
    const memory = await memoryFor(restarted, sessionID, app.project)
    const budget = () => restarted.experimental.panacode.automationBudget({ sessionID })
    await eventually(budget, (view) => view.attempts.some((item) => item.state === "interrupted"))
    expect((await memory.state()).entries).toEqual([])
    expect(captures).toBe(1)
    expect(await memory.run("v2-capture")).toMatchObject({
      status: "applied",
      entries: [{ text: "Recovered memory observation", status: "observation" }],
    })
    expect((await memory.run("v2-capture")).status).toBe("skipped")
    expect(captures).toBe(2)
    expect((await budget()).attempts.map((item) => item.state).sort()).toEqual(["interrupted", "settled"])
  } finally {
    release.resolve()
  }
}, 60_000)
