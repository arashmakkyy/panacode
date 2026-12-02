export * as PanacodeMarketplaceAgent from "./marketplace-agent.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Global } from "@opencode/util/global"
import { Effect, Semaphore, Stream } from "effect"
import path from "node:path"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { ManagedPolicy } from "../managed-policy.js"
import { Model } from "../model.js"
import { Permission } from "../permission.js"
import { PanacodeMarketplace } from "./marketplace.js"

const nativeTools = new Map([
  ["read_file", "read"],
  ["list_dir", "read"],
  ["grep", "grep"],
  ["web_fetch", "webfetch"],
  ["web_search", "websearch"],
  ["search_tool", "execute"],
  ["use_tool", "execute"],
])
const tokens = (values: string | readonly string[] | undefined) =>
  typeof values === "string"
    ? values
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
    : (values ?? [])

export function permissions(fields: {
  tools?: string | readonly string[]
  disallowedTools?: string | readonly string[]
}): Permission.Ruleset | undefined {
  const active = tokens(fields.tools)
  const denied = tokens(fields.disallowedTools)
  if (!fields.tools && !fields.disallowedTools) return undefined
  const allowed = new Set(active.flatMap((tool) => nativeTools.get(tool) ?? []))
  return [
    ...(fields.tools ? [{ action: "*", resource: "*", effect: "deny" as const }] : []),
    ...[...allowed].map((action) => ({ action, resource: "*", effect: "allow" as const })),
    ...denied.flatMap((tool) => {
      const action = nativeTools.get(tool)
      return action ? [{ action, resource: "*", effect: "deny" as const }] : []
    }),
  ]
}

export const Plugin = {
  id: "panacode.marketplace.agent",
  effect: Effect.fn("PanacodeMarketplaceAgent.Plugin")(function* (ctx: Context) {
    const global = yield* Global.Service
    const flags = yield* Flag.Service
    const config = yield* Config.Service
    const models = yield* Model.Service
    const lock = yield* Semaphore.make(1)
    let loaded: readonly Agent.Info[] = []
    const refresh = Effect.fnUntraced(function* () {
      if (!(yield* flags.enabled("panacode_capabilities"))) {
        loaded = []
        return
      }
      const policies = ManagedPolicy.statements(yield* config.entries())
      const availableModels = yield* models.available()
      loaded = yield* Effect.tryPromise(() =>
        selectedAgents(path.join(global.data, "capabilities"), policies, availableModels),
      )
    }, lock.withPermit)
    yield* ctx.event.subscribe({ types: ["panacode.capability.updated", "config.updated", "model.updated"] }).pipe(
      Stream.runForEach(() =>
        refresh().pipe(
          Effect.andThen(ctx.agent.reload()),
          Effect.catchCause((cause) => Effect.logError("Failed to refresh Panacode marketplace agents", { cause })),
        ),
      ),
      Effect.ignore,
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* refresh().pipe(Effect.orDie)
    yield* ctx.agent
      .transform((editor) => {
        for (const info of loaded)
          editor.update(info.id, (agent) => {
            agent.name = info.name
            agent.mode = "subagent"
            agent.description = info.description
            agent.system = info.system
            agent.model = info.model
            agent.permissions = [...info.permissions]
          })
      })
      .pipe(Effect.orDie)
  }),
}

async function selectedAgents(
  data: string,
  policies: ReturnType<typeof ManagedPolicy.statements>,
  availableModels: readonly Model.Info[],
) {
  const [{ createStore }, { inventory }] = await Promise.all([
    import("@panacode/catalog/store"),
    import("@panacode/catalog/inventory"),
  ])
  const store = createStore(data)
  const [catalog, enabled] = await Promise.all([store.activeInventory(inventory), store.enabled()])
  const plugins = catalog.plugins.filter(
    (plugin) =>
      enabled.has(`grok-plugin-${plugin.name}`) &&
      ManagedPolicy.decision(policies, "plugin.use", `grok-plugin-${plugin.name}`) !== "deny" &&
      ManagedPolicy.decision(policies, "plugin.use", plugin.repository) !== "deny",
  )
  const groups = await Promise.all(
    plugins.map(async (plugin) => {
      if (!(await store.ready(plugin))) return []
      const bundle = path.join(await store.checkout(plugin), plugin.root)
      const docs = await PanacodeMarketplace.documents(store, plugin, "agents")
      return docs.flatMap((doc) => {
        if (!doc.invocable) return []
        const models = doc.fields.model ? availableModels.filter((model) => model.id === doc.fields.model) : []
        if (doc.fields.model && models.length !== 1) return []
        const id = Agent.ID.make(PanacodeMarketplace.componentName(plugin.name, doc.name))
        const standard = Agent.Info.default(id)
        const model = models[0]
        const rules = permissions(doc.fields)
        const keepFileRules = rules && Permission.evaluate("read", "*", rules).effect !== "deny"
        return [
          Agent.Info.make({
            ...standard,
            name: Agent.Name.make(doc.name),
            mode: "subagent",
            description: doc.fields.description,
            system: doc.content.replaceAll("~/.cursor/plugins/", () => `${bundle}/`),
            ...(model && { model: Model.Ref.make({ id: model.id, providerID: model.providerID }) }),
            permissions: rules
              ? [...rules, ...(keepFileRules ? standard.permissions.filter((rule) => rule.action === "read") : [])]
              : standard.permissions,
          }),
        ]
      })
    }),
  )
  return groups.flat()
}
