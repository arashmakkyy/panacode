import { select } from "@clack/prompts"
import { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { Effect, Option, Schema } from "effect"
import { EOL } from "node:os"
import { Runtime } from "../../../framework/runtime"
import { handlePromptErrors, prompt, requireInteractive } from "../../../ui/prompt"
import { Commands } from "../../commands"
import { createClient, location, request } from "../auth/shared"

const decodeSite = Schema.decodeUnknownOption(PanacodeCapability.DatadogSite)
const id = "grok-plugin-datadog"

export default Runtime.handler(
  Commands.commands.capability.commands.datadog,
  Effect.fn("cli.capability.datadog")((input) =>
    Effect.gen(function* () {
      const requested = Option.getOrUndefined(input.site)
      if (input.status && requested) return yield* Effect.fail(new Error("Pass a site or --status"))
      const site = decodeSite(requested)
      if (requested !== undefined && Option.isNone(site))
        return yield* Effect.fail(new Error("Choose a Datadog site from us1, us3, us5, eu, ap1, ap2, uk1"))
      if (!input.status && Option.isNone(site))
        yield* requireInteractive("Pass a Datadog site in non-interactive terminals")
      const client = yield* createClient()
      const catalog = client.experimental.panacode
      if (input.status) {
        const setup = yield* request((signal) => catalog.datadogSetup({ location }, { signal }))
        process.stdout.write(JSON.stringify(setup.data) + EOL)
        return
      }
      const plugin = yield* request((signal) => catalog.describe({ location, id }, { signal }))
      if (!plugin.data.prepared) yield* request((signal) => catalog.prepare({ location, id }, { signal }))
      const setup = yield* request((signal) => catalog.datadogSetup({ location }, { signal }))
      const selected = Option.isSome(site)
        ? site.value
        : yield* prompt<PanacodeCapability.DatadogSite>(() =>
            select({
              message: "Which Datadog site hosts your organization?",
              options: setup.data.sites.map((item) => ({ ...item })),
              initialValue: setup.data.site ?? setup.data.defaultSite,
            }),
          )
      const result = yield* request((signal) => catalog.setDatadogSite({ location, site: selected }, { signal }))
      if (!plugin.data.enabled) yield* request((signal) => catalog.enable({ location, id }, { signal }))
      process.stdout.write(JSON.stringify(result.data) + EOL)
    }).pipe(handlePromptErrors),
  ),
)
