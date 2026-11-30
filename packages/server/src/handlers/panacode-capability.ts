import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { PanacodeAutomationBudget } from "@opencode/core/panacode/automation-budget"
import type { PanacodeBudget } from "@opencode/schema/panacode-budget"
import type { Session as SessionSchema } from "@opencode/schema/session"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Instance } from "@opencode/core/instance/service"
import { ManagedPolicy } from "@opencode/core/managed-policy"
import { Session } from "@opencode/core/session"
import { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import type { PanacodeCapabilities } from "@opencode/core/panacode/capabilities"
import { Api } from "../api"
import { response } from "../location"

export const PanacodeCapabilityHandler = HttpApiBuilder.group(Api, "server.panacode", (handlers) =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const bus = yield* Bus.Service
    const sessions = yield* Session.Service
    const instances = yield* Instance.Service
    const database = yield* Database.Service
    const budget = PanacodeAutomationBudget.make(database.db)
    const automation = (
      sessionID: SessionSchema.ID,
      action: Effect.Effect<PanacodeBudget.View, PanacodeAutomationBudget.Rejected>,
    ) =>
      Effect.gen(function* () {
        const missing = () => new PanacodeCapability.NotFound({ message: "Session automation budget unavailable" })
        const session = yield* sessions.get(sessionID).pipe(Effect.mapError(missing))
        const enabled = yield* Flag.enabled("panacode_automation_budget").pipe(
          instances.provide(session),
          Effect.mapError(missing),
        )
        if (!enabled) return yield* missing()
        const data = yield* action.pipe(
          Effect.mapError((error) => new PanacodeCapability.OperationFailed({ message: error.message })),
        )
        return { data }
      })
    const run = <A>(
      action: (catalog: Awaited<ReturnType<typeof PanacodeCapabilities.open>>, signal: AbortSignal) => Promise<A>,
      changed = false,
    ) =>
      response(
        Effect.gen(function* () {
          const flags = yield* Flag.Service
          if (!(yield* flags.enabled("panacode_capabilities"))) {
            return yield* new PanacodeCapability.NotFound({ message: "The Panacode capability catalog is disabled" })
          }
          const { PanacodeCapabilities } = yield* Effect.promise(() => import("@opencode/core/panacode/capabilities"))
          const config = yield* Config.Service
          const statements = ManagedPolicy.statements(yield* config.entries())
          const result = yield* Effect.tryPromise({
            try: async (signal) => action(await PanacodeCapabilities.open(global.data, statements), signal),
            catch: (cause) =>
              cause instanceof PanacodeCapability.NotFound || cause instanceof PanacodeCapability.OperationFailed
                ? cause
                : new PanacodeCapability.OperationFailed({
                    message: cause instanceof Error ? cause.message : "Panacode capability operation failed",
                  }),
          })
          // Catalog changes are shared by every location in this Panacode profile.
          if (changed) yield* bus.publish(PanacodeCapability.Event.Updated, {}, { global: true })
          return result
        }),
      )
    return handlers
      .handle("panacode.automationBudget", (ctx) =>
        automation(ctx.query.sessionID, budget.view(ctx.query.sessionID, ctx.query.offset)),
      )
      .handle("panacode.setAutomationBudget", (ctx) =>
        automation(ctx.payload.sessionID, budget.configure(ctx.payload.sessionID, ctx.payload.limits)),
      )
      .handle("panacode.datadogSetup", () => run((catalog) => catalog.datadogSetup()))
      .handle("panacode.setDatadogSite", (ctx) => run((catalog) => catalog.setDatadogSite(ctx.payload.site), true))
      .handle("panacode.list", (ctx) => run((catalog) => catalog.list(ctx.query)))
      .handle("panacode.search", (ctx) => run((catalog) => catalog.list(ctx.query)))
      .handle("panacode.describe", (ctx) => run((catalog) => catalog.describe(ctx.query.id)))
      .handle("panacode.status", () => run((catalog) => catalog.status()))
      .handle("panacode.resource", (ctx) =>
        Effect.gen(function* () {
          const unavailable = () =>
            new PanacodeCapability.NotFound({ message: "Skill resource unavailable", id: ctx.query.id })
          const session = yield* sessions.get(ctx.query.sessionID).pipe(Effect.mapError(unavailable))
          const { ImportedSkills } = yield* Effect.promise(() => import("@opencode/core/panacode/imported-skills"))
          const browsing = ctx.query.operation === "resources"
          const data = yield* ImportedSkills.browseForUser({
            data: global.data,
            id: ctx.query.id,
            commit: ctx.query.commit,
            operation: ctx.query.operation,
            target: ctx.query.path ?? (browsing ? "" : "SKILL.md"),
            offset: ctx.query.offset ?? 0,
            limit: Math.min(ctx.query.limit ?? (browsing ? 50 : 16_384), browsing ? 100 : 65_536),
            invocation: { sessionID: session.id, agent: session.agent },
          }).pipe(instances.provide(session), Effect.mapError(unavailable))
          return { data }
        }),
      )
      .handle("panacode.prepare", (ctx) => run((catalog, signal) => catalog.prepare(ctx.payload.id, signal), true))
      .handle("panacode.enable", (ctx) => run((catalog) => catalog.setEnabled(ctx.payload.id, true), true))
      .handle("panacode.disable", (ctx) => run((catalog) => catalog.setEnabled(ctx.payload.id, false), true))
      .handle("panacode.rollback", () => run((catalog) => catalog.rollback(), true))
  }),
)
