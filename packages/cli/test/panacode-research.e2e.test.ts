import { expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client"
import { PanacodeResearch } from "@opencode/schema/panacode-research"
import { completion, eventually, fixture, model, type ProviderRequest } from "./fixture/panacode-session"

const flags = "panacode_research,panacode_automation_budget"
const phases = ["planner", "investigator", "verifier", "synthesis"] satisfies PanacodeResearch.Phase[]
const quote1 = "The staging archive opened in 2018."
const quote2 = "The ledger indexes the staging opening in 2018."
const quote3 = "The revised register dates the opening to 2020."
const stage = (request: ProviderRequest) =>
  /^Panacode research ([a-z]+)/.exec(String(request.messages[0]?.content ?? ""))?.[1]
const json = (value: object) => completion("stop", { role: "assistant", content: JSON.stringify(value) })
const body = (
  request: ProviderRequest,
): { documents?: Record<string, string>; findings?: PanacodeResearch.Finding[] } =>
  JSON.parse(String(request.messages.at(-1)?.content))

async function researchFor(api: OpenCodeClient, sessionID: string, directory: string) {
  const rpc = api.rpc(PanacodeResearch.Definition)
  const input = { sessionID }
  const options = { location: { directory } }
  await eventually(
    () =>
      rpc
        .state(input, options)
        .then(() => true)
        .catch((error: unknown) => {
          if (error && typeof error === "object" && "type" in error && error.type === "rpc.unavailable") return false
          throw error
        }),
    Boolean,
  )
  return {
    state: () => rpc.state(input, options),
    start: (objective: string, sources: string[]) => rpc.start({ ...input, objective, sources }, options),
    pause: () => rpc.pause(input, options),
    cancel: () => rpc.cancel(input, options),
    resume: () => rpc.resume(input, options),
  }
}

test("research runs four native jobs and publishes only citations grounded in retrieved documents", async () => {
  const paths: string[] = []
  const documents = new Map([
    ["/charter-v1", quote1],
    ["/ledger-v3", quote2],
    ["/revision-v2", quote3],
  ])
  using documentsServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      paths.push(path)
      const text = documents.get(path)
      return text ? new Response(text) : new Response("No source here", { status: 404 })
    },
  })
  const dispatches: ProviderRequest[] = []
  const p1 = { sourceID: "S1", quote: quote1 }
  const p2 = { sourceID: "S2", quote: quote2 }
  const p3 = { sourceID: "S3", quote: quote3 }
  const fabricated = { sourceID: "S4", quote: "The missing document names a publisher." }
  await using app = await fixture(
    (request) => {
      dispatches.push(request)
      switch (stage(request)) {
        case "planner":
          return completion("stop", {
            role: "assistant",
            content:
              "```json\n" +
              JSON.stringify({ questions: ["When did the archive open?", "Does the revised register agree?"] }) +
              "\n```",
          })
        case "investigator":
          return json({
            findings: [
              { claim: "Two documents place the opening in 2018.", evidence: [p1, p2] },
              { claim: "The charter and revised register disagree on the opening year.", evidence: [p1, p3] },
              { claim: "The unavailable source identifies a publisher.", evidence: [fabricated] },
            ],
          })
        case "verifier":
          return json({
            findings: [
              { id: "F1", status: "supported", evidence: [p1, p2] },
              { id: "F2", status: "conflict", evidence: [p1, p3] },
              { id: "F3", status: "supported", evidence: [fabricated] },
            ],
          })
        case "synthesis":
          return json({ sections: [{ heading: "Invented", findings: ["F1", "F4"] }] })
        default:
          return json({ unexpected: true })
      }
    },
    { flags },
  )
  const { api } = await app.boot(true)
  const { id: sessionID } = await api.session.create({
    location: { directory: app.project },
    title: "Archive research",
    model: model("root-model"),
    permissions: [{ action: "webfetch", resource: "*", effect: "allow" }],
  })
  await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 8 } })
  const research = await researchFor(api, sessionID, app.project)
  const urls = [...documents.keys(), "/missing-v1"].map((pathname) => new URL(pathname, documentsServer.url).href)
  expect(await research.start("Find the opening date and compare conflicting editions.", urls)).toMatchObject({
    status: "running",
    phase: "planner",
  })
  const state = await eventually(research.state, (value) => value !== null && value.status !== "running")
  if (!state) throw new Error("The research session did not retain a report")
  expect(state).toMatchObject({
    status: "partial",
    sources: [{ status: "read" }, { status: "read" }, { status: "read" }, { status: "unavailable" }],
    findings: [{ status: "supported" }, { status: "conflict" }, { status: "unsupported", evidence: [] }],
  })
  expect(paths.toSorted()).toEqual([...documents.keys(), "/missing-v1"].sort())
  expect(dispatches.map(stage)).toEqual(phases)
  expect(body(dispatches[1]!).documents).toEqual({ S1: quote1, S2: quote2, S3: quote3 })
  expect(body(dispatches[2]!).findings?.[2]?.evidence).toEqual([])
  expect(body(dispatches[3]!).findings?.map((item) => item.id)).toEqual(["F1", "F2"])
  expect(state.jobs.map((job) => [job.phase, job.status])).toEqual(phases.map((phase) => [phase, "complete" as const]))
  const ledger = await api.experimental.panacode.automationBudget({ sessionID })
  expect(ledger.attempts.map((attempt) => attempt.jobID).sort()).toEqual(state.jobs.map((job) => job.id).sort())
  expect(state?.report).toContain("Conflicting evidence")
  expect(state?.report).toContain("[S2](" + urls[1] + ")")
  expect(state?.report).toContain("[S3](" + urls[2] + ")")
  expect(state?.report).toContain("Unsupported claims")
  expect(state?.report).not.toContain("[S4](")
  expect(state?.report).not.toContain("Invented")
  expect((await api.message.list({ sessionID, limit: 100 })).data).toHaveLength(0)
}, 100_000) // Cold managed CLI boot, four HTTP reads and four native Jobs.

