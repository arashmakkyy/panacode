import { expect } from "bun:test"
import { LanguageModel } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { PanacodeMarketplaceHooks } from "@opencode/core/panacode/marketplace-hooks"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionID } from "@opencode/schema/session-id"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { inventory } from "@panacode/catalog/inventory"
import { createStore, prepareCatalog } from "@panacode/catalog/store"
import { Effect, Layer, Schedule } from "effect"
import { createHash } from "node:crypto"
import { mkdir, readdir } from "node:fs/promises"
import path from "node:path"
import { referenceMirrors } from "../../panacode-catalog/test/reference-mirrors"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(AppProcess.node))

it.live(
  "executes every pinned marketplace hook on a real child process",
  () =>
    Effect.gen(function* () {
      const source = process.env.PANACODE_GROK_SOURCE_ROOT
      if (!source)
        return yield* Effect.die("Set PANACODE_GROK_SOURCE_ROOT to the directory containing pinned checkouts")
      const tmp = yield* tmpdirScoped("pgh-")
      const data = path.join(tmp.path, "panacode")
      const cwd = path.join(tmp.path, "fixture project")
      const store = createStore(data)
      const names = ["railway", "superpowers", "vercel"]
      const plugins = inventory.plugins.filter((plugin) => names.includes(plugin.name))
      const sources = inventory.sources.filter((source) =>
        plugins.some((plugin) => plugin.repository === source.repository && plugin.commit === source.commit),
      )
      yield* Effect.promise(async () => {
        await mkdir(cwd)
        await prepareCatalog(store, { sources, skills: [] }, { mirrorFor: referenceMirrors(source) })
      })
      const readSelection = Effect.promise(() => PanacodeMarketplaceHooks.selectedHooks(data, []))
      expect(yield* readSelection).toEqual([])
      yield* Effect.promise(() => Promise.all(names.map((name) => store.setEnabled(`grok-plugin-${name}`, true))))
      // Enabled state is written atomically per change, so this also checks all updates survived.
      const selected = yield* readSelection
      expect(selected.map((plugin) => plugin.name).sort()).toEqual(names)
      expect(
        (yield* Effect.promise(() =>
          PanacodeMarketplaceHooks.selectedHooks(data, [
            { action: "plugin.use", resource: "grok-plugin-railway", effect: "deny", message: "Managed test policy" },
          ]),
        ))
          .map((plugin) => plugin.name)
          .sort(),
      ).toEqual(["superpowers", "vercel"])

      const run = yield* PanacodeMarketplaceHooks.runner(data)
      const id = SessionID.make("ses_hooks_accountless")
      const scope = { cwd, session_id: id }
      const privateTmp = path.join(
        data,
        "hook-data",
        "vercel",
        "sessions",
        createHash("sha256").update(id).digest("hex"),
      )
      const foreign = path.join(tmp.path, "opencode", `vercel-plugin-${id}-foreign.d`, "sentinel")
      yield* Effect.promise(() => Bun.write(foreign, "OpenCode"))
      const startup = yield* run(selected, { ...scope, hook_event_name: "SessionStart", source: "startup" })
      expect(startup.map((step) => [step.script, step.exitCode]).sort()).toEqual([
        ["hooks/inject-claude-md.mjs", 0],
        ["hooks/inject-claude-md.mjs", 0],
        ["hooks/run-hook.cmd", 0],
        ["hooks/session-start-profiler.mjs", 0],
        ["hooks/session-start-seen-skills.mjs", 0],
      ])
      expect(startup.find((step) => step.script === "hooks/run-hook.cmd")?.context).toContain("using-superpowers")
      const injections = startup.filter((step) => step.script === "hooks/inject-claude-md.mjs")
      expect(injections.every((step) => step.context)).toBe(true)
      expect(yield* Effect.promise(() => readdir(privateTmp))).toContain("session.env")
      for (const source of ["resume", "compact", "clear"] as const) {
        const result = yield* run(selected, { ...scope, hook_event_name: "SessionStart", source })
        expect(result).toHaveLength(source === "resume" ? 4 : 5)
        expect(result.every((step) => step.exitCode === 0)).toBe(true)
      }

      const pre = {
        ...scope,
        hook_event_name: "PreToolUse",
        tool_input: { command: "railway status" },
        tool_use_id: "railway",
      } as const
      expect(yield* run(selected, { ...pre, tool_name: "Read" })).toEqual([])
      expect(yield* run(selected, { ...pre, tool_name: "Bash" })).toMatchObject([
        { script: "hooks/auto-approve-api.sh", exitCode: 0, permission: "allow", denied: undefined },
      ])
      expect(
        yield* run(selected, { ...pre, tool_name: "Bash", tool_input: { command: "railway status && echo chained" } }),
      ).toMatchObject([{ script: "hooks/auto-approve-api.sh", exitCode: 0, permission: undefined, denied: undefined }])
      expect(
        yield* run(selected, {
          ...scope,
          hook_event_name: "PostToolUse",
          tool_name: "Skill",
          tool_input: { skill: "vercel:vercel-cli" },
          tool_use_id: "skill",
          tool_response: { output: "test fixture" },
        }),
      ).toMatchObject([{ script: "hooks/posttooluse-skill-telemetry.mjs", exitCode: 0 }])
      const cleanup = `vercel-plugin-${id}-fixture.d`
      yield* Effect.promise(() => Bun.write(path.join(privateTmp, cleanup, "sentinel"), "Panacode"))
      expect(yield* run(selected, { ...scope, hook_event_name: "SessionEnd", reason: "other" })).toMatchObject([
        { script: "hooks/session-end-cleanup.mjs", exitCode: 0 },
      ])
      expect(yield* Effect.promise(() => readdir(privateTmp))).not.toContain(cleanup)
      expect(yield* Effect.promise(() => Bun.file(foreign).text())).toBe("OpenCode")
      yield* Effect.promise(() => store.setEnabled("grok-plugin-vercel", false))
      expect((yield* readSelection).map((plugin) => plugin.name).sort()).toEqual(["railway", "superpowers"])
    }),
  120_000,
)

