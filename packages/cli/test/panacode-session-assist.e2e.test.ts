import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import type { OpenCodeClient } from "@opencode/client"
import { PanacodeSessionAssist } from "@opencode/schema/panacode-session-assist"
import path from "node:path"
import { completion, eventually, fixture, model, toolCalls, type ProviderRequest } from "./fixture/panacode-session"

const flags = "panacode_session_assist,panacode_automation_budget"
const output = (content: string) => completion("stop", { role: "assistant", content })
const stage = (request: ProviderRequest) =>
  /^Panacode session ([a-z-]+)/.exec(String(request.messages[0]?.content ?? ""))?.[1]

const configure = (
  api: OpenCodeClient,
  sessionID: string,
  directory: string,
  settings: PanacodeSessionAssist.Classifiers,
) =>
  eventually(
    () =>
      api
        .rpc(PanacodeSessionAssist.Definition)
        .configure({ sessionID, ...settings }, { location: { directory } })
        .catch((error: unknown) => {
          if (error && typeof error === "object" && "type" in error && error.type === "rpc.unavailable") return null
          throw error
        }),
    (policy) => policy !== null,
  )

test("session helpers use distinct evidence and never admit a side question or suggestion", async () => {
  const reports = new Map<string, ProviderRequest[]>()
  await using app = await fixture(
    (request) => {
      const kind = stage(request)
      if (!kind) return output("Result from the main session")
      reports.set(kind, [...(reports.get(kind) ?? []), request])
      switch (kind) {
        case "session-summary":
          return output("The ledger comparison started in the first exchange.")
        case "turn-summary":
          return output("The latest ledger\nwas compared.")
        case "recap":
          return output("We compared ledgers. Continue with the staging export.")
        case "prompt-suggestion":
          return output(
            reports.get(kind)?.length === 1 ? "  “Check the staging export”<|eos|>\nCommentary" : "(silence)",
          )
        case "side-question":
          return output("The report's timezone is UTC.")
        default:
          return output("No report")
      }
    },
    { flags },
  )
  const first = await app.boot(true)
  const { api } = first
  const { id: sessionID } = await api.session.create({
    location: { directory: app.project },
    title: "Session helpers",
    model: model("root-model"),
  })
  await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 10 } })
  let idle = 0
  for (const text of ["original ledger question", "latest staging question"]) {
    await api.session.prompt({ sessionID, text })
    const done = await eventually(
      () => api.session.get({ sessionID }),
      (session) => (session.time.idle ?? 0) > idle,
    )
    idle = done.time.idle!
  }
  const history = await api.message.list({ sessionID, limit: 100 })
  const location = { directory: app.project }
  const assist = api.rpc(PanacodeSessionAssist.Definition)
  const report = (kind: PanacodeSessionAssist.Report, question?: string) =>
    assist.report({ sessionID, kind, ...(question && { question }) }, { location })
  expect(await report("session-summary")).toMatchObject({ status: "ready" })
  expect(await report("turn-summary")).toEqual({ status: "ready", text: "The latest ledger was compared." })
  expect(await assist.report({ sessionID, kind: "recap", automatic: true }, { location })).toMatchObject({
    status: "skipped",
  })
  expect(await report("recap")).toMatchObject({ status: "ready" })
  expect(await report("recap")).toMatchObject({ status: "skipped" })
  expect(await report("prompt-suggestion")).toEqual({ status: "ready", text: "Check the staging export" })
  expect(await report("prompt-suggestion")).toMatchObject({ status: "skipped" })
  expect(await report("side-question", "What timezone is the report in?")).toEqual({
    status: "ready",
    text: "The report's timezone is UTC.",
  })
  expect(await api.message.list({ sessionID, limit: 100 })).toEqual(history)
  expect(await api.session.inbox.list({ sessionID })).toEqual([])
  expect(JSON.stringify(reports.get("session-summary")?.[0]?.messages)).toContain("original ledger question")
  expect(JSON.stringify(reports.get("turn-summary")?.[0]?.messages)).not.toContain("original ledger question")
  expect(JSON.stringify(reports.get("side-question")?.[0]?.messages)).toContain("What timezone is the report in?")
  expect([...reports.values()].flat().every((request) => request.messages.length === 2 && !request.tools?.length)).toBe(
    true,
  )
  expect((await api.experimental.panacode.automationBudget({ sessionID })).spent.calls).toBe(6)
  await api.session.prompt({ sessionID, text: "third ledger decision" })
  await eventually(() => api.session.get({ sessionID }), (session) => (session.time.idle ?? 0) > idle)
  // Set the idle time on the isolated returning session without waiting three minutes.
  {
    using db = new Database(path.join(app.root, "opencode.db"))
    const viewed = Date.now() - 5 * 60 * 1000
    db.query("UPDATE session_v2 SET time_busy = ?, time_idle = ? WHERE id = ?").run(viewed - 10, viewed, sessionID)
  }
  expect(await assist.report({ sessionID, kind: "recap", automatic: true }, { location })).toMatchObject({ status: "ready" })
  expect(await assist.report({ sessionID, kind: "recap", automatic: true }, { location })).toMatchObject({ status: "skipped" })
  expect(reports.get("recap")).toHaveLength(2)
  await first.kill()
  const { api: restarted } = await app.boot(true)
  const persisted = await eventually(
    () =>
      restarted
        .rpc(PanacodeSessionAssist.Definition)
        .report({ sessionID, kind: "recap" }, { location })
        .catch((error: unknown) => {
          if (error && typeof error === "object" && "type" in error && error.type === "rpc.unavailable") return null
          throw error
        }),
    (result) => result !== null,
  )
  expect(persisted).toMatchObject({ status: "skipped" })
  expect(reports.get("recap")).toHaveLength(2)
}, 60_000)

