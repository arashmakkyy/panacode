export * as PanacodeSkillDiscovery from "./skill-discovery.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Global } from "@opencode/util/global"
import { Effect, Schema } from "effect"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Instructions } from "../instructions/index.js"
import { ManagedPolicy } from "../managed-policy.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import { Skill } from "../skill.js"
import { CapabilitySearch } from "./capability-search.js"
import { ImportedSkills } from "./imported-skills.js"

export function instructions() {
  return Instructions.make({
    key: Instructions.Key.make("panacode/skill-discovery"),
    codec: Schema.toCodecJson(Schema.Boolean),
    read: Effect.succeed(true),
    render: {
      initial: () =>
        "Use panacode_find_skills to find a skill, then call skill with its ID. Skip search when you already have the ID. User-activated skill instructions already in the conversation can be used directly.",
      changed: () => undefined,
    },
  })
}

const name = "panacode_find_skills"
const Input = Schema.Struct({
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))),
})
const Output = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      description: Schema.optionalKey(Schema.String),
    }),
  ),
  nextOffset: Schema.optionalKey(Schema.Int),
})

export const Plugin = {
  id: "panacode.tool.find-skills",
  effect: Effect.fn("PanacodeSkillDiscovery.Plugin")(function* (ctx: Context) {
    const flag = yield* Flag.Service
    if (!(yield* flag.enabled("panacode_capabilities"))) return
    const skills = yield* Skill.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const global = yield* Global.Service
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          description: "Find available skills by ID, name or task. Omit query to browse.",
          options: { codemode: false },
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              if (!(yield* flag.enabled("panacode_capabilities")))
                return yield* new ToolFailure({ message: "Skill discovery is disabled" })
              const session = yield* sessions.get(context.sessionID)
              const agent = yield* agents.resolve(context.agent)
              const permissions = Permission.merge(agent?.permissions ?? [], session.permissions ?? [])
              const statements = ManagedPolicy.statements(yield* config.entries())
              const local = (yield* skills.list()).filter(
                (entry) => entry.autoinvoke !== false && ImportedSkills.permitted(statements, entry.id),
              )
              const imported = yield* Effect.tryPromise(async () => {
                const { PanacodeCapabilities } = await import("./capabilities.js")
                return (await PanacodeCapabilities.open(global.data, statements)).modelSkills()
              })
              const available = [...local, ...imported].filter(
                (entry) => Permission.evaluate("skill", entry.id, permissions).effect !== "deny",
              )
              const found = CapabilitySearch.make(available)(input.query ?? "")
              const offset = input.offset ?? 0
              const end = offset + 8
              const output = {
                entries: found.slice(offset, end).map((entry) => ({
                  id: entry.id,
                  name: entry.name,
                  ...(entry.description && { description: entry.description.slice(0, 200) }),
                })),
                ...(end < found.length && { nextOffset: end }),
              }
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to search for skills", error }))),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