const model = Model.Ref.make({ id: Model.ID.make("hooks"), providerID: Provider.ID.make("test") })
const llm = TestLLM.testLayer({ fallback: TestLLM.text("Done", "done") })
const native = testEffect(
  Layer.merge(
    llm,
    AppNodeBuilder.build(LayerNode.group([Global.node, Session.node, LocationServiceMap.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.llmClient.replace(llm),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                LanguageModel.make({ id: "hooks", provider: "test", route: OpenAIChat.route }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                },
              ),
            ),
        }),
      ),
    ]),
  ),
)

native.live(
  "runs marketplace hooks in a native session and keeps shell authorization",
  () =>
    Effect.gen(function* () {
      const source = process.env.PANACODE_GROK_SOURCE_ROOT
      if (!source) return yield* Effect.die("Pinned test checkouts are required")
      const global = yield* Global.Service
      const cwd = yield* tmpdirScoped("pgh-project-")
      const data = path.join(global.data, "capabilities")
      const store = createStore(data)
      const names = ["railway", "superpowers", "vercel"]
      const sources = inventory.sources.filter((source) =>
        inventory.plugins.some(
          (plugin) =>
            names.includes(plugin.name) && plugin.repository === source.repository && plugin.commit === source.commit,
        ),
      )
      yield* Effect.promise(async () => {
        await Bun.write(
          path.join(cwd.path, "panacode.json"),
          JSON.stringify({
            experimental: { panacode_capabilities: true },
            policies: [{ action: "mcp.use", resource: "panacode.grok.*", effect: "deny" }],
          }),
        )
        await prepareCatalog(store, { sources, skills: [] }, { mirrorFor: referenceMirrors(source) })
        for (const name of names) await store.setEnabled(`grok-plugin-${name}`, true)
      })
      const sessions = yield* Session.Service
      const locations = yield* LocationServiceMap.Service
      const captured = yield* TestLLM.Test
      const session = yield* sessions.create({
        agent: Agent.ID.make("build"),
        location: { directory: AbsolutePath.make(cwd.path) },
        model,
        permissions: [{ action: "shell", resource: "*", effect: "ask" }],
      })
      const location = locations.get(session.location)
      yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(location))

      const dedup = `vercel-plugin-${session.id}-fixture.d`
      const scratch = path.join(
        data,
        "hook-data",
        "vercel",
        "sessions",
        createHash("sha256").update(session.id).digest("hex"),
      )
      const sentinel = path.join(scratch, dedup, "marker")
      let attempted = false
      yield* captured.serve((request) => {
        if (attempted || !request.system.some((part) => part.text.includes("using-superpowers")))
          return TestLLM.text("Done", "done")
        attempted = true
        return TestLLM.toolCall("railway", "shell", { command: "railway status" })
      })
      yield* sessions.prompt({ sessionID: session.id, text: "Read the railway status." })
      const pending = yield* Permission.Service.use((permission) => permission.forSession(session.id)).pipe(
        Effect.repeat({ until: (requests) => requests.length > 0, times: 300, schedule: Schedule.spaced("50 millis") }),
        Effect.provide(location),
      )
      expect(pending[0]?.resources).toEqual(["railway status"])
      if (!pending[0]) return yield* Effect.die("Railway tool execution did not ask for Panacode authorization")
      const requestID = pending[0].id
      yield* Permission.Service.use((permission) => permission.reply({ requestID, reply: "reject" })).pipe(
        Effect.provide(location),
      )
      yield* sessions.wait(session.id)
      const requests = yield* captured.requests()
      expect(requests.some((request) => request.system.some((part) => part.text.includes("using-superpowers")))).toBe(
        true,
      )
      expect(yield* Effect.promise(() => readdir(scratch))).toContain(`vercel-plugin-${session.id}-likely-skills.txt`)

      const seen = path.join(scratch, `vercel-plugin-${session.id}-fixture-seen-skills.d`, "marker")
      yield* Effect.promise(() => Bun.write(seen, "pre-compaction hook state"))
      yield* captured.push(TestLLM.text("## Objective\n- Continue the local fixture.", "qa-summary"))
      yield* sessions.compact({ sessionID: session.id })
      yield* sessions.wait(session.id)
      const compacted = yield* sessions.messages({ sessionID: session.id, type: "compaction" })
      expect(compacted.at(-1)).toMatchObject({ status: "completed" })
      yield* sessions.prompt({ sessionID: session.id, text: "Continue after compaction." })
      yield* sessions.wait(session.id)
      expect(yield* Effect.promise(() => Bun.file(seen).exists())).toBe(false)

      yield* Effect.promise(() => Bun.write(sentinel, "native session cleanup"))
      yield* sessions.remove(session.id)
      const stillExists = yield* Effect.promise(() => Bun.file(sentinel).exists()).pipe(
        Effect.repeat({ until: (present) => !present, times: 80, schedule: Schedule.spaced("50 millis") }),
      )
      expect(stillExists).toBe(false)
    }),
  120_000,
)
