export * as SessionSkill from "./skill.js"

import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { Instance } from "../instance/service.js"
import { ImportedSkills } from "../panacode/imported-skills.js"
import { Plugin } from "../plugin/service.js"
import { Skill } from "../skill.js"
import { SkillNotFoundError } from "./error.js"

export const get = Effect.fn("SessionSkill.get")(function* (input: {
  data: string
  session: Session.Info
  skill: Skill.ID
}) {
  const instances = yield* Instance.Service
  if (ImportedSkills.matches(input.skill)) {
    return yield* Effect.gen(function* () {
      const imported = yield* ImportedSkills.loadForUser(input.data, input.skill, {
        sessionID: input.session.id,
        agent: input.session.agent,
      })
      const prepared = ImportedSkills.prepare(imported)
      return { ...imported.info, content: prepared.output }
    }).pipe(instances.provide(input.session))
  }
  const skills = yield* Plugin.awaitActivation.pipe(Effect.andThen(Skill.Service), instances.provide(input.session))
  const skill = yield* skills.get(input.skill)
  if (!skill) return yield* new SkillNotFoundError({ skill: input.skill })
  return skill
})
