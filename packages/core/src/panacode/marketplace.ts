export * as PanacodeMarketplace from "./marketplace.js"

import { Schema } from "effect"
import { componentPrefix } from "@opencode/util/panacode-capability"
import path from "node:path"
import { ConfigMarkdown } from "../config/markdown.js"

const manifestPaths = ["plugin.json", ".grok-plugin/plugin.json", ".claude-plugin/plugin.json"]
const indexManifestPaths = [".grok-plugin/plugin.json", ".cursor-plugin/plugin.json", ".claude-plugin/plugin.json"]
const Server = Schema.Struct({
  type: Schema.optionalKey(Schema.Literals(["http", "sse", "stdio"])),
  url: Schema.optionalKey(Schema.String),
  command: Schema.optionalKey(Schema.String),
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  oauth: Schema.optionalKey(Schema.Unknown),
  setup: Schema.optionalKey(Schema.Unknown),
})
const MCP = Schema.Record(Schema.String, Server)
const Paths = Schema.Union([Schema.String, Schema.Array(Schema.String)])
const Hooks = Schema.Record(
  Schema.String,
  Schema.Array(
    Schema.Struct({
      matcher: Schema.optionalKey(Schema.String),
      hooks: Schema.Array(
        Schema.Struct({
          type: Schema.Literal("command"),
          command: Schema.String,
          powershell: Schema.optionalKey(Schema.String),
          shell: Schema.optionalKey(Schema.String),
          timeout: Schema.optionalKey(Schema.Number),
          async: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    }),
  ),
)
const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      mcpServers: Schema.optionalKey(Schema.Union([Schema.String, MCP])),
      agents: Schema.optionalKey(Paths),
      commands: Schema.optionalKey(Paths),
      hooks: Schema.optionalKey(Schema.Union([Schema.String, Hooks, Schema.Struct({ hooks: Hooks })])),
    }),
  ),
)
const decodeConfig = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      mcpServers: Schema.optionalKey(MCP),
    }),
  ),
)
const decodeHooks = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Union([Schema.Struct({ hooks: Hooks }), Hooks])),
)
const isHooks = Schema.is(Hooks)
const frontmatter = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(Schema.String),
    tools: Schema.optionalKey(Paths),
    disallowedTools: Schema.optionalKey(Paths),
    is_background: Schema.optionalKey(Schema.Boolean),
  }),
)

type Source = { readonly repository: string; readonly commit: string }
type Store = { readonly readPinnedText: (source: Source, target: string) => Promise<string | undefined> }
type Plugin = Source & { readonly name: string; readonly root: string }

export function componentName(plugin: string, name: string) {
  return `${componentPrefix}${plugin}.${name}`
}

export function needsRemoteSetup(definition: typeof Server.Type) {
  return (
    definition.setup !== undefined ||
    [definition.url, ...Object.values(definition.headers ?? {})].some((value) => value && /\$\{[^}]+\}/.test(value))
  )
}

function withinPlugin(root: string, file: string) {
  const relative = path.posix.normalize(file)
  if (
    !file ||
    path.posix.isAbsolute(relative) ||
    relative === "." ||
    relative === ".." ||
    relative.startsWith("../") ||
    /[\\:\0]/.test(file)
  )
    throw new Error(`Path leaves the plugin manifest: ${file}`)
  return path.posix.join(root, relative)
}

async function manifestFor(store: Store, plugin: Plugin, paths: readonly string[]) {
  for (const candidate of paths) {
    const manifest = await store.readPinnedText(plugin, withinPlugin(plugin.root, candidate))
    if (manifest !== undefined) return { path: candidate, value: decodeManifest(manifest) }
  }
}

export async function mcpServers(store: Store, plugin: Plugin) {
  const native = await manifestFor(store, plugin, manifestPaths)
  let declared = native?.value.mcpServers
  let definitionSource = native?.path
  const config = await store.readPinnedText(
    plugin,
    withinPlugin(plugin.root, typeof declared === "string" ? declared : ".mcp.json"),
  )
  if (declared === undefined && config === undefined) {
    // The published index uses alternate manifest paths. Keep an indexed MCP
    // available when the runtime manifest has no MCP declaration of its own.
    const indexed = await manifestFor(store, plugin, indexManifestPaths)
    declared = indexed?.value.mcpServers
    definitionSource = indexed?.path
  }
  const configPath = typeof declared === "string" ? declared : ".mcp.json"
  const configText =
    config ??
    (typeof declared === "string" ? await store.readPinnedText(plugin, withinPlugin(plugin.root, declared)) : undefined)
  const inline = typeof declared === "object" ? declared : undefined
  const file = configText === undefined ? undefined : decodeConfig(configText).mcpServers
  return Object.entries({ ...inline, ...file }).map(([name, definition]) => {
    const transport = definition.type ?? (definition.command ? "stdio" : "http")
    if (transport === "stdio" ? !definition.command : !definition.url) {
      throw new Error(`Incomplete MCP definition ${plugin.name}/${name}`)
    }
    return {
      name,
      transport,
      definition,
      source: file?.[name] === undefined ? definitionSource : configPath,
    }
  })
}

export async function documents(
  store: Store & { readonly pinnedFiles: (source: Source, target: string) => Promise<readonly string[]> },
  plugin: Plugin,
  kind: "agents" | "commands",
) {
  const manifest = await manifestFor(store, plugin, manifestPaths)
  const configured = manifest?.value[kind] ?? [kind]
  const configuredPaths = (typeof configured === "string" ? [configured] : configured).map((entry) =>
    withinPlugin(plugin.root, entry),
  )
  const found = new Map<
    string,
    {
      file: string
      content: string
      fields: ReturnType<typeof frontmatter>
      invocable: boolean
      directoryDiscovered: boolean
    }
  >()
  // The index also walks the conventional directory when the manifest lists individual files.
  for (const root of new Set([...configuredPaths, withinPlugin(plugin.root, kind)])) {
    const files = (await store.pinnedFiles(plugin, root))
      .filter((file) => (file === root || path.posix.dirname(file) === root) && path.posix.extname(file) === ".md")
      .sort()
    for (const file of files) {
      const raw = await store.readPinnedText(plugin, file)
      if (raw === undefined) continue
      const parsed = /^---\r?\n/.test(raw) ? ConfigMarkdown.parse(raw) : { data: {}, content: raw }
      const fields = frontmatter(parsed.data)
      const base = path.posix.basename(file, ".md")
      const name =
        kind === "commands"
          ? base
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-|-$/g, "")
          : (fields.name ?? base)
      const directoryDiscovered = configuredPaths.includes(path.posix.dirname(file))
      const invocable = directoryDiscovered || configuredPaths.includes(file)
      if (name && !found.has(name))
        found.set(name, {
          file,
          content: parsed.content,
          fields,
          invocable,
          directoryDiscovered,
        })
    }
  }
  return [...found].map(([name, value]) => ({ name, ...value }))
}

export async function hookGroups(store: Store, plugin: Plugin) {
  const manifest = await manifestFor(store, plugin, manifestPaths)
  const declared = manifest?.value.hooks
  const file = typeof declared === "string" ? declared : "hooks/hooks.json"
  const text = await store.readPinnedText(plugin, withinPlugin(plugin.root, file))
  const value = text === undefined ? (typeof declared === "object" ? declared : undefined) : decodeHooks(text)
  if (value === undefined) return []
  const hooks = isHooks(value) ? value : value.hooks
  return Object.entries(hooks).map(([event, groups]) => ({
    event,
    source: text === undefined ? manifest?.path : file,
    groups,
  }))
}
