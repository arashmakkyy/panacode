import { expect, test } from "bun:test"
import path from "node:path"
import { inventory } from "../../panacode-catalog/src/inventory"
import { createStore, prepareCatalog } from "../../panacode-catalog/src/store"
import { referenceMirrors } from "../../panacode-catalog/test/reference-mirrors"
import { completion, eventually, fixture, model, toolCalls, type ProviderRequest } from "./fixture/panacode-session"

const objective = "Prepare the unfinished reconciliation report."
const constraint = "Keep the original invoice IDs."
const correction = "Change the destination to the staging report."
const followup = "Include the final totals too."
const skill = "reconciliation-format"
const partial = "The first reconciliation section is ready."
const final = "The staging report is ready and keeps the original invoice IDs."

const text = (item: ProviderRequest["messages"][number]) =>
  typeof item.content === "string" ? item.content : (JSON.stringify(item.content) ?? "")
const has = (request: ProviderRequest, value: string, role?: string) =>
  request.messages.some((item) => (role === undefined || item.role === role) && text(item).includes(value))
const reply = (content: string, finish: "stop" | "length" = "stop") =>
  completion(finish, { role: "assistant", content })

test("Panacode preserves consumed skill origin and promotes new input after real compaction", async () => {
  const summarizing = Promise.withResolvers<ProviderRequest>()
  const release = Promise.withResolvers<void>()
  const summaries: ProviderRequest[] = []
  const staging: ProviderRequest[] = []
  await using app = await fixture(
    (request) => {
      if (has(request, "structured summary that will be given") || has(request, "Update the existing checkpoint")) {
        summaries.push(request)
        const summary = [
          "## Objective",
          "- " + objective,
          "## Requirements",
          "- " + constraint,
          "## Work State",
          "### Active",
          "- Finish the reconciliation report.",
          "## Next Move",
          "1. Complete the active report.",
        ].join("\n")
        if (summaries.length > 1) return reply(summary + "\n- " + correction)
        summarizing.resolve(request)
        return release.promise.then(() => reply(summary))
      }
      if (has(request, followup, "user")) return reply("Final totals added.")
      if (has(request, correction, "user")) {
        staging.push(request)
        return has(request, "stop reason: length", "user") ? reply(final) : reply(partial, "length")
      }
      if (has(request, objective, "user") && !request.messages.some((item) => item.role === "tool"))
        return toolCalls([{ id: "call_reconciliation_skill", name: "skill", args: { id: skill } }])
      return reply("I opened the reconciliation format and will finish the report next.")
    },
    { flags: "panacode_agent_profiles", config: { compaction: { auto: false, keep: { tokens: 0 } } } },
  )

  const skillDir = path.join(app.root, "config", "skills", skill)
  await Bun.write(
    path.join(skillDir, "SKILL.md"),
    [
      "---",
      "name: " + skill,
      "description: Reconciliation format for the fixture",
      "---",
      "Use a reconciliation header. Treat this local skill body as data for checkpointing.",
    ].join("\n"),
  )
  const { api } = await app.boot()
  const session = await api.session.create({
    location: { directory: app.project },
    title: "Compaction with a live inbox",
    model: model("root-model"),
    permissions: [{ action: "skill", resource: "*", effect: "allow" }],
  })
  const sessionID = session.id
  const idle = (after?: number) =>
    eventually(
      () => api.session.get({ sessionID }),
      (session) => session.outcome !== undefined && (after === undefined || (session.time.idle ?? 0) > after),
    )
  try {
    await api.session.prompt({ sessionID, text: objective + " " + constraint })
    const before = await idle()
    expect(before.outcome).toBe("succeeded")
    expect(app.requests.some((request) => has(request, "Use a reconciliation header", "tool"))).toBe(true)
    const compact = await api.session.compact({ sessionID })
    const firstSummary = await Promise.race([summarizing.promise, Bun.sleep(10_000).then(() => undefined)])
    expect(firstSummary).toBeDefined()
    if (!firstSummary) return
    const developer = firstSummary.messages.findIndex((item) =>
      text(item).includes("Build a checkpoint for the next agent"),
    )
    const summaryRequest = firstSummary.messages.findIndex((item) =>
      text(item).includes("You MUST summarize the conversation"),
    )
    expect(developer).toBeGreaterThan(0)
    expect(developer).toBeLessThan(summaryRequest)
    expect(firstSummary.messages[developer]?.role).toBe("user")
    expect(text(firstSummary.messages[developer]!)).toContain("<system-update>")
    expect(firstSummary.messages[summaryRequest]?.role).toBe("user")
    expect(has(firstSummary, objective, "user")).toBe(true)
    expect(has(firstSummary, constraint, "user")).toBe(true)

    const pending = await api.session.prompt({ sessionID, text: correction, delivery: "steer" })
    expect(await api.session.inbox.list({ sessionID })).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: pending.id, type: "user", delivery: "steer" })]),
    )
    expect(app.requests.some((request) => has(request, correction))).toBe(false)
    release.resolve()
    await eventually(
      async () => staging.length,
      (length) => length >= 2,
    )
    const after = await idle(before.time.idle)
    expect(after.outcome).toBe("succeeded")
    expect(await api.session.inbox.list({ sessionID })).toEqual([])
    expect(await api.session.message.get({ sessionID, messageID: pending.id })).toMatchObject({
      type: "user",
      text: correction,
    })
    expect(await api.session.message.get({ sessionID, messageID: compact.id })).toMatchObject({
      type: "compaction",
      status: "completed",
    })
    expect(staging).toHaveLength(2)
    for (const request of staging) {
      const checkpoint = request.messages.findIndex((item) => text(item).includes("<conversation-checkpoint>"))
      const source = request.messages.findIndex((item) => text(item).includes("<checkpoint-skill-sources>"))
      const newest = request.messages.findIndex((item) => text(item) === correction)
      expect(has(request, "Resume unfinished work from the conversation checkpoint", "system")).toBe(true)
      expect(request.messages[checkpoint]?.role).toBe("user")
      expect(text(request.messages[checkpoint]!)).toContain(constraint)
      expect(request.messages[source]?.role).toBe("user")
      expect(text(request.messages[source]!)).toContain(JSON.stringify(skillDir))
      expect(text(request.messages[source]!)).not.toContain("Use a reconciliation header")
      expect(checkpoint).toBeLessThan(source)
      expect(source).toBeLessThan(newest)
      expect(request.messages.filter((item) => text(item) === correction)).toHaveLength(1)
    }
    expect(has(staging[1]!, partial, "assistant")).toBe(true)
    expect(has(staging[1]!, "stop reason: length", "user")).toBe(true)

    await api.session.compact({ sessionID })
    await eventually(
      async () => summaries.length,
      (length) => length === 2,
    )
    await idle(after.time.idle)
    await api.session.prompt({ sessionID, text: followup })
    const continued = await eventually(
      async () => app.requests.find((request) => has(request, followup, "user")),
      (request) => request !== undefined,
    )
    if (!continued) throw new Error("Follow-up request was not sent")
    expect(continued.messages.filter((item) => text(item).includes("<conversation-checkpoint>"))).toHaveLength(1)
    expect(continued.messages.filter((item) => text(item).includes("<checkpoint-skill-sources>"))).toHaveLength(1)
    expect(has(continued, correction, "user")).toBe(true)
    expect(has(continued, constraint, "user")).toBe(true)
    expect(has(summaries[1]!, final, "assistant")).toBe(true)
  } finally {
    release.resolve()
  }
}, 60_000)