test("permission classification leaves explicit rules in force and cannot approve an ambiguous tool", async () => {
  const classified: string[] = []
  await using app = await fixture(
    (request) => {
      const data = JSON.stringify(request.messages)
      if (stage(request) === "permission-classifier") {
        classified.push(data)
        if (data.includes("blocked.txt"))
          return output(JSON.stringify({ verdict: "block", reason: "Use a safer file." }))
        if (data.includes("invalid.txt")) return output("Unstructured response")
        return output(
          JSON.stringify({ verdict: "needs-approval", reason: "The pending file read needs your decision." }),
        )
      }
      const filename = String(request.messages.findLast((item) => item.role === "user")?.content ?? "")
      if (!request.messages.some((item) => item.role === "tool"))
        return toolCalls([{ id: "call_read", name: "read", args: { path: filename } }])
      return output("Handled the file result.")
    },
    { flags },
  )
  const { api } = await app.boot()
  const location = { directory: app.project }
  const start = async (filename: string, effect: "allow" | "ask" | "deny") => {
    await Bun.write(path.join(app.project, filename), "Tool proof for " + filename)
    const { id: sessionID } = await api.session.create({
      location,
      title: filename,
      model: model("root-model"),
      permissions: [{ action: "read", resource: "*", effect }],
    })
    await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 4 } })
    await configure(api, sessionID, app.project, { permission: true, completion: false })
    await api.session.prompt({ sessionID, text: filename })
    return sessionID
  }
  const done = (sessionID: string) =>
    eventually(
      () => api.session.get({ sessionID }),
      (session) => session.outcome !== undefined,
    )
  expect((await done(await start("allow.txt", "allow"))).outcome).toBe("succeeded")
  expect((await done(await start("denied.txt", "deny"))).outcome).toBe("succeeded")
  expect(classified).toEqual([])
  const awaiting = await start("pending.txt", "ask")
  const pending = await eventually(
    () => api.permission.list({ sessionID: awaiting }),
    (items) => items.length === 1,
  )
  expect(pending[0]?.message).toBe("The pending file read needs your decision.")
  expect((await api.session.get({ sessionID: awaiting })).outcome).toBeUndefined()
  await api.permission.reply({ sessionID: awaiting, requestID: pending[0]!.id, decision: "once" })
  await done(awaiting)
  const blocked = await start("blocked.txt", "ask")
  await done(blocked)
  expect(await api.permission.list({ sessionID: blocked })).toEqual([])
  const malformed = await start("invalid.txt", "ask")
  const retained = await eventually(
    () => api.permission.list({ sessionID: malformed }),
    (items) => items.length === 1,
  )
  expect(retained[0]?.message).toBeUndefined()
  await api.permission.reply({ sessionID: malformed, requestID: retained[0]!.id, decision: "reject" })
  const trace = JSON.stringify(app.requests)
  expect(trace).toContain("Tool proof for allow.txt")
  expect(trace).toContain("Tool proof for pending.txt")
  expect(trace).toContain("Use a safer file.")
  expect(trace).not.toContain("Tool proof for denied.txt")
  expect(trace).not.toContain("Tool proof for blocked.txt")
  expect(classified).toHaveLength(3)
}, 60_000)

test("the completion classifier admits only one budgeted continuation for a stalled exchange", async () => {
  let scans = 0
  let resumed = 0
  await using app = await fixture(
    (request) => {
      const text = String(request.messages.at(-1)?.content ?? "")
      if (stage(request) === "completion-classifier") {
        scans++
        return output(
          JSON.stringify(
            text.includes("user decision")
              ? { verdict: "waiting", reason: "The user needs to choose the ledger." }
              : { verdict: "stalled", reason: "The requested ledger result was never checked." },
          ),
        )
      }
      if (text.includes("The completion check found unfinished work")) {
        resumed++
        return output("The remaining ledger check finished.")
      }
      return output(
        text.includes("user decision") ? "Which ledger do you want me to use?" : "I plan to check the ledger.",
      )
    },
    { flags },
  )
  const { api } = await app.boot()
  const location = { directory: app.project }
  const { id: sessionID } = await api.session.create({
    location,
    title: "Completion classifier",
    model: model("root-model"),
  })
  await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 6 } })
  await configure(api, sessionID, app.project, { permission: false, completion: true })
  await api.session.prompt({ sessionID, text: "Check the ledger completely." })
  const done = await eventually(
    () => api.session.get({ sessionID }),
    (session) => session.outcome === "succeeded" && resumed === 1,
  )
  expect(
    (await api.message.list({ sessionID, limit: 100 })).data.filter(
      (item) => item.type === "synthetic" && item.metadata?.source === "panacode-completion",
    ),
  ).toHaveLength(1)
  await api.session.prompt({ sessionID, text: "Wait for a user decision." })
  await eventually(
    () => api.session.get({ sessionID }),
    (session) => (session.time.idle ?? 0) > (done.time.idle ?? 0),
  )
  expect({ scans, resumed }).toEqual({ scans: 2, resumed: 1 })
  const ledger = await api.experimental.panacode.automationBudget({ sessionID })
  expect(ledger.attempts.map((item) => item.task).sort()).toEqual([
    "Session completion classifier",
    "Session completion classifier",
    "Session completion continuation",
  ])
}, 60_000)
