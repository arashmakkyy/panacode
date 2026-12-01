import { expect } from "bun:test"
import { PanacodeMarketplace } from "@opencode/core/panacode/marketplace"
import { PanacodeMarketplaceAgent } from "@opencode/core/panacode/marketplace-agent"
import { PanacodeMarketplaceCommand } from "@opencode/core/panacode/marketplace-command"
import { Permission } from "@opencode/core/permission"
import { inventory } from "@panacode/catalog/inventory"
import { createStore, prepareCatalog } from "@panacode/catalog/store"
import { Effect, Schema } from "effect"
import { createHash } from "node:crypto"
import path from "node:path"
import { referenceMirrors } from "../../panacode-catalog/test/reference-mirrors"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const sourceRoot = process.env.PANACODE_GROK_SOURCE_ROOT
if (!sourceRoot) throw new Error("Set PANACODE_GROK_SOURCE_ROOT to the directory containing pinned checkouts")
const decodeExpected = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.Literals(["http", "sse", "stdio"]),
    }),
  ),
)

it.live(
  "reads all 36 pinned manifests and resolves every MCP registration from the Git objects",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("panacode-marketplace-manifests-")
      const store = createStore(path.join(tmp.path, "capabilities"))
      yield* Effect.promise(() =>
        prepareCatalog(store, { sources: inventory.sources, skills: [] }, { mirrorFor: referenceMirrors(sourceRoot) }),
      )
      const records = yield* Effect.forEach(
        inventory.plugins,
        (plugin) =>
          Effect.promise(async () => {
            const [servers, agents, commands, hooks] = await Promise.all([
              PanacodeMarketplace.mcpServers(store, plugin),
              PanacodeMarketplace.documents(store, plugin, "agents"),
              PanacodeMarketplace.documents(store, plugin, "commands"),
              PanacodeMarketplace.hookGroups(store, plugin),
            ])
            const expected = decodeExpected(plugin.components.mcpServers ?? [])
            expect(servers.map((server) => ({ name: server.name, description: server.transport }))).toEqual([
              ...expected,
            ])
            const researcher = agents.find((agent) => agent.name === "company-researcher")
            if (researcher) {
              const rules = PanacodeMarketplaceAgent.permissions(researcher.fields) ?? []
              expect(Permission.evaluate("read", ".", rules).effect).toBe("allow")
              expect(Permission.evaluate("shell", "*", rules).effect).toBe("deny")
              expect(Permission.evaluate("execute", "*", rules).effect).toBe("deny")
            }
            const envCommand = plugin.name === "vercel" ? commands.find((command) => command.name === "env") : undefined
            if (envCommand) {
              const rendered = PanacodeMarketplaceCommand.render(envCommand.content, "list fixture", {
                sessionID: "ses_test",
                root: tmp.path,
                directory: path.join(tmp.path, "commands"),
                data: path.join(tmp.path, "data"),
              })
              expect(rendered).toContain('Based on "list fixture"')
              expect(rendered).not.toContain("$ARGUMENTS")
            }
            const contentDigest = (items: typeof agents) =>
              items.map((item) => ({
                path: item.file,
                name: item.name,
                digest: createHash("sha256").update(item.content).digest("hex"),
                invocable: item.invocable,
                directoryDiscovered: item.directoryDiscovered,
                ...(item.fields.model !== undefined && { model: item.fields.model }),
                ...(item.fields.is_background !== undefined && { background: item.fields.is_background }),
              }))
            return {
              plugin: plugin.name,
              repository: plugin.repository,
              commit: plugin.commit,
              agents: contentDigest(agents),
              commands: contentDigest(commands),
              hooks: hooks.map((hook) => ({
                event: hook.event,
                source: hook.source,
                groups: hook.groups.map((group) => ({
                  matcher: group.matcher,
                  commands: group.hooks.map((step) => createHash("sha256").update(step.command).digest("hex")),
                })),
              })),
              servers: servers.map((server) => ({
                name: server.name,
                transport: server.transport,
                source: server.source,
                ...(server.definition.url && {
                  origin: URL.canParse(server.definition.url) ? new URL(server.definition.url).origin : undefined,
                  templatedEndpoint: !URL.canParse(server.definition.url),
                }),
                ...(server.definition.command && { executable: server.definition.command }),
                ...(server.definition.headers && { headerNames: Object.keys(server.definition.headers) }),
                ...(server.definition.setup !== undefined && { declaresSetup: true }),
                ...(server.definition.oauth !== undefined && { declaresOAuth: true }),
              })),
            }
          }),
        { concurrency: 4 },
      )
      expect(records).toHaveLength(36)
      expect(records.flatMap((record) => record.agents)).toHaveLength(6)
      expect(records.flatMap((record) => record.commands)).toHaveLength(9)
      expect(records.find((record) => record.plugin === "vercel")?.commands).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "conventions", path: "commands/_conventions.md", invocable: false }),
          expect.objectContaining({ name: "deploy", invocable: true, directoryDiscovered: false }),
        ]),
      )
      const hooks = records.flatMap((record) => record.hooks.flatMap((hook) => hook.groups))
      expect(hooks).toHaveLength(5)
      expect(hooks.flatMap((group) => group.commands)).toHaveLength(8)
      const counts = Map.groupBy(
        records.flatMap((record) => record.servers),
        (server) => server.transport,
      )
      expect(counts.get("http")).toHaveLength(28)
      expect(counts.get("stdio")).toHaveLength(3)
      const report = process.env.PANACODE_GROK_MANIFEST_REPORT
      if (report) yield* Effect.promise(() => Bun.write(report, JSON.stringify({ records }, null, 2) + "\n"))
    }),
  600_000,
)
