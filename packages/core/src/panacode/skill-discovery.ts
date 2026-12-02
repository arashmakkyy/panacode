export * as PanacodeSkillDiscovery from "./skill-discovery.js"

import { SystemPart, ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Global } from "@opencode/util/global"
import { createStore } from "@panacode/catalog/store"
import type { RuntimeCatalog } from "@panacode/catalog/inventory"
import { and, desc, eq, sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import path from "node:path"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import type { Database } from "../database/database.js"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { ManagedPolicy } from "../managed-policy.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import type { SessionContext } from "../session/context.js"
import { SessionMessage } from "../session/message.js"
import { SessionMessageTable } from "../session/sql.js"
import { Skill } from "../skill.js"
import { PanacodeAgentPolicy } from "./agent-policy.js"
import { CapabilitySearch } from "./capability-search.js"
import { ImportedSkills } from "./imported-skills.js"
import { catalog, guide, pathEligible, type Entry, type PathEvidence } from "./skill-matching.js"

const name = "panacode_find_skills"
const catalogIndexes = new WeakMap<RuntimeCatalog, ReturnType<typeof catalog>>()
const describe = (entry: Entry) => entry.discovery?.whenToUse || entry.description
const FileInput = Schema.Struct({
  path: Schema.String,
  content: Schema.optionalKey(Schema.String),
  newString: Schema.optionalKey(Schema.String),
})
const fileInput = Schema.decodeUnknownOption(FileInput)
const PatchFiles = Schema.Struct({ files: Schema.Array(Schema.Struct({ file: Schema.String, status: Schema.String, patch: Schema.String })) })
const patchFiles = Schema.decodeUnknownOption(PatchFiles)
const skillID = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))
const fileTools = new Set(["read", "write", "edit", "patch"])

function limits(text: string, limit: number) {
  return text.length <= limit ? text : `${text.slice(0, limit / 2)} ${text.slice(-limit / 2)}`
}

