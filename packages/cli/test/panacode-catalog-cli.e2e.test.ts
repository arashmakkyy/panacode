import { expect, test } from "bun:test"
import { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { Schema } from "effect"
import path from "node:path"
import { inventory } from "../../panacode-catalog/src/inventory"
import { createStore, prepareCatalog } from "../../panacode-catalog/src/store"
import { referenceMirrors } from "../../panacode-catalog/test/reference-mirrors"
import { completion, eventually, fixture, model, toolCalls } from "./fixture/panacode-session"

const sourceRoot = process.env.PANACODE_GROK_SOURCE_ROOT
const browserSkill = "grok-54ce698ed5ee96893aa32fdd"
const sameName = "grok-e01af074f3101608995bd3ca"
const datadog = "grok-plugin-datadog"

test.skipIf(!sourceRoot)(
  "catalog CLI preserves Persian search, pinned selection, setup and rollback through a restart",
  async () => {
    if (!sourceRoot) throw new Error("The pinned Grok source checkouts are required")
    const selected = inventory.skills.find((entry) => entry.id === browserSkill)
    const datadogPlugin = inventory.plugins.find((entry) => entry.name === "datadog")
    if (!selected || !datadogPlugin) throw new Error("The pinned acceptance fixtures are absent")
    const sources = inventory.sources.filter((source) =>
      [selected, datadogPlugin].some((item) => item.repository === source.repository && item.commit === source.commit),
    )
    await using app = await fixture(
      () => completion("stop", { role: "assistant", content: "The selected skill was recorded." }),
      { flags: "panacode_capabilities,panacode_automation_budget" },
    )
    const store = createStore(path.join(app.root, "data", "panacode", "capabilities"))
    await prepareCatalog(store, { sources, skills: inventory.skills }, { mirrorFor: referenceMirrors(sourceRoot) })
    await store.activate("fixture-revision-one", sources)
    await store.activate("fixture-revision-two", sources)

    const started = await app.boot(true)
    const { api, url } = started
    const { id: sessionID } = await api.session.create({
      location: { directory: app.project },
      title: "Catalog selection",
      model: model(),
      permissions: [{ action: "skill", resource: "*", effect: "allow" }],
    })
    await api.experimental.panacode.setAutomationBudget({ sessionID, limits: { calls: 3 } })

    const cli = async (...args: string[]): Promise<unknown> => {
      const process = Bun.spawn([processExec, "run", "src/index.ts", "capability", ...args, "--server", url], {
        cwd: path.join(import.meta.dir, ".."),
        env: app.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const [status, stdout, stderr] = await Promise.all([
        process.exited,
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
      ])
      if (status !== 0) throw new Error("Capability CLI failed. " + stdout + "\n" + stderr)
      return JSON.parse(stdout)
    }

    const page = Schema.decodeUnknownSync(PanacodeCapability.Page)
    const results = page(await cli("search", "مرورگر", "--kind", "skill", "--limit", "100"))
    const matches = results.entries.filter((item) => item.name === "browser-use")
    expect(matches.map((item) => item.id)).toEqual(expect.arrayContaining([browserSkill, sameName]))
    expect(new Set(matches.map((item) => item.path)).size).toBe(matches.length)
    expect(await cli("show", browserSkill)).toMatchObject({
      entry: {
        id: browserSkill,
        source: { repository: selected.repository, commit: selected.commit },
        path: selected.path,
      },
    })
    expect(await cli("show", datadog)).toMatchObject({
      entry: { prepared: true, enabled: false },
      connections: [expect.objectContaining({ setup: "datadog-site", transport: "http" })],
    })
    expect(await cli("prepare", browserSkill)).toMatchObject({ preparedSources: sources.length })
    expect(await cli("enable", browserSkill)).toMatchObject({ id: browserSkill, enabled: true })
    expect(await cli("run", browserSkill, "--session", sessionID, "--admit-only")).toEqual({
      id: browserSkill,
      sessionID,
    })
    expect(await cli("usage", sessionID)).toMatchObject({ spent: { calls: 0 }, limits: { calls: 3 } })
    expect(await cli("disable", browserSkill)).toMatchObject({ id: browserSkill, enabled: false })
    expect(await cli("rollback")).toMatchObject({ activeRelease: "fixture-revision-one" })

    await started.kill()
    const { api: restarted } = await app.boot(true)
    const input = { location: { directory: app.project } }
    expect((await restarted.experimental.panacode.status(input)).data.activeRelease).toBe("fixture-revision-one")
    expect((await restarted.experimental.panacode.describe({ ...input, id: browserSkill })).data.enabled).toBe(false)
    const history = await restarted.message.list({ sessionID, limit: 20 })
    expect(history.data).toEqual([expect.objectContaining({ type: "skill", skill: browserSkill })])
    expect(app.requests).toEqual([])
    const prompt = "Continue using the selected browser skill."
    await restarted.session.prompt({ sessionID, text: prompt })
    const sent = await eventually(
      async () => app.requests.find((request) => request.messages.some((message) => message.content === prompt)),
      (request) => request !== undefined,
    )
    expect(JSON.stringify(sent)).toContain(selected.commit)
    expect(JSON.stringify(sent)).not.toContain(sameName)
  },
  180_000,
) // Two managed server boots, pinned source installation and physical CLI invocations.

test.skipIf(!sourceRoot)(
  "announces internal skills before coding or after a file match and loads the pinned skill by name",
  async () => {
    if (!sourceRoot) throw new Error("The pinned Grok source checkouts are required")
    const skill = inventory.skills.find((entry) => entry.id === "grok-e4d98ade58ada664f00edcd4")
    if (!skill) throw new Error("The pinned React skill is missing")
    const direct = "Build the expense-splitting app in React."
    const later = "Create the expense totals component."
    const denied = "Build the denied project in React."
    const observations: { scenario: string; suggested: boolean; loaded: boolean }[] = []
    await using app = await fixture((body) => {
      if (!body.tools?.some((tool) => tool.function.name === "skill"))
        return completion("stop", { role: "assistant", content: "Expense project" })
      const request = body.messages.filter((message) => message.role === "user").at(-1)?.content
      if (request !== direct && request !== later && request !== denied)
        return completion("stop", { role: "assistant", content: "Finished" })
      const serialized = JSON.stringify(body.messages)
      const suggested = body.messages.some((message) =>
        message.role === "system" && JSON.stringify(message.content).includes(skill.id),
      )
      const loaded = serialized.includes("Pinned revision " + skill.commit) && serialized.includes(skill.sha256)
      observations.push({ scenario: request, suggested, loaded })
      if (request === denied || loaded)
        return completion("stop", { role: "assistant", content: "Finished" })
      if (request === later && !serialized.includes("fixture_write_totals")) {
        return toolCalls([{
          id: "fixture_write_totals",
          name: "write",
          args: { path: "src/components/Totals.tsx", content: 'import { useState } from "react"\nexport const state = useState\n' },
        }])
      }
      if (serialized.includes("fixture_load_react"))
        return completion("stop", { role: "assistant", content: "Could not load the skill" })
      return toolCalls([{ id: "fixture_load_react", name: "skill", args: { id: skill.name } }])
    }, { flags: "panacode_capabilities" })
    const store = createStore(path.join(app.root, "data", "panacode", "capabilities"))
    const sources = inventory.sources.filter((source) => source.repository === skill.repository)
    await prepareCatalog(store, { sources, skills: inventory.skills }, { mirrorFor: referenceMirrors(sourceRoot) })
    await store.setEnabled(skill.id, true)
    const { api } = await app.boot()
    const examples = [direct, later, denied]
    for (const text of examples) {
      const session = await api.session.create({
        location: { directory: app.project },
        model: model(),
        ...(text === denied && { permissions: [{ action: "skill", resource: skill.id, effect: "deny" }] }),
      })
      await api.session.prompt({ sessionID: session.id, text })
      const settled = await eventually(() => api.session.get({ sessionID: session.id }), (state) =>
        state.time.idle !== undefined && state.time.idle >= (state.time.busy ?? 0),
      )
      expect(settled.outcome).toBe("succeeded")
    }
    expect(observations).toEqual([
      { scenario: direct, suggested: true, loaded: false },
      { scenario: direct, suggested: false, loaded: true },
      { scenario: later, suggested: false, loaded: false },
      { scenario: later, suggested: true, loaded: false },
      { scenario: later, suggested: false, loaded: true },
      { scenario: denied, suggested: false, loaded: false },
    ])
  },
  120_000,
) // Prepares the pinned Vercel source and runs three sessions through the real HTTP service.

const processExec = process.execPath
