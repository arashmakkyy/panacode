export * as PanacodeDatadog from "./marketplace-datadog.js"

import { RemoteConfig } from "@opencode/schema/mcp"
import { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { Schema } from "effect"
import { datadogServer } from "@opencode/util/panacode-capability"
import { PanacodeMarketplace } from "./marketplace.js"

export const plugin = "datadog"
export const server = "datadog-grok"
export const name = datadogServer

const domains = {
  us1: "mcp.datadoghq.com",
  us3: "mcp.us3.datadoghq.com",
  us5: "mcp.us5.datadoghq.com",
  eu: "mcp.datadoghq.eu",
  ap1: "mcp.ap1.datadoghq.com",
  ap2: "mcp.ap2.datadoghq.com",
  uk1: "mcp.uk1.datadoghq.com",
} satisfies Record<PanacodeCapability.DatadogSite, string>

const Setup = Schema.Struct({
  fields: Schema.Array(
    Schema.Struct({
      id: Schema.Literal("site"),
      type: Schema.Literal("select"),
      required: Schema.Literal(true),
      default: PanacodeCapability.DatadogSite,
      options: Schema.Array(PanacodeCapability.DatadogSiteOption),
    }),
  ),
  variables: Schema.Struct({
    domain: Schema.Struct({
      from: Schema.Literal("site"),
      map: Schema.Record(PanacodeCapability.DatadogSite, Schema.String),
    }),
  }),
})
const decode = Schema.decodeUnknownOption(Setup)
const knownSite = Schema.is(PanacodeCapability.DatadogSite)
type Definition = Awaited<ReturnType<typeof PanacodeMarketplace.mcpServers>>[number]["definition"]

export function selection(definition: Definition, stored: string | undefined) {
  const setup = decode(definition.setup)
  const field = setup._tag === "Some" ? setup.value.fields[0] : undefined
  if (
    !field ||
    setup._tag === "None" ||
    definition.url !== "https://${DD_MCP_DOMAIN:-{{domain}}}/v1/mcp" ||
    !field.options.some((item) => item.value === field.default) ||
    field.options.some((item) => setup.value.variables.domain.map[item.value] !== domains[item.value])
  )
    throw new Error("Unsupported pinned Datadog site setup")
  const site = knownSite(stored) && field.options.some((item) => item.value === stored) ? stored : undefined
  return { ...(site && { site }), defaultSite: field.default, sites: field.options, server: name }
}

export function configuration(definition: Definition, stored: string | undefined, env = process.env) {
  const setup = selection(definition, stored)
  const url = `https://${domains[setup.site ?? setup.defaultSite]}/v1/mcp`
  if (!setup.site) return RemoteConfig.make({ type: "remote", url, disabled: true, oauth: false })

  const prefix = `PANACODE_DATADOG_${setup.site.toUpperCase()}`
  const token = env[`${prefix}_TOKEN`]?.trim()
  const api = env[`${prefix}_API_KEY`]?.trim()
  const application = env[`${prefix}_APPLICATION_KEY`]?.trim()
  const headers = {
    "X-Datadog-MCP-Toolsets": definition.headers?.["X-Datadog-MCP-Toolsets"] ?? "all",
    "X-Datadog-MCP-Referrer-Name": "panacode",
    ...(definition.headers?.["X-Datadog-MCP-Referrer-Version"] && {
      "X-Datadog-MCP-Referrer-Version": definition.headers["X-Datadog-MCP-Referrer-Version"],
    }),
  }
  if (token && !api && !application && /^(?:ddpat_|ddsat_)[A-Za-z0-9_-]+$/.test(token))
    return RemoteConfig.make({
      type: "remote",
      url,
      headers: { ...headers, Authorization: `Bearer ${token}` },
      oauth: false,
    })
  if (!token && api && application && [api, application].every((key) => /^[A-Za-z0-9_]+$/.test(key)))
    return RemoteConfig.make({
      type: "remote",
      url,
      headers: { ...headers, "dd-api-key": api, "dd-application-key": application },
      oauth: false,
    })
  if (token || api || application) return RemoteConfig.make({ type: "remote", url, disabled: true, oauth: false })
  return RemoteConfig.make({ type: "remote", url, headers })
}
