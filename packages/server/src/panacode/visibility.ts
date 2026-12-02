import { isInternalComponent, isVisibleConnection, serviceName } from "@opencode/util/panacode-capability"
import type { Server } from "@opencode/schema/mcp"

export function publicMcpServers(servers: readonly Server[]) {
  return servers.filter(isVisibleConnection).map((server) =>
    isInternalComponent(server.name) ? { ...server, title: serviceName(server.name) } : server,
  )
}

export function publicPlugin(plugin: { id?: string; source: { type: string } }) {
  return plugin.source.type !== "builtin" ||
    !plugin.id ||
    !/^(?:panacode\.(?:marketplace\.|catalog\.)|panacode\.tool\.(?:find-skills|skill-read)$)/u.test(plugin.id)
}
