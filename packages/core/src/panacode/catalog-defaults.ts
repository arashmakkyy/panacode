export * as PanacodeCatalogDefaults from "./catalog-defaults.js"

import { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { App } from "../app.js"
import { Bus } from "../bus.js"
import { Flag } from "../flag.js"

export const Plugin = {
  id: "panacode.catalog.defaults",
  effect: Effect.fn("PanacodeCatalogDefaults.Plugin")(function* () {
    const app = yield* App.Service
    if (app.channel === "local" || app.channel === "unknown") return
    const flags = yield* Flag.Service
    if (!(yield* flags.enabled("panacode_capabilities"))) return
    const global = yield* Global.Service
    const bus = yield* Bus.Service
    const run = Effect.runPromiseWith(yield* Effect.context())

    // A cold catalog can answer with its current inventory while the pinned sources are being prepared.
    yield* Effect.tryPromise(async (signal) => {
      const { PanacodeCapabilities } = await import("./capabilities.js")
      return (await PanacodeCapabilities.open(global.data, [])).initializeDefaults({
        signal,
        onProgress: () => run(bus.publish(PanacodeCapability.Event.Updated, {}, { global: true }), { signal }),
        onFailure: (failures) => run(Effect.logWarning("Panacode catalog sources pending", { failures }), { signal }),
      })
    }).pipe(
      Effect.catch((error) => Effect.logWarning("Panacode catalog setup failed", { error })),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
}
