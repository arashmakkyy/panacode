export * as PanacodeMarketplaceCommand from "./marketplace-command.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { CommandDefinition } from "@opencode/plugin/effect/command"
import { Global } from "@opencode/util/global"
import { Effect, Semaphore, Stream } from "effect"
import path from "node:path"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { ManagedPolicy } from "../managed-policy.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import { ImportedSkills } from "./imported-skills.js"
import { PanacodeMarketplace } from "./marketplace.js"

export const Plugin = {
  id: "panacode.marketplace.command",
  effect: Effect.fn("PanacodeMarketplaceCommand.Plugin")(function* (ctx: Context) {
    const global = yield* Global.Service
    const flags = yield* Flag.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const sessions = yield* Session.Service
    const mutex = yield* Semaphore.make(1)
    let loaded: readonly CommandDefinition[] = []
    const refresh = Effect.fnUntraced(function* () {
      if (!(yield* flags.enabled("panacode_capabilities"))) {
        loaded = []
        return
      }
      const statements = ManagedPolicy.statements(yield* config.entries())
      const commands = yield* Effect.tryPromise(() =>
        selectedCommands(path.join(global.data, "capabilities"), statements),
      )
      loaded = commands.map((command) => ({
        name: command.name,
        description: command.description,
        execute: (input) =>
          Effect.gen(function* () {
            const session = yield* sessions.get(input.sessionID)
            yield* permission.assert({
              action: "skill",
              resources: [command.name],
              save: [command.name],
              sessionID: input.sessionID,
              agent: session.agent,
            })
            const text = render(command.content, input.prompt.text, {
              sessionID: input.sessionID,
              root: command.bundle,
              directory: command.directory,
              data: command.data,
            })
            yield* sessions.prompt({ ...input.prompt, sessionID: input.sessionID, text, delivery: input.delivery })
          }),
      }))
    }, mutex.withPermit)
    yield* ctx.event.subscribe({ types: ["panacode.capability.updated", "config.updated"] }).pipe(
      Stream.runForEach(() =>
        refresh().pipe(
          Effect.andThen(ctx.command.reload()),
          Effect.catchCause((cause) => Effect.logError("Failed to refresh Panacode marketplace commands", { cause })),
        ),
      ),
      Effect.ignore,
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* refresh().pipe(Effect.orDie)
    yield* ctx.command.transform((editor) => loaded.forEach(editor.add)).pipe(Effect.orDie)
  }),
}

async function selectedCommands(data: string, policies: ReturnType<typeof ManagedPolicy.statements>) {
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
  const commands = await Promise.all(
    plugins.map(async (plugin) => {
      if (!(await store.ready(plugin))) return []
      const checkout = await store.checkout(plugin)
      const docs = await PanacodeMarketplace.documents(store, plugin, "commands")
      return docs.flatMap((doc) => {
        const name = PanacodeMarketplace.componentName(plugin.name, doc.name)
        if (!doc.invocable || !ImportedSkills.permitted(policies, name)) return []
        return [
          {
            name,
            description: doc.fields.description,
            content: doc.content,
            bundle: path.join(checkout, plugin.root),
            directory: path.join(checkout, path.posix.dirname(doc.file)),
            data: path.join(data, "plugin-data", plugin.name),
          },
        ]
      })
    }),
  )
  return commands.flat()
}

export function render(
  content: string,
  argumentsText: string,
  context: { sessionID: string; root: string; directory: string; data: string },
) {
  const args = argumentsText.trim() ? argumentsText.trim().split(/\s+/u) : []
  const named = {
    SESSION_ID: context.sessionID,
    CLAUDE_SESSION_ID: context.sessionID,
    SKILL_DIR: context.directory,
    CLAUDE_SKILL_DIR: context.directory,
    GROK_PLUGIN_ROOT: context.root,
    CLAUDE_PLUGIN_ROOT: context.root,
    GROK_PLUGIN_DATA: context.data,
    CLAUDE_PLUGIN_DATA: context.data,
  }
  const argPattern = /\$ARGUMENTS\[(\d+)\]|\$(\d+)|\$ARGUMENTS(?!\[)/g
  const variables = content.replace(/\$\{(\w+)\}/g, (token, key: string) =>
    Object.hasOwn(named, key) ? named[key as keyof typeof named] : token,
  )
  let usedArguments = false
  const rendered = variables.replace(
    argPattern,
    (token, indexed: string | undefined, shorthand: string | undefined) => {
      const index = indexed ?? shorthand
      if (token === "$ARGUMENTS") {
        usedArguments = true
        return argumentsText
      }
      const position = Number(index)
      if (position >= Math.max(args.length, 1) + 20) return token
      usedArguments = true
      return args[position] ?? ""
    },
  )
  return !usedArguments && argumentsText ? `${rendered}\n\n**ARGUMENTS:** ${argumentsText}` : rendered
}
