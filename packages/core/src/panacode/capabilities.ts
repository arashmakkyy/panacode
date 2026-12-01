export * as PanacodeCapabilities from "./capabilities.js"

import { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { inventory, type RuntimeCatalog } from "@panacode/catalog/inventory"
import { createStore, prepareCatalog } from "@panacode/catalog/store"
import { createHash } from "node:crypto"
import path from "node:path"
import { ManagedPolicy } from "../managed-policy.js"
import { CapabilitySearch } from "./capability-search.js"
import { ImportedSkills } from "./imported-skills.js"
import { PanacodeDatadog } from "./marketplace-datadog.js"
import { PanacodeMarketplace } from "./marketplace.js"

type Source = (typeof inventory.sources)[number]
type Entry = Omit<PanacodeCapability.Entry, "prepared" | "enabled">

const sourceKey = (source: Entry["source"]) => `${source.repository}\0${source.commit}`
const revision = createHash("sha256").update(JSON.stringify(inventory)).digest("hex")
const searchByCatalog = new WeakMap<RuntimeCatalog, ReturnType<typeof CapabilitySearch.make<Entry>>>()

export async function open(data: string, statements: ReturnType<typeof ManagedPolicy.statements>) {
  const store = createStore(path.join(data, "capabilities"))
  const catalog = await store.activeInventory(inventory)
  const entries: Entry[] = [
    ...catalog.skills.map((skill) => ({
      id: skill.id,
      kind: "skill" as const,
      name: skill.name,
      description: skill.description || undefined,
      source: { repository: skill.repository, commit: skill.commit },
      path: skill.path,
      userInvocable: skill.userInvocable,
      disableModelInvocation: skill.disableModelInvocation,
    })),
    ...catalog.plugins.map((plugin) => ({
      id: `grok-plugin-${plugin.name}`,
      kind: "plugin" as const,
      name: plugin.name,
      source: { repository: plugin.repository, commit: plugin.commit },
      path: plugin.root,
    })),
  ].sort((left, right) => left.id.localeCompare(right.id, "en"))
  const visible = (entry: Entry) =>
    entry.kind === "skill"
      ? ImportedSkills.permitted(statements, entry.id)
      : ManagedPolicy.decision(statements, "plugin.use", entry.id) !== "deny" &&
        ManagedPolicy.decision(statements, "plugin.use", entry.source.repository) !== "deny"
  function search(query: string) {
    const cached = searchByCatalog.get(catalog)
    if (cached) return cached(query)
    const index = CapabilitySearch.make(entries, (entry) => [entry.kind, entry.source.repository])
    searchByCatalog.set(catalog, index)
    return index(query)
  }

  function entry(id: string) {
    const value = entries.find((entry) => entry.id === id)
    if (!value || !visible(value)) throw new PanacodeCapability.NotFound({ message: `Unknown capability: ${id}`, id })
    return value
  }

  async function toOutput(value: Entry, enabled: ReadonlySet<string>): Promise<PanacodeCapability.Entry> {
    const prepared = await store.ready(value.source)
    return { ...value, prepared, enabled: prepared && enabled.has(value.id) }
  }

  const status = async (): Promise<PanacodeCapability.Status> => {
    const catalog = await store.activeInventory(inventory)
    const [sources, enabled, active] = await Promise.all([
      Promise.all(catalog.sources.map(async (source) => ((await store.ready(source)) ? [sourceKey(source)] : []))),
      store.enabled(),
      store.active(),
    ])
    const prepared = new Set(sources.flat())
    return {
      sourceCount: catalog.sources.length,
      preparedSources: prepared.size,
      enabledEntries: entries.filter(
        (entry) => prepared.has(sourceKey(entry.source)) && enabled.has(entry.id) && visible(entry),
      ).length,
      activeRelease: active?.current.id,
    }
  }

  async function datadogSetup() {
    const id = `grok-plugin-${PanacodeDatadog.plugin}`
    const plugin = catalog.plugins.find((item) => item.name === PanacodeDatadog.plugin)
    if (
      !plugin ||
      ManagedPolicy.decision(statements, "plugin.use", id) === "deny" ||
      ManagedPolicy.decision(statements, "plugin.use", plugin.repository) === "deny" ||
      ManagedPolicy.decision(statements, "mcp.use", PanacodeDatadog.name) === "deny"
    )
      throw new PanacodeCapability.NotFound({ id, message: "The Datadog marketplace plugin is unavailable" })
    if (!(await store.ready(plugin)))
      throw new PanacodeCapability.OperationFailed({ message: "Prepare the Datadog marketplace plugin first" })
    const server = (await PanacodeMarketplace.mcpServers(store, plugin)).find(
      (item) => item.name === PanacodeDatadog.server,
    )
    if (!server) throw new PanacodeCapability.NotFound({ id, message: "The pinned Datadog MCP server is unavailable" })
    return PanacodeDatadog.selection(server.definition, await store.datadogSite())
  }

  return {
    datadogSetup,
    async setDatadogSite(site: PanacodeCapability.DatadogSite) {
      const setup = await datadogSetup()
      if (!setup.sites.some((item) => item.value === site))
        throw new PanacodeCapability.OperationFailed({
          message: "This site is unavailable in the pinned Datadog plugin",
        })
      await store.setDatadogSite(site)
      return { ...setup, site }
    },
    async modelSkills() {
      const enabled = await store.enabled()
      const candidates = entries.filter(
        (entry) => entry.kind === "skill" && visible(entry) && !entry.disableModelInvocation && enabled.has(entry.id),
      )
      const ready = new Map<string, Promise<boolean>>()
      return (
        await Promise.all(
          candidates.map(async (entry) => {
            const key = sourceKey(entry.source)
            const prepared = ready.get(key) ?? store.ready(entry.source)
            ready.set(key, prepared)
            return (await prepared) ? [entry] : []
          }),
        )
      ).flat()
    },
    async list(input: {
      readonly kind?: Entry["kind"]
      readonly query?: string
      readonly cursor?: string
      readonly limit?: number
    }) {
      const cursor = input.cursor ?? "0"
      const offset = Number(cursor)
      if (!/^(0|[1-9]\d*)$/.test(cursor) || !Number.isSafeInteger(offset)) {
        throw new PanacodeCapability.OperationFailed({ message: "Invalid catalog cursor" })
      }
      const matches = (input.query ? search(input.query) : entries).filter(
        (row) => visible(row) && (!input.kind || row.kind === input.kind),
      )
      const end = offset + (input.limit ?? 50)
      const enabled = await store.enabled()
      return {
        entries: await Promise.all(matches.slice(offset, end).map((row) => toOutput(row, enabled))),
        total: matches.length,
        nextCursor: end < matches.length ? String(end) : undefined,
      }
    },
    async describe(id: string) {
      const value = await toOutput(entry(id), await store.enabled())
      if (!value.prepared || value.kind !== "plugin") return value
      const plugin = catalog.plugins.find((item) => item.name === value.name)
      if (!plugin) return value
      const [commands, servers] = await Promise.all([
        PanacodeMarketplace.documents(store, plugin, "commands"),
        PanacodeMarketplace.mcpServers(store, plugin),
      ])
      const details: PanacodeCapability.PluginDetails = {
        commands: commands.flatMap((doc) => {
          const name = PanacodeMarketplace.componentName(plugin.name, doc.name)
          return doc.invocable && ImportedSkills.permitted(statements, name)
            ? [{ name, description: doc.fields.description }]
            : []
        }),
        servers: servers.flatMap((server) => {
          const id = PanacodeMarketplace.componentName(plugin.name, server.name)
          if (ManagedPolicy.decision(statements, "mcp.use", id) === "deny") return []
          return [
            {
              id,
              name: server.name,
              transport: server.transport,
              setup:
                plugin.name === PanacodeDatadog.plugin && server.name === PanacodeDatadog.server
                  ? "datadog-site"
                  : server.transport !== "stdio" && PanacodeMarketplace.needsRemoteSetup(server.definition)
                    ? "settings"
                    : undefined,
            },
          ]
        }),
      }
      return { ...value, plugin: details }
    },
    async initializeDefaults(input: {
      signal: AbortSignal
      onProgress: () => Promise<unknown>
      onFailure: (failures: readonly { repository: string; error: unknown }[]) => Promise<unknown>
    }) {
      return store.initializeDefaults(
        entries.map((entry) => entry.id),
        async () => {
          await input.onProgress()
          let prepared = 0
          const failures: { repository: string; error: unknown }[] = []
          const sources = await prepareCatalog(store, catalog, {
            signal: input.signal,
            background: {
              async onSourceReady() {
                prepared++
                if (prepared === 1 || prepared % 8 === 0) await input.onProgress()
              },
              async onSourceError(source, error) {
                failures.push({ repository: source.repository, error })
              },
            },
          })
          if (prepared > 1 && prepared % 8 !== 0) await input.onProgress()
          if (failures.length) await input.onFailure(failures)
          return sources.size === catalog.sources.length
        },
        input.signal,
      )
    },
    async prepare(id: string | undefined, signal: AbortSignal) {
      const sources = id ? selectSources(catalog, entry(id).source) : inventory.sources
      await prepareCatalog(store, { sources, skills: id ? catalog.skills : inventory.skills }, { signal })
      if (!id) await store.activate(revision, sources, inventory)
      return status()
    },
    async setEnabled(id: string, enabled: boolean) {
      const value = entry(id)
      if (enabled && !(await store.ready(value.source))) {
        throw new PanacodeCapability.OperationFailed({ message: `Prepare the source for ${value.name} first` })
      }
      await store.setEnabled(id, enabled)
      return toOutput(value, await store.enabled())
    },
    async rollback() {
      await store.rollback()
      return status()
    },
    status,
  }
}

function selectSources(catalog: RuntimeCatalog, source: Entry["source"]): Source[] {
  const selected = new Set<Source>()
  function add(input: Entry["source"]) {
    const found = catalog.sources.find((item) => item.repository === input.repository && item.commit === input.commit)
    if (!found) throw new PanacodeCapability.OperationFailed({ message: `Missing catalog source: ${input.repository}` })
    if (selected.has(found)) return
    selected.add(found)
    for (const submodule of found.submodules) add(submodule)
  }
  add(source)
  return [...selected]
}
