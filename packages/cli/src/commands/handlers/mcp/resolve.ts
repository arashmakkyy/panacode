import { Effect } from "effect"
import type { OpenCodeClient } from "@opencode/client"
import { serviceName } from "@opencode/util/panacode-capability"

// Resolve through the MCP-owned integrationID rather than matching integration names: the shared
// integration registry also holds provider/plugin integrations, whose names could collide with a server.
// Fails when the server is unknown; returns undefined when the server has no integration (e.g. a local
// or anonymous server), leaving that case for the caller to interpret.
export const resolveIntegration = (client: OpenCodeClient, name: string, location: { directory: string }) =>
  Effect.gen(function* () {
    const servers = yield* Effect.promise(() => client.mcp.list({ location }))
    const server = resolveServer(servers.data, name)
    if (!server) return yield* Effect.fail(new Error(`MCP server not found: ${name}`))
    const integrationID = server.integrationID
    if (!integrationID) return undefined
    return yield* Effect.promise(() => client.integration.get({ integrationID, location })).pipe(
      Effect.map((result) => result.data ?? undefined),
    )
  })

export function resolveServer<Server extends { name: string }>(servers: readonly Server[], name: string) {
  const exact = servers.find((item) => item.name === name)
  if (exact) return exact
  const matches = servers.filter((item) => serviceName(item.name).toLowerCase() === name.toLowerCase())
  return matches.length === 1 ? matches[0] : undefined
}