test("research survives budget exhaustion, pause, cancellation, a server crash, and source revocation", async () => {
  const reads: string[] = []
  const unblock = Promise.withResolvers<void>()
  const p1 = { sourceID: "S1", quote: quote1 }
  const p2 = { sourceID: "S2", quote: quote2 }
  using source = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      reads.push(path)
      return new Response(path === "/allowed" ? quote1 : quote2)
    },
  })
  let verifiers = 0
  await using app = await fixture(
    async (request) => {
      switch (stage(request)) {
        case "planner":
          return json({ questions: ["Which documents record the opening?"] })
        case "investigator":
          return json({
            findings: [
              { claim: "The charter dates the opening to 2018.", evidence: [p1] },
              { claim: "The ledger dates the opening to 2018.", evidence: [p2] },
            ],
          })
        case "verifier": {
          verifiers++
          if (verifiers < 4) await unblock.promise
          return json({
            findings: [
              { id: "F1", status: "supported", evidence: [p1] },
              { id: "F2", status: "supported", evidence: [p2] },
            ],
          })
        }
        case "synthesis":
          return json({ sections: [{ heading: "Verified opening", findings: ["F1"] }] })
        default:
          return json({ unexpected: true })
      }
    },
    { flags },
  )

  const started = await app.boot(true)
  const { api } = started
  const { id: sessionID } = await api.session.create({
    location: { directory: app.project },
    title: "Research checkpoint fixture",
    model: model("root-model"),
    permissions: [{ action: "webfetch", resource: "*", effect: "allow" }],
  })
  const limit = (calls: number) => api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls } })
  const research = await researchFor(api, sessionID, app.project)
  const allowed = new URL("/allowed", source.url).href
  const revoked = new URL("/revocable", source.url).href
  const stopped = () => eventually(research.state, (value) => value !== null && value.status !== "running")
  const waiting = (count: number) =>
    eventually(
      async () => verifiers,
      (value) => value === count,
    )

  try {
    await limit(0)
    const original = await research.start("Find the opening date.", [allowed, revoked])
    expect(await stopped()).toMatchObject({
      status: "paused",
      phase: "planner",
      detail: expect.stringContaining("budget"),
    })
    expect(app.requests).toHaveLength(0)
    expect(reads).toEqual([])
    await limit(2)
    await research.resume()
    expect(await stopped()).toMatchObject({
      status: "paused",
      phase: "verifier",
      detail: expect.stringContaining("budget"),
    })
    expect(app.requests.map(stage)).toEqual(["planner", "investigator"])
    expect(reads.toSorted()).toEqual(["/allowed", "/revocable"])

    await limit(12)
    await research.resume()
    await waiting(1)
    expect(await research.pause()).toMatchObject({ status: "paused", phase: "verifier" })
    await research.resume()
    await waiting(2)
    expect(await research.cancel()).toMatchObject({ status: "partial", phase: "verifier" })
    await research.resume()
    await waiting(3)
    await started.kill()
    unblock.resolve()

    const { api: recoveredAPI } = await app.boot(true)
    const recovered = await researchFor(recoveredAPI, sessionID, app.project)
    expect(await recovered.state()).toMatchObject({
      id: original?.id,
      status: "paused",
      phase: "verifier",
      detail: expect.stringContaining("restarted"),
      sources: [{ status: "read" }, { status: "read" }],
    })
    expect((await recoveredAPI.experimental.panacode.automationBudget({ sessionID })).attempts).toContainEqual(
      expect.objectContaining({ task: "Research verifier", state: "interrupted" }),
    )
    await recoveredAPI.session.update({
      sessionID,
      permissions: [
        { action: "webfetch", resource: "*", effect: "allow" },
        { action: "webfetch", resource: revoked, effect: "deny" },
      ],
    })
    await recovered.resume()
    const report = await eventually(recovered.state, (value) => value?.report !== undefined)
    expect(report).toMatchObject({
      id: original?.id,
      status: "partial",
      sources: [{ status: "read" }, { status: "denied" }],
      findings: [
        { status: "supported" },
        {
          status: "unsupported",
          claim: "Access to evidence for F2 was removed.",
          evidence: [],
        },
      ],
    })
    expect(report?.report).toContain("Verified opening")
    expect(report?.report).toContain("[S1](" + allowed + ")")
    expect(report?.report).not.toContain(revoked)
    expect(report?.report).not.toContain("The ledger dates the opening")
    expect(reads.toSorted()).toEqual(["/allowed", "/revocable"])
    expect(app.requests.map(stage)).toEqual([
      "planner",
      "investigator",
      "verifier",
      "verifier",
      "verifier",
      "verifier",
      "synthesis",
    ])
    const verified = body(app.requests.filter((request) => stage(request) === "verifier").at(-1)!)
    expect(verified.documents).toEqual({ S1: quote1 })
    expect(JSON.stringify(verified)).not.toContain("The ledger dates the opening")
  } finally {
    unblock.resolve()
  }
}, 160_000) // Two managed CLI boots and a real process kill while the verifier is on the wire.