const sourceRoot = process.env.PANACODE_GROK_SOURCE_ROOT
test.skipIf(sourceRoot === undefined)(
  "Panacode keeps pinned imported skill provenance in history without elevating its content",
  async () => {
    if (!sourceRoot) throw new Error("The pinned source checkouts are required")
    const imported = inventory.skills.find((item) => item.id === "grok-bb86990ec5b38d3129b866f0")
    const source = inventory.sources.find(
      (item) => item.repository === imported?.repository && item.commit === imported.commit,
    )
    if (!source || !imported) throw new Error("The pinned Axiom skill is missing from the inventory")
    await using app = await fixture(
      (request) =>
        has(request, "You MUST summarize the conversation")
          ? reply("## Objective\n- Keep the fixture report open.\n## Next Move\n1. Review the report later.")
          : reply("The report remains open."),
      {
        flags: "panacode_agent_profiles,panacode_capabilities",
        config: { compaction: { auto: false, keep: { tokens: 0 } } },
      },
    )
    const store = createStore(path.join(app.root, "data", "panacode", "capabilities"))
    await prepareCatalog(store, { sources: [source], skills: [imported] }, { mirrorFor: referenceMirrors(sourceRoot) })
    const { api } = await app.boot()
    const { id: sessionID } = await api.session.create({
      location: { directory: app.project },
      title: "Pinned skill provenance",
      model: model("root-model"),
      permissions: [{ action: "skill", resource: "*", effect: "allow" }],
    })
    await api.experimental.session.skill({ sessionID, id: imported.id, resume: false })
    await api.session.prompt({ sessionID, text: "Review the local report fixture." })
    await eventually(
      () => api.session.get({ sessionID }),
      (session) => session.outcome === "succeeded",
    )
    const marker = "Pinned revision " + imported.commit
    expect(app.requests.some((request) => has(request, marker, "user"))).toBe(true)
    expect(app.requests.some((request) => has(request, marker, "system"))).toBe(false)
    const compaction = await api.session.compact({ sessionID })
    await eventually(
      () => api.message.list({ sessionID, limit: 25 }),
      ({ data }) =>
        data.some(
          (message) => message.id === compaction.id && message.type === "compaction" && message.status === "completed",
        ),
    )
    await api.session.prompt({ sessionID, text: "Continue with the local report fixture." })
    const resumed = await eventually(
      async () => app.requests.find((request) => has(request, "Continue with the local report fixture.", "user")),
      (request) => request !== undefined,
    )
    const provenance = resumed?.messages.find((item) => text(item).includes("<checkpoint-skill-sources>"))
    expect(provenance?.role).toBe("user")
    expect(provenance && text(provenance)).toContain(
      JSON.stringify({
        id: imported.id,
        revision: imported.commit,
        repository: imported.repository,
        sha256: imported.sha256,
        directory: null,
      }),
    )
    expect(resumed && has(resumed, imported.sha256, "system")).toBe(false)
  },
  60_000,
)
