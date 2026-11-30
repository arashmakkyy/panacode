import { Location } from "@opencode/schema/location"
import { PanacodeBudget } from "@opencode/schema/panacode-budget"
import { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { Session } from "@opencode/schema/session"
import { Skill } from "@opencode/schema/skill"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const EntryID = Schema.Struct({ id: Schema.String })
const errors = [PanacodeCapability.NotFound, PanacodeCapability.OperationFailed] as const
const pagination = {
  ...LocationQuery.fields,
  kind: Schema.optional(PanacodeCapability.Kind),
  cursor: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 }))),
}

function documentation(method: string, summary: string) {
  return OpenApi.annotations({
    identifier: `experimental.panacode.${method}`,
    summary,
    description: "Experimental: may change without compatibility guarantees.",
  })
}

export const PanacodeCapabilityGroup = HttpApiGroup.make("server.panacode")
  .add(
    HttpApiEndpoint.get("panacode.automationBudget", "/api/experimental/panacode/automation-budget", {
      query: Schema.Struct({
        sessionID: Session.ID,
        offset: Schema.optional(Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
      }),
      success: Schema.Struct({ data: PanacodeBudget.View }),
      error: errors,
    }).annotateMerge(documentation("automationBudget", "Get shared session automation limits and ledger")),
    HttpApiEndpoint.post("panacode.setAutomationBudget", "/api/experimental/panacode/automation-budget", {
      payload: Schema.Struct({ sessionID: Session.ID, limits: PanacodeBudget.Limits }),
      success: Schema.Struct({ data: PanacodeBudget.View }),
      error: errors,
    }).annotateMerge(documentation("setAutomationBudget", "Set limits on the owner session's automation budget")),
    HttpApiEndpoint.get("panacode.datadogSetup", "/api/experimental/panacode/datadog", {
      query: LocationQuery,
      success: Location.response(PanacodeCapability.DatadogSetup),
      error: errors,
    }).annotateMerge(documentation("datadogSetup", "Get the Datadog marketplace site choices")),
    HttpApiEndpoint.post("panacode.setDatadogSite", "/api/experimental/panacode/datadog", {
      query: LocationQuery,
      payload: Schema.Struct({ site: PanacodeCapability.DatadogSite }),
      success: Location.response(PanacodeCapability.DatadogSetup),
      error: errors,
    }).annotateMerge(documentation("setDatadogSite", "Set the Datadog marketplace site")),
    HttpApiEndpoint.get("panacode.list", "/api/experimental/panacode/list", {
      query: Schema.Struct(pagination),
      success: Location.response(PanacodeCapability.Page),
      error: errors,
    }).annotateMerge(documentation("list", "List Panacode capabilities")),
    HttpApiEndpoint.get("panacode.search", "/api/experimental/panacode/search", {
      query: Schema.Struct({ ...pagination, query: Schema.String.check(Schema.isMaxLength(512)) }),
      success: Location.response(PanacodeCapability.Page),
      error: errors,
    }).annotateMerge(documentation("search", "Search Panacode capabilities")),
    HttpApiEndpoint.get("panacode.describe", "/api/experimental/panacode/describe", {
      query: Schema.Struct({ ...LocationQuery.fields, ...EntryID.fields }),
      success: Location.response(PanacodeCapability.Entry),
      error: errors,
    }).annotateMerge(documentation("describe", "Describe a Panacode capability")),
    HttpApiEndpoint.get("panacode.status", "/api/experimental/panacode/status", {
      query: LocationQuery,
      success: Location.response(PanacodeCapability.Status),
      error: errors,
    }).annotateMerge(documentation("status", "Get Panacode capability status")),
    HttpApiEndpoint.get("panacode.resource", "/api/experimental/panacode/resource", {
      query: Schema.Struct({
        ...LocationQuery.fields,
        sessionID: Session.ID,
        id: Skill.ID,
        commit: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))),
        operation: Schema.Literals(["resources", "read"]),
        path: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
        offset: Schema.optional(
          Schema.NumberFromString.check(
            Schema.isInt(),
            Schema.isBetween({
              minimum: 0,
              maximum: Number.MAX_SAFE_INTEGER,
            }),
          ),
        ),
        limit: Schema.optional(
          Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 65536 })),
        ),
      }),
      success: Schema.Struct({ data: PanacodeCapability.Resource }),
      error: errors,
    }).annotateMerge(documentation("resource", "List or read a pinned skill resource with session permissions")),
    HttpApiEndpoint.post("panacode.prepare", "/api/experimental/panacode/prepare", {
      query: LocationQuery,
      payload: Schema.Struct({ id: Schema.optional(Schema.String) }),
      success: Location.response(PanacodeCapability.Status),
      error: errors,
    }).annotateMerge(documentation("prepare", "Prepare Panacode capability sources")),
    HttpApiEndpoint.post("panacode.enable", "/api/experimental/panacode/enable", {
      query: LocationQuery,
      payload: EntryID,
      success: Location.response(PanacodeCapability.Entry),
      error: errors,
    }).annotateMerge(documentation("enable", "Enable a prepared Panacode capability")),
    HttpApiEndpoint.post("panacode.disable", "/api/experimental/panacode/disable", {
      query: LocationQuery,
      payload: EntryID,
      success: Location.response(PanacodeCapability.Entry),
      error: errors,
    }).annotateMerge(documentation("disable", "Disable a Panacode capability")),
    HttpApiEndpoint.post("panacode.rollback", "/api/experimental/panacode/rollback", {
      query: LocationQuery,
      payload: Schema.Struct({}),
      success: Location.response(PanacodeCapability.Status),
      error: errors,
    }).annotateMerge(documentation("rollback", "Roll back the Panacode catalog release")),
  )
  .annotateMerge(locationQueryOpenApi)
