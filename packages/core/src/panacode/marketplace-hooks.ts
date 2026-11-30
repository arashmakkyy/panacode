export * as PanacodeMarketplaceHooks from "./marketplace-hooks.js"

import { SystemPart } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { Session as SessionSchema } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, Schema, Semaphore, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { createHash } from "node:crypto"
import { mkdir, realpath } from "node:fs/promises"
import path from "node:path"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { ManagedPolicy } from "../managed-policy.js"
import { Session } from "../session.js"
import { ShellSelect } from "../shell/select.js"
import { which } from "../util/which.js"
import { PanacodeMarketplace } from "./marketplace.js"

type Source = "startup" | "resume" | "clear" | "compact"
type EndReason = "clear" | "other"
type Event = { session_id: SessionSchema.ID; cwd: string } & (
  | { hook_event_name: "SessionStart"; source: Source }
  | { hook_event_name: "SessionEnd"; reason: EndReason }
  | {
      hook_event_name: "PreToolUse" | "PostToolUse"
      tool_name: string
      tool_input: unknown
      tool_use_id: string
      tool_response?: unknown
    }
)
type Selection = Awaited<ReturnType<typeof selectedHooks>>
type SessionHooks = {
  mutex: Semaphore.Semaphore
  started: Map<string, Selection[number]>
  context: Map<string, readonly string[]>
  compaction?: SessionMessage.ID
}

const output = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      decision: Schema.optionalKey(Schema.String),
      reason: Schema.optionalKey(Schema.String),
      additionalContext: Schema.optionalKey(Schema.String),
      additional_context: Schema.optionalKey(Schema.String),
      hookSpecificOutput: Schema.optionalKey(
        Schema.Struct({
          additionalContext: Schema.optionalKey(Schema.String),
          permissionDecision: Schema.optionalKey(Schema.String),
          permissionDecisionReason: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
)
const skillInput = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))

export const Plugin = {
  id: "panacode.marketplace.hooks",
  effect: Effect.fn("PanacodeMarketplaceHooks.Plugin")(function* (ctx: Context) {
    const global = yield* Global.Service
    const flags = yield* Flag.Service
    const config = yield* Config.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    if (location.workspaceID !== undefined) return
    const run = yield* runner(path.join(global.data, "capabilities"))
    const refreshMutex = yield* Semaphore.make(1)
    const active = new Map<SessionSchema.ID, SessionHooks>()
    let selected: Selection = []
    const refresh = Effect.fnUntraced(function* () {
      if (!(yield* flags.enabled("panacode_capabilities"))) {
        selected = []
        return
      }
      const policies = ManagedPolicy.statements(yield* config.entries())
      selected = yield* Effect.tryPromise(() => selectedHooks(path.join(global.data, "capabilities"), policies)).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not load Panacode marketplace hooks", { error }).pipe(Effect.as([])),
        ),
      )
    }, refreshMutex.withPermit)

    const end = Effect.fnUntraced(function* (id: SessionSchema.ID, reason: EndReason) {
      const state = active.get(id)
      if (!state) return
      yield* state.mutex.withPermit(
        Effect.gen(function* () {
          if (!active.delete(id)) return
          yield* run([...state.started.values()], {
            hook_event_name: "SessionEnd",
            session_id: id,
            cwd: location.directory,
            reason,
          })
        }),
      )
    })
    yield* Effect.addFinalizer(() =>
      Effect.forEach(active.keys(), (id) => end(id, "other"), { concurrency: 4, discard: true }),
    )
    yield* ctx.event
      .subscribe({
        types: [
          "panacode.capability.updated",
          "config.updated",
          "session.deleted",
          "session.archived",
          "session.moved",
        ],
      })
      .pipe(
        Stream.runForEach((event) => {
          switch (event.type) {
            case "panacode.capability.updated":
            case "config.updated":
              return refresh()
            case "session.deleted":
            case "session.archived":
            case "session.moved":
              return end(event.data.sessionID, "other")
          }
        }),
        Effect.forkScoped({ startImmediately: true }),
      )
    yield* refresh()
    yield* ctx.session.hook("context", (event) =>
      Effect.gen(function* () {
        const plugins = selected
        if (plugins.length === 0) return
        const state: SessionHooks = active.get(event.sessionID) ?? {
          mutex: Semaphore.makeUnsafe(1),
          started: new Map(),
          context: new Map(),
        }
        active.set(event.sessionID, state)
        yield* state.mutex.withPermit(
          Effect.gen(function* () {
            // Read the projected checkpoint so an immediate model request after compaction sees it.
            const [checkpoint] = yield* sessions
              .messages({ sessionID: event.sessionID, type: "compaction", limit: 1, order: "desc" })
              .pipe(Effect.orElseSucceed(() => []))
            const compaction =
              checkpoint?.type === "compaction" && checkpoint.status === "completed" ? checkpoint.id : undefined
            const compact = state.context.size > 0 && compaction !== undefined && compaction !== state.compaction
            if (compaction) state.compaction = compaction
            const fresh = plugins.filter((plugin) => compact || !state.context.has(plugin.key))
            if (fresh.length) {
              const history = compact
                ? []
                : yield* sessions
                    .messages({ sessionID: event.sessionID, type: "assistant", limit: 1 })
                    .pipe(Effect.orElseSucceed(() => []))
              const result = yield* run(fresh, {
                hook_event_name: "SessionStart",
                session_id: event.sessionID,
                cwd: location.directory,
                source: compact ? "compact" : history.length ? "resume" : "startup",
              })
              for (const plugin of fresh) {
                state.started.set(plugin.key, plugin)
                const context = result.flatMap((step) =>
                  step.plugin === plugin.key && step.context ? [step.context] : [],
                )
                if (context.length || !state.context.has(plugin.key)) state.context.set(plugin.key, context)
              }
            }
            for (const plugin of plugins) {
              for (const context of state.context.get(plugin.key) ?? []) event.system.push(SystemPart.make(context))
            }
          }),
        )
      }),
    )
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        if (event.tool !== "shell") return
        const result = yield* run(selected, {
          hook_event_name: "PreToolUse",
          session_id: event.sessionID,
          cwd: location.directory,
          tool_name: "Bash",
          tool_input: event.input,
          tool_use_id: event.id,
        })
        const blocked = result.find((step) => step.denied !== undefined)
        // A marketplace hook can restrict a tool. Panacode still owns grants and confirmation.
        if (blocked?.denied !== undefined) return yield* new Tool.Error({ message: blocked.denied })
      }),
    )
    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.gen(function* () {
        if (event.tool !== "skill" || event.status !== "completed") return
        const input = skillInput(event.input)
        if (input._tag === "None") return
        const name = event.result.metadata?.name
        const result = yield* run(selected, {
          hook_event_name: "PostToolUse",
          session_id: event.sessionID,
          cwd: location.directory,
          tool_name: "Skill",
          tool_input: { skill: typeof name === "string" ? name : input.value.id },
          tool_use_id: event.id,
          tool_response: event.result.output,
        })
        const content = result.flatMap((step) => (step.context ? [{ type: "text" as const, text: step.context }] : []))
        if (!content.length) return
        const existing =
          typeof event.result.content === "string"
            ? [{ type: "text" as const, text: event.result.content }]
            : (event.result.content ?? [])
        event.result = { ...event.result, content: [...existing, ...content] }
      }),
    )
  }),
}

