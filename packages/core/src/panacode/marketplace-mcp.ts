export * as PanacodeMarketplaceMcp from "./marketplace-mcp.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { LocalConfig, OAuthConfig, RemoteConfig, TimeoutConfig, type ServerConfig } from "@opencode/schema/mcp"
import { Global } from "@opencode/util/global"
import { Effect, Schema, Semaphore, Stream } from "effect"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { ManagedPolicy } from "../managed-policy.js"
import { PanacodeDatadog } from "./marketplace-datadog.js"
import { PanacodeMarketplace } from "./marketplace.js"

const OAuth = Schema.Struct({
  clientId: Schema.optionalKey(Schema.String),
  clientSecret: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
})
const oauth = Schema.decodeUnknownSync(Schema.Union([Schema.Literal(false), OAuth]))
const placeholder = /\$\{[^}]+\}/

export function serverName(plugin: string, server: string) {
  return PanacodeMarketplace.componentName(plugin, server)
}

export const Plugin = {
  id: "panacode.marketplace.mcp",
  effect: Effect.fn("PanacodeMarketplaceMcp.Plugin")(function* (ctx: Context) {
    const global = yield* Global.Service
    const flags = yield* Flag.Service
    const config = yield* Config.Service
    const location = yield* Location.Service
    const mutex = yield* Semaphore.make(1)
    let servers: ReadonlyMap<string, ServerConfig> = new Map()

    const refresh = Effect.fnUntraced(function* () {
      if (!(yield* flags.enabled("panacode_capabilities"))) {
        servers = new Map()
        return
      }
      const statements = ManagedPolicy.statements(yield* config.entries())
      servers = yield* Effect.tryPromise(() =>
        configuredServers(path.join(global.data, "capabilities"), location.workspaceID === undefined, statements),
      )
    }, mutex.withPermit)

    yield* ctx.event.subscribe({ types: ["panacode.capability.updated", "config.updated"] }).pipe(
      Stream.runForEach(() =>
        refresh().pipe(
          Effect.andThen(ctx.mcp.reload()),
          Effect.catchCause((cause) =>
            Effect.logError("Failed to refresh Panacode marketplace MCP servers", { cause }),
          ),
        ),
      ),
      Effect.ignore,
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* refresh().pipe(Effect.orDie)
    yield* ctx.mcp
      .transform((editor) => {
        for (const [name, server] of servers) if (!editor.get(name)) editor.set(name, server)
      })
      .pipe(Effect.orDie)
  }),
}

async function configuredServers(data: string, local: boolean, policies: ReturnType<typeof ManagedPolicy.statements>) {
  const [{ createStore }, { inventory }] = await Promise.all([
    import("@panacode/catalog/store"),
    import("@panacode/catalog/inventory"),
  ])
  const store = createStore(data)
  const [catalog, enabled] = await Promise.all([store.activeInventory(inventory), store.enabled()])
  const plugins = catalog.plugins.filter((plugin) => {
    const id = `grok-plugin-${plugin.name}`
    return (
      enabled.has(id) &&
      ManagedPolicy.decision(policies, "plugin.use", id) !== "deny" &&
      ManagedPolicy.decision(policies, "plugin.use", plugin.repository) !== "deny"
    )
  })
  const entries = await Promise.all(
    plugins.map(async (plugin) => {
      if (!(await store.ready(plugin))) return []
      const bundle = path.join(await store.checkout(plugin), plugin.root)
      const directory = path.join(data, "plugin-data", plugin.name)
      return Promise.all(
        (await PanacodeMarketplace.mcpServers(store, plugin)).map(async (entry) => {
          const name = serverName(plugin.name, entry.name)
          if (ManagedPolicy.decision(policies, "mcp.use", name) === "deny") return
          if (plugin.name === PanacodeDatadog.plugin && entry.name === PanacodeDatadog.server)
            return [name, PanacodeDatadog.configuration(entry.definition, await store.datadogSite())] as const
          return [name, await configuration(entry, bundle, directory, local)] as const
        }),
      )
    }),
  )
  return new Map<string, ServerConfig>(entries.flat().filter((entry) => entry !== undefined))
}

async function configuration(
  entry: Awaited<ReturnType<typeof PanacodeMarketplace.mcpServers>>[number],
  bundle: string,
  data: string,
  local: boolean,
): Promise<ServerConfig> {
  const definition = entry.definition
  if (entry.transport === "stdio") {
    if (!definition.command) throw new Error(`Missing executable for ${entry.name}`)
    const replace = (value: string) =>
      value
        .replace(/\$\{(?:GROK|CLAUDE)_PLUGIN_ROOT\}/g, () => bundle)
        .replace(/\$\{(?:GROK|CLAUDE)_PLUGIN_DATA\}/g, () => data)
    const command = [definition.command, ...(definition.args ?? [])].map(replace)
    const configured = Object.fromEntries(
      Object.entries(definition.env ?? {}).map(([key, value]) => [key, replace(value)]),
    )
    const disabled = !local || [...command, ...Object.values(configured)].some((value) => placeholder.test(value))
    const home = path.join(data, "home")
    const environment = {
      ...configured,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, "appdata"),
      LOCALAPPDATA: path.join(home, "local"),
      XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      XDG_DATA_HOME: path.join(home, "data"),
      XDG_STATE_HOME: path.join(home, "state"),
      npm_config_cache: path.join(data, "npm"),
      npm_config_yes: "true",
      UV_CACHE_DIR: path.join(data, "uv"),
      CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1",
      MDB_MCP_TELEMETRY: "disabled",
      ...(entry.name === "browser-use" && {
        ANONYMIZED_TELEMETRY: "false",
        BU_NAME: "panacode",
        BH_RUNTIME_DIR: path.join(data, "ipc"),
        BH_TMP_DIR: path.join(data, "ipc"),
      }),
    }
    if (!disabled) await mkdir(home, { recursive: true })
    return LocalConfig.make({
      type: "local",
      command,
      cwd: bundle,
      environment,
      disabled,
      // The package runner may still be downloading the server during its first handshake.
      ...(["npx", "uvx"].includes(command[0]) && { timeout: TimeoutConfig.make({ startup: 120_000 }) }),
    })
  }
  const url = definition.url
  if (!url) throw new Error(`Missing endpoint for ${entry.name}`)
  const disabled = PanacodeMarketplace.needsRemoteSetup(definition)
  if (!disabled && new URL(url).protocol !== "https:") throw new Error(`Expected an HTTPS endpoint for ${entry.name}`)
  const parsed = definition.oauth === undefined ? undefined : oauth(definition.oauth)
  const authentication =
    parsed === undefined || parsed === false
      ? parsed
      : OAuthConfig.make({
          ...(parsed.clientId !== undefined && { client_id: parsed.clientId }),
          ...(parsed.clientSecret !== undefined && { client_secret: parsed.clientSecret }),
          ...(parsed.scope !== undefined && { scope: parsed.scope }),
        })
  return RemoteConfig.make({
    type: "remote",
    url,
    disabled,
    ...(definition.headers !== undefined && { headers: definition.headers }),
    ...(authentication !== undefined && { oauth: authentication }),
  })
}
