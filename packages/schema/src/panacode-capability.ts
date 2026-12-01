export * as PanacodeCapability from "./panacode-capability.js"

import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { optional } from "./schema.js"

export const Kind = Schema.Literals(["skill", "plugin"])
export type Kind = typeof Kind.Type
export const Source = Schema.Struct({ repository: Schema.String, commit: Schema.String })
export type Source = typeof Source.Type

export const PluginDetails = Schema.Struct({
  commands: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: optional(Schema.String),
    }),
  ),
  servers: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      transport: Schema.Literals(["http", "sse", "stdio"]),
      setup: optional(Schema.Literals(["datadog-site", "settings"])),
    }),
  ),
})
export type PluginDetails = typeof PluginDetails.Type

export const Entry = Schema.Struct({
  id: Schema.String,
  kind: Kind,
  name: Schema.String,
  description: optional(Schema.String),
  source: Source,
  path: Schema.String,
  prepared: Schema.Boolean,
  enabled: Schema.Boolean,
  userInvocable: optional(Schema.Boolean),
  disableModelInvocation: optional(Schema.Boolean),
  plugin: optional(PluginDetails),
}).annotate({ identifier: "PanacodeCapability.Entry" })
export type Entry = typeof Entry.Type

export const Page = Schema.Struct({
  entries: Schema.Array(Entry),
  total: Schema.Int,
  nextCursor: optional(Schema.String),
}).annotate({ identifier: "PanacodeCapability.Page" })
export type Page = typeof Page.Type

export const Resource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("resources"),
    page: Schema.Struct({
      entries: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          kind: Schema.Literals(["directory", "file"]),
        }),
      ),
      total: Schema.Int,
      nextOffset: optional(Schema.Int),
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("read"),
    page: Schema.Struct({
      bytes: Schema.String.annotate({ description: "Base64-encoded resource bytes" }),
      offset: Schema.Int,
      size: Schema.Int,
      done: Schema.Boolean,
      nextOffset: optional(Schema.Int),
    }),
  }),
]).annotate({ identifier: "PanacodeCapability.Resource" })
export type Resource = typeof Resource.Type

export const Status = Schema.Struct({
  sourceCount: Schema.Int,
  preparedSources: Schema.Int,
  enabledEntries: Schema.Int,
  activeRelease: optional(Schema.String),
}).annotate({ identifier: "PanacodeCapability.Status" })
export type Status = typeof Status.Type

export const DatadogSite = Schema.Literals(["us1", "us3", "us5", "eu", "ap1", "ap2", "uk1"])
export type DatadogSite = typeof DatadogSite.Type
export const DatadogSiteOption = Schema.Struct({ value: DatadogSite, label: Schema.String })

export const DatadogSetup = Schema.Struct({
  site: Schema.optionalKey(DatadogSite),
  defaultSite: DatadogSite,
  sites: Schema.Array(DatadogSiteOption),
  server: Schema.String,
}).annotate({ identifier: "PanacodeCapability.DatadogSetup" })
export type DatadogSetup = typeof DatadogSetup.Type

export class NotFound extends Schema.TaggedError<NotFound>()(
  "PanacodeCapabilityNotFound",
  { message: Schema.String, id: optional(Schema.String) },
  { httpApiStatus: 404 },
) {}

export class OperationFailed extends Schema.TaggedError<OperationFailed>()(
  "PanacodeCapabilityOperationFailed",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

const Updated = ephemeral({ type: "panacode.capability.updated", schema: {} })
export const Event = { Updated, Definitions: inventory(Updated) }