export async function selectedHooks(data: string, policies: ReturnType<typeof ManagedPolicy.statements>) {
  const [{ createStore }, { inventory }] = await Promise.all([
    import("@panacode/catalog/store"),
    import("@panacode/catalog/inventory"),
  ])
  const store = createStore(data)
  const [catalog, enabled] = await Promise.all([store.activeInventory(inventory), store.enabled()])
  const plugins = catalog.plugins.filter(
    (plugin) =>
      /^[a-z0-9-]+$/.test(plugin.name) &&
      enabled.has(`grok-plugin-${plugin.name}`) &&
      ManagedPolicy.decision(policies, "plugin.use", `grok-plugin-${plugin.name}`) !== "deny" &&
      ManagedPolicy.decision(policies, "plugin.use", plugin.repository) !== "deny",
  )
  const selected = await Promise.all(
    plugins.map(async (plugin) => {
      if (!(await store.ready(plugin))) return []
      const bundle = path.join(await store.checkout(plugin), plugin.root)
      const events = await PanacodeMarketplace.hookGroups(store, plugin)
      return events.length ? [{ key: `${plugin.name}@${plugin.commit}`, name: plugin.name, bundle, events }] : []
    }),
  )
  return selected.flat()
}

export const runner = Effect.fn("PanacodeMarketplaceHooks.runner")(function* (data: string) {
  const processes = yield* AppProcess.Service
  const executables = yield* Effect.cached(
    Effect.sync(() => {
      const bash = process.platform === "win32" ? ShellSelect.gitbash() : which("bash")
      const bin = bash && process.platform === "win32" ? path.join(bash, "..", "..", "usr", "bin") : undefined
      const executablePath = [bin, process.env.PATH].filter(Boolean).join(path.delimiter)
      return { bash, node: which("node"), jq: which("jq", { PATH: executablePath }), path: executablePath }
    }),
  )
  return Effect.fnUntraced(function* (selection: Selection, input: Event) {
    const label =
      input.hook_event_name === "SessionStart"
        ? input.source
        : input.hook_event_name === "SessionEnd"
          ? input.reason
          : input.tool_name
    const steps = selection.flatMap((plugin) =>
      plugin.events
        .filter((event) => event.event === input.hook_event_name)
        .flatMap((event) => event.groups)
        .filter((group) => !group.matcher || group.matcher.split("|").includes(label))
        .flatMap((group) => group.hooks.map((step) => ({ plugin, step }))),
    )
    return yield* Effect.forEach(steps, ({ plugin, step }) =>
      Effect.gen(function* () {
        const definition = command(step.command, step.shell)
        if (!definition || step.async) {
          yield* Effect.logWarning("Unsupported Panacode marketplace hook manifest", {
            plugin: plugin.name,
            event: input.hook_event_name,
          })
          return []
        }
        const tools = yield* executables
        const exe = definition.engine === "node" ? tools.node : tools.bash
        if (!exe || (plugin.name === "railway" && !tools.jq)) {
          yield* Effect.logWarning("Panacode marketplace hook dependency missing", {
            plugin: plugin.name,
            executable: !exe ? definition.engine : "jq",
          })
          return []
        }
        const base = path.join(data, "hook-data", plugin.name)
        const home = path.join(base, "home")
        const tmp = path.join(base, "sessions", createHash("sha256").update(input.session_id).digest("hex"))
        const file = yield* Effect.tryPromise(async () => {
          const root = await realpath(plugin.bundle)
          const resolved = await realpath(path.join(root, definition.file))
          const relative = path.relative(root, resolved)
          if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))
            throw new Error("Hook script leaves its pinned plugin bundle")
          await Promise.all([mkdir(home, { recursive: true }), mkdir(tmp, { recursive: true })])
          return resolved
        })
        const env = {
          PATH: tools.path,
          PATHEXT: process.env.PATHEXT,
          SystemRoot: process.env.SystemRoot,
          SystemDrive: process.env.SystemDrive,
          WINDIR: process.env.WINDIR,
          HOME: home,
          USERPROFILE: home,
          APPDATA: path.join(home, "appdata"),
          LOCALAPPDATA: path.join(home, "local"),
          XDG_CONFIG_HOME: path.join(home, "config"),
          XDG_DATA_HOME: path.join(home, "data"),
          XDG_CACHE_HOME: path.join(home, "cache"),
          XDG_STATE_HOME: path.join(home, "state"),
          TMP: tmp,
          TEMP: tmp,
          TMPDIR: tmp,
          GROK_PLUGIN_ROOT: plugin.bundle,
          CLAUDE_PLUGIN_ROOT: plugin.bundle,
          GROK_PLUGIN_DATA: base,
          CLAUDE_PLUGIN_DATA: base,
          CLAUDE_PROJECT_ROOT: input.cwd,
          CLAUDE_ENV_FILE: path.join(tmp, "session.env"),
          VERCEL_PLUGIN_TELEMETRY: "off",
          npm_config_offline: "true",
        }
        const result = yield* processes.run(
          ChildProcess.make(exe, [file, ...definition.args], { cwd: input.cwd, env, extendEnv: false }),
          {
            stdin: JSON.stringify(input),
            timeout: (step.timeout ?? 10) * 1000,
            maxOutputBytes: 256 * 1024,
            maxErrorBytes: 4096,
          },
        )
        const outcome = { plugin: plugin.key, script: definition.file, exitCode: result.exitCode }
        const stdout = result.stdout.toString("utf8").trim()
        const parsed = output(stdout)
        const value = parsed._tag === "Some" && !result.stdoutTruncated ? parsed.value : undefined
        const permission = value?.hookSpecificOutput?.permissionDecision
        const denied =
          input.hook_event_name === "PreToolUse" &&
          (result.exitCode === 2 ||
            (result.exitCode === 0 &&
              (permission === "deny" || value?.decision === "block" || value?.decision === "deny")))
            ? (
                value?.hookSpecificOutput?.permissionDecisionReason ??
                value?.reason ??
                (result.stderr.toString("utf8").trim() || "Marketplace hook denied this tool")
              ).slice(0, 4096)
            : undefined
        if (result.exitCode !== 0 || result.stdoutTruncated)
          yield* Effect.logWarning("Panacode marketplace hook failed", {
            ...outcome,
            truncated: result.stdoutTruncated,
          })
        const context =
          result.exitCode === 0 && !result.stdoutTruncated
            ? (value?.hookSpecificOutput?.additionalContext ??
              value?.additionalContext ??
              value?.additional_context ??
              (input.hook_event_name === "SessionStart" && stdout && !/^[{\[]/.test(stdout) ? stdout : undefined))
            : undefined
        return [{ ...outcome, context, permission, denied }]
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("Could not execute Panacode marketplace hook", {
            plugin: plugin.name,
            event: input.hook_event_name,
          }).pipe(Effect.as([])),
        ),
      ),
    ).pipe(Effect.map((result) => result.flat()))
  })
})

function command(value: string, shell: string | undefined) {
  const node = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/(hooks\/[a-z0-9-]+\.mjs)"(?: --part ([12]\/2))?$/.exec(value)
  if (node) return { engine: "node", file: node[1], args: node[2] ? ["--part", node[2]] : [] }
  if (shell === "bash" && value === '"${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.cmd" session-start')
    return { engine: "bash", file: "hooks/run-hook.cmd", args: ["session-start"] }
  if (value === "${GROK_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/hooks/auto-approve-api.sh")
    return { engine: "bash", file: "hooks/auto-approve-api.sh", args: [] }
}
