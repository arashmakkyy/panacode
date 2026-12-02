export * as ImportedSkills from "./imported-skills.js"

import { createStore } from "@panacode/catalog/store"
import { isInternalSkill } from "@opencode/util/panacode-capability"
import { Effect } from "effect"
import path from "node:path"
import { Config } from "../config.js"
import { ConfigMarkdown } from "../config/markdown.js"
import { Flag } from "../flag.js"
import { ManagedPolicy } from "../managed-policy.js"
import { Permission } from "../permission.js"
import { AbsolutePath } from "../schema.js"
import { SkillNotFoundError } from "../session/error.js"
import { Skill } from "../skill.js"
import { canonical } from "./skill-matching.js"

export const matches = isInternalSkill

export type Services = Config.Service | Flag.Service | Permission.Service

export const resolveName = Effect.fn("ImportedSkills.resolveName")(function* (data: string, name: Skill.ID) {
  const flag = yield* Flag.Service
  if (!(yield* flag.enabled("panacode_capabilities"))) return
  const { inventory } = yield* Effect.promise(() => import("@panacode/catalog/inventory"))
  const store = createStore(path.join(data, "capabilities"))
  return yield* Effect.tryPromise(async () => {
    const active = await store.activeInventory(inventory)
    const normalized = name.toLowerCase()
    const matches = canonical(active.skills.filter((entry) => entry.name.toLowerCase() === normalized))
    return matches.length === 1 ? Skill.ID.make(matches[0].id) : undefined
  }).pipe(Effect.orElseSucceed(() => undefined))
})

export function permitted(statements: ReturnType<typeof ManagedPolicy.statements>, id: string) {
  return (
    ManagedPolicy.decision(statements, "skill.use", id) !== "deny" &&
    ManagedPolicy.decision(statements, "tool.use", `skill:${id}`) !== "deny"
  )
}

type Invocation = {
  readonly data: string
  readonly id: Skill.ID
  readonly commit?: string
  readonly requester: "user" | "model"
  readonly invocation: Pick<Permission.AssertInput, "sessionID" | "agent" | "source">
  readonly manuallyOpened?: (commit: string) => Effect.Effect<boolean>
}

const authorize = Effect.fn("ImportedSkills.authorize")(function* (input: Invocation) {
  const unavailable = () => new SkillNotFoundError({ skill: input.id })
  const flags = yield* Flag.Service
  if (!(yield* flags.enabled("panacode_capabilities"))) return yield* unavailable()
  const { inventory } = yield* Effect.promise(() => import("@panacode/catalog/inventory"))
  const store = createStore(path.join(input.data, "capabilities"))
  const selected = yield* Effect.tryPromise({
    try: () => store.skill(inventory, input.id, input.commit),
    catch: unavailable,
  })
  const skill = selected.item
  if (!skill || (input.requester === "user" && !skill.userInvocable)) return yield* unavailable()
  const config = yield* Config.Service
  const statements = ManagedPolicy.statements(yield* config.entries())
  if (!permitted(statements, skill.id)) return yield* unavailable()
  if (!(yield* Effect.tryPromise({ try: () => store.ready(skill), catch: unavailable }))) return yield* unavailable()
  if (input.requester === "model") {
    const automatic =
      selected.current &&
      !skill.disableModelInvocation &&
      (yield* Effect.tryPromise({ try: async () => (await store.enabled()).has(skill.id), catch: unavailable }))
    if (!automatic && !(input.manuallyOpened && (yield* input.manuallyOpened(skill.commit))))
      return yield* unavailable()
  }

  const permission = yield* Permission.Service
  yield* permission.assert({
    ...input.invocation,
    action: "skill",
    resources: [skill.id],
    save: [skill.id],
  })
  return { store, skill }
})

export const load = Effect.fn("ImportedSkills.load")(function* (input: Invocation) {
  const { store, skill } = yield* authorize(input)
  return yield* Effect.tryPromise({
    try: async () => {
      const [raw, resources] = await Promise.all([store.read(skill), store.resources(skill, "", 0, 10)])
      const directory = Skill.uri(skill.id, skill.commit)
      const content = ConfigMarkdown.parseOption(raw)?.content ?? raw
      const bytes = Buffer.from(content, "utf8")
      const preview =
        bytes.length <= 32_768
          ? content
          : new TextDecoder().decode(bytes.subarray(0, 32_768), { stream: true }) +
            "\n\n[More instructions are available in the pinned SKILL.md.]"
      return {
        info: Skill.Info.make({
          id: input.id,
          name: Skill.Name.make(skill.name),
          description: skill.description || undefined,
          autoinvoke: !skill.disableModelInvocation,
          path: AbsolutePath.make(`${directory}/SKILL.md`),
          content: preview,
        }),
        directory,
        resources: resources.entries.map((entry) => `${directory}/${entry.path}`),
        source: { repository: skill.repository, commit: skill.commit, sha256: skill.sha256 },
      }
    },
    catch: () => new SkillNotFoundError({ skill: input.id }),
  })
})

export function prepare(loaded: Effect.Success<ReturnType<typeof load>>) {
  return {
    directory: loaded.directory,
    output: [
      `Pinned revision ${loaded.source.commit} from ${loaded.source.repository}`,
      `Source SHA-256 ${loaded.source.sha256}`,
      Skill.toModelOutput(loaded.info, loaded.resources, loaded.directory),
      `Use panacode_skill_read with id ${loaded.info.id} and commit ${loaded.source.commit} to list resources or read the original SKILL.md by byte offset.`,
    ].join("\n"),
  }
}

export const loadForUser = Effect.fn("ImportedSkills.loadForUser")(function* (
  data: string,
  id: Skill.ID,
  invocation: Pick<Permission.AssertInput, "sessionID" | "agent">,
) {
  return yield* hideDenials(id, load({ data, id, requester: "user", invocation }))
})

function hideDenials<A, E, R>(id: Skill.ID, effect: Effect.Effect<A, E, R>) {
  const unavailable = () => new SkillNotFoundError({ skill: id })
  return effect.pipe(
    Effect.mapError(unavailable),
    Effect.catchDefect((cause) =>
      cause instanceof Permission.DeclinedError ? Effect.fail(unavailable()) : Effect.die(cause),
    ),
  )
}

type BrowseRequest = Invocation & {
  readonly target: string
  readonly offset: number
  readonly limit: number
  readonly operation: "resources" | "read"
}

export const browse = Effect.fn("ImportedSkills.browse")(function* (input: BrowseRequest) {
  const { store, skill } = yield* authorize(input)
  const permission = yield* Permission.Service
  const resource = Skill.uri(skill.id, input.target ? `${skill.commit}/${input.target}` : skill.commit)
  yield* permission.assert({ ...input.invocation, action: "read", resources: [resource] })
  return yield* Effect.tryPromise({
    try: async () => {
      if (input.operation === "resources") {
        return {
          kind: "resources" as const,
          page: await store.resources(skill, input.target, input.offset, input.limit),
        }
      }
      return {
        kind: "read" as const,
        page: await store.readResource(skill, input.target, input.offset, input.limit),
      }
    },
    catch: () => new SkillNotFoundError({ skill: input.id }),
  })
})

export const browseForUser = (input: Omit<BrowseRequest, "requester" | "manuallyOpened">) =>
  hideDenials(input.id, browse({ ...input, requester: "user" }))
