export * as PanacodeSkillRead from "./skill-read.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { Global } from "@opencode/util/global"
import { Effect, Schema } from "effect"
import { Flag } from "../flag.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import { Skill } from "../skill.js"
import { ImportedSkills } from "./imported-skills.js"

const name = "panacode_skill_read"
const Input = Schema.Struct({
  id: Skill.ID,
  commit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  operation: Schema.Literals(["resources", "read"]),
  path: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))),
})

export const Plugin = {
  id: "panacode.tool.skill-read",
  effect: Effect.fn("PanacodeSkillRead.Plugin")(function* (ctx: Context) {
    const flags = yield* Flag.Service
    if (!(yield* flags.enabled("panacode_capabilities"))) return
    const global = yield* Global.Service
    const sessions = yield* Session.Service
    const services = yield* Effect.context<ImportedSkills.Services>()
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description:
            "List a pinned Panacode skill's directory or read a resource. Use the ID and commit from skill activation. For directories, use nextOffset as the next entry index. For files, use nextOffset as the next byte offset.",
          input: Input,
          output: PanacodeCapability.Resource,
          execute: (input, context) =>
            Effect.gen(function* () {
              const list = input.operation === "resources"
              const manuallyOpened = (commit: string) =>
                Effect.gen(function* () {
                  const marker = `Pinned revision ${commit} from `
                  const activated = yield* sessions.messages({ sessionID: context.sessionID, type: "skill" })
                  if (
                    activated.some(
                      (item) => item.type === "skill" && item.skill === input.id && item.text.startsWith(marker),
                    )
                  )
                    return true
                  const prompts = yield* sessions.messages({ sessionID: context.sessionID, type: "user" })
                  return prompts.some(
                    (item) =>
                      item.type === "user" &&
                      item.skills?.some((skill) => skill.id === input.id && skill.text?.startsWith(marker)),
                  )
                }).pipe(Effect.orElseSucceed(() => false))
              const output = yield* ImportedSkills.browse({
                data: global.data,
                id: input.id,
                commit: input.commit,
                target: input.path ?? (list ? "" : "SKILL.md"),
                offset: input.offset ?? 0,
                limit: list ? 100 : 16_384,
                operation: input.operation,
                requester: "model",
                invocation: Permission.invocation(context),
                manuallyOpened,
              }).pipe(Effect.provide(services))
              if (output.kind === "resources") return { output, content: JSON.stringify(output.page) }
              const bytes = Buffer.from(output.page.bytes, "base64")
              const text = decode(bytes, output.page.done)
              const length = text === undefined ? bytes.length : Buffer.byteLength(text, "utf8")
              const info = {
                ...output.page,
                ...(output.page.nextOffset !== undefined && { nextOffset: output.page.offset + length }),
                bytes: Buffer.from(bytes.subarray(0, length)).toString("base64"),
              }
              return {
                output: { kind: "read" as const, page: info },
                content: [
                  text ?? `Base64 resource bytes: ${info.bytes}`,
                  info.done ? "End of resource." : `Continue with byte offset ${info.nextOffset}.`,
                ].join("\n"),
              }
            }).pipe(
              Effect.mapError(
                (error) => new ToolFailure({ message: `Unable to read skill resource ${input.id}`, error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}

function decode(bytes: Uint8Array, final: boolean) {
  if (bytes.includes(0)) return
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: !final })
  } catch {
    return undefined
  }
}