function packages(text: string, manifest: boolean) {
  const found = manifest
    ? text.matchAll(/"([@a-z\d][@a-z\d/._-]+)"\s*:\s*"(?:[\d~^<>=*]|workspace:)/giu)
    : text.matchAll(/\b(?:from\s+|import\s+|(?:import|require)\s*\(\s*)["']([@a-z\d][@a-z\d/._-]+)["']/giu)
  return new Set([...found].map((match) => match[1]))
}

export function evidence(messages: readonly SessionMessage.Info[], directory: string) {
  const start = messages.findLastIndex((message) => message.type === "user")
  const current = start === -1 ? undefined : messages[start]
  const files = new Map<string, PathEvidence>()
  const activated = new Set<string>()
  const add = (file: string, text: string) => {
    if (/^[a-z][a-z\d+.-]*:\/\//iu.test(file)) return

    const relative = path.relative(directory, path.resolve(directory, file)).replaceAll("\\", "/")
    if (!relative || /^(?:\.\.(?:\/|$)|[a-z]:|\/)/iu.test(relative)) return
    if (files.has(relative) || files.size >= 8) return
    files.set(relative, { path: relative, imports: packages(limits(text, 8192), path.posix.basename(relative) === "package.json") })
  }
  for (let index = messages.length - 1; index > start; index--) {
    const message = messages[index]
    if (message.type === "skill") activated.add(message.skill)
    if (message.type !== "assistant") continue
    for (let offset = message.content.length - 1; offset >= 0; offset--) {
      const part = message.content[offset]
      if (part.type !== "tool" || part.state.status !== "completed") continue
      if (part.name === "skill") {
        const parsed = skillID(part.state.input)
        const canonical = part.state.metadata?.skillID
        if (typeof canonical === "string") activated.add(canonical)
        if (parsed._tag === "Some") activated.add(parsed.value.id)
      }
      if (files.size >= 8 || !fileTools.has(part.name)) continue
      if (part.name === "patch") {
        const parsed = patchFiles(part.state.metadata)
        if (parsed._tag === "Some") for (const file of parsed.value.files) {
          if (file.status !== "deleted") add(file.file, file.patch)
        }
        continue
      }
      const parsed = fileInput(part.state.input)
      if (parsed._tag === "None") continue
      const content = part.name === "read" ? part.state.content.find((item) => item.type === "text")?.text : undefined
      add(parsed.value.path, parsed.value.content ?? parsed.value.newString ?? content ?? "")
    }
  }
  if (current?.type === "user") for (const skill of current.skills ?? []) activated.add(skill.id)
  return { prompt: current?.type === "user" ? current.text : undefined, paths: [...files.values()], activated }
}

const localSkillNames = Effect.fnUntraced(function* (skills: Skill.Interface, permissions: Permission.Ruleset) {
  const available = Skill.available(yield* skills.list(), permissions)
    .filter((skill) => skill.description && skill.autoinvoke !== false)
  return new Set(available.flatMap((skill) => [skill.id.toLowerCase(), skill.name.toLowerCase()]))
})

function storeAt(data: string) {
  const store = createStore(path.join(data, "capabilities"))
  return {
    async selection(permissions: Permission.Ruleset, statements: ReturnType<typeof ManagedPolicy.statements>) {
      const { inventory } = await import("@panacode/catalog/inventory")
      const [active, enabled] = await Promise.all([store.activeInventory(inventory), store.enabled()])
      const index = catalogIndexes.get(active) ?? indexCatalog(active, inventory)
      const permitted = (entry: Entry) =>
        !entry.disableModelInvocation &&
        enabled.has(entry.id) &&
        ImportedSkills.permitted(statements, entry.id) &&
        Permission.evaluate("skill", entry.id, permissions).effect !== "deny"
      const readiness = new Map<string, Promise<boolean>>()
      const ready = (entry: Entry) => {
        const key = `${entry.repository}\0${entry.commit}`
        const existing = readiness.get(key)
        if (existing) return existing
        const check = store.ready(entry).catch(() => false)
        readiness.set(key, check)
        return check
      }
      return { index, permitted, ready }
    },
  }
}

function indexCatalog(active: RuntimeCatalog, bundled: RuntimeCatalog) {
  const pinned = active === bundled ? undefined : new Map(bundled.skills.map((entry) => [entry.id, entry]))
  const discovered = pinned
    ? active.skills.map((entry) => {
        if (entry.discovery) return entry
        // Older saved inventories can reuse the new metadata for their exact pinned bytes.
        const same = pinned.get(entry.id)
        return same?.discovery && same.sha256 === entry.sha256 ? { ...entry, discovery: same.discovery } : entry
      })
    : active.skills
  const index = catalog(discovered)
  catalogIndexes.set(active, index)
  return index
}

export const make = Effect.gen(function* () {
  const flags = yield* Flag.Service
  const config = yield* Config.Service
  const global = yield* Global.Service
  const location = yield* Location.Service
  const skills = yield* Skill.Service
  const storage = storeAt(global.data)
  return Effect.fn("PanacodeSkillDiscovery.context")(function* (
    loaded: SessionContext.Loaded,
    db: Database.Interface["db"],
  ) {
    if (!loaded.model.capabilities.tools || !loaded.tools.definitions.some((tool) => tool.name === "skill")) return
    if (!(yield* flags.enabled("panacode_capabilities"))) return
    const signals = evidence(loaded.messages, location.directory)
    const prompt = signals.prompt ?? (loaded.messages.some((message) => message.type === "compaction")
      ? (yield* lastPrompt(db, loaded.session.id))
      : undefined)
    if (!prompt?.trim() && !signals.paths.length) return
    const permissions = yield* effectivePermissions(flags, loaded.agent.info.permissions, loaded.session.permissions, loaded.agent.id)
    const statements = ManagedPolicy.statements(yield* config.entries())
    const localNames = yield* localSkillNames(skills, permissions)
    const suggestions = yield* Effect.tryPromise(async () => {
      const { index, permitted, ready } = await storage.selection(permissions, statements)
      const selected = []
      const topics = new Set<string>()
      for (const match of index.suggest(limits(prompt ?? "", 8192), signals.paths)) {
        if (topics.has(match.topic) || localNames.has(match.entry.name.toLowerCase()) ||
          !permitted(match.entry) || !(await ready(match.entry))) continue
        topics.add(match.topic)
        selected.push(match)
        if (selected.length === 3) break
      }
      return guide(selected.filter((match) => !signals.activated.has(match.entry.id)))
    }).pipe(Effect.catch((error) =>
      Effect.logWarning("Internal skill discovery unavailable", { error }).pipe(Effect.as(undefined)),
    ))
    return suggestions ? SystemPart.make(suggestions) : undefined
  })
})

const lastPrompt = Effect.fnUntraced(function* (db: Database.Interface["db"], sessionID: SessionContext.Loaded["session"]["id"]) {
  // A checkpoint can omit the exact delivered prompt even when the work continues.
  const row = yield* db.select({
    text: sql<string>`substr(json_extract(${SessionMessageTable.data}, '$.text'), 1, 4096) ||
      CASE WHEN length(json_extract(${SessionMessageTable.data}, '$.text')) > 4096
      THEN ' ' || substr(json_extract(${SessionMessageTable.data}, '$.text'), -4096) ELSE '' END`,
  }).from(SessionMessageTable).where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "user")))
    .orderBy(desc(SessionMessageTable.seq)).get().pipe(Effect.orElseSucceed(() => undefined))
  return row?.text
})

const effectivePermissions = Effect.fnUntraced(function* (
  flags: Flag.Interface,
  agent: Permission.Ruleset,
  session: Permission.Ruleset | undefined,
  id: Agent.ID,
) {
  const combined = Permission.merge(agent, session ?? [])
  return (yield* flags.enabled("panacode_agent_profiles")) ? PanacodeAgentPolicy.narrow(id, combined) : combined
})

export const Plugin = {
  id: "panacode.tool.find-skills",
  effect: Effect.fn("PanacodeSkillDiscovery.Plugin")(function* (ctx: Context) {
    const flags = yield* Flag.Service
    if (!(yield* flags.enabled("panacode_capabilities"))) return
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const skills = yield* Skill.Service
    const config = yield* Config.Service
    const global = yield* Global.Service
    const storage = storeAt(global.data)
    yield* ctx.tool.transform((editor) => editor.add({
      name,
      description: "Search Panacode's internal skills by a specific task, technology, skill name or ID. User and project skills are already listed in their own guidance.",
      options: { codemode: false },
      input: Schema.Struct({
        query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
        offset: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))),
      }),
      output: Schema.Struct({
        entries: Schema.Array(Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          description: Schema.optionalKey(Schema.String),
        })),
        nextOffset: Schema.optionalKey(Schema.Int),
      }),
      execute: (input, context) =>
        Effect.gen(function* () {
          if (!(yield* flags.enabled("panacode_capabilities")))
            return yield* new ToolFailure({ message: "Internal skill discovery is disabled" })
          const session = yield* sessions.get(context.sessionID)
          const agent = yield* agents.resolve(context.agent)
          const permissions = yield* effectivePermissions(flags, agent?.permissions ?? [], session.permissions, context.agent)
          const statements = ManagedPolicy.statements(yield* config.entries())
          const localNames = yield* localSkillNames(skills, permissions)
          const recent = yield* sessions.messages({ sessionID: context.sessionID, type: "assistant", limit: 16, order: "desc" })
          const { paths } = evidence(recent.toReversed(), session.location.directory)
          const output = yield* Effect.tryPromise(async () => {
            const { index, permitted, ready } = await storage.selection(permissions, statements)
            const eligible = index.representatives.filter((entry) =>
              !localNames.has(entry.name.toLowerCase()) && permitted(entry) && pathEligible(entry, paths),
            )
            const found = CapabilitySearch.make(eligible)(input.query ?? "")
            const offset = input.offset ?? 0
            const end = offset + 8
            const verified = (await Promise.all(found.map(async (entry) => (await ready(entry)) ? [entry] : []))).flat()
            return {
              entries: verified.slice(offset, end).map((entry) => ({
                id: entry.id,
                name: entry.name,
                ...(describe(entry) && { description: describe(entry).slice(0, 220) }),
              })),
              ...(end < verified.length && { nextOffset: end }),
            }
          })
          return { output, content: JSON.stringify(output) }
        }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to search for internal skills", error }))),
    })).pipe(Effect.orDie)
  }),
}