const localModelURL = process.env.PANACODE_RESEARCH_MODEL_URL
test.skipIf(!localModelURL)(
  "research grounds a real local model in a public IANA reference",
  async () => {
    if (!localModelURL) throw new Error("Set PANACODE_RESEARCH_MODEL_URL to a local OpenAI-compatible model")
    const endpoint = new URL("/v1/chat/completions", localModelURL)
    if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1")
      throw new Error("Use a loopback model endpoint for this test")
    const source = "https://www.iana.org/help/example-domains"
    await using app = await fixture(
      (request) =>
        fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...request, model: "research-local", temperature: 0 }),
        }),
      { flags, providerIdleTimeout: 120 },
    )
    const { api } = await app.boot(true)
    const { id: sessionID } = await api.session.create({
      location: { directory: app.project },
      title: "Public IANA reference research",
      model: model("root-model"),
      permissions: [{ action: "webfetch", resource: source, effect: "allow" }],
    })
    await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 4 } })
    const research = await researchFor(api, sessionID, app.project)
    await research.start(
      "Why does IANA maintain example.com and example.org? Provide one short finding with one verbatim phrase from the source.",
      [source],
    )
    const deadline = Date.now() + 240_000
    let final = await research.state()
    while (final?.status === "running" && Date.now() < deadline) {
      await Bun.sleep(100)
      final = await research.state()
    }
    expect(final).toMatchObject({
      status: "complete",
      sources: [expect.objectContaining({ status: "read", digest: expect.stringMatching(/^[a-f0-9]{64}$/) })],
      findings: [expect.objectContaining({ status: "supported" })],
    })
    expect(app.requests.map(stage)).toEqual(phases)
    expect(body(app.requests[1]!).documents?.S1).toMatch(/are maintained\s+for documentation purposes/)
    expect(final?.report).toMatch(/document/i)
    expect(final?.report).toContain("[S1](" + source + ")")
  },
  280_000,
) // Four local CPU model calls and an HTTPS read of the public IANA reference.
