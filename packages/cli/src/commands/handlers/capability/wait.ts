import { OpenCode, watchPanacodeCapability, type OpenCodeClient } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"

export const waitForPanacodeCapability = (client: OpenCodeClient, directory: string, id: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      for await (const entry of watchPanacodeCapability(client, { id, location: { directory } }, signal)) {
        if (entry.prepared) return entry
      }
      signal.throwIfAborted()
      throw new Error("Connection closed while waiting for the capability")
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  }).pipe(Effect.timeout("5 seconds"))

export default Runtime.handler(
  Commands.commands.capability.commands.wait,
  Effect.fn("cli.capability.wait")(function* (input) {
    const { endpoint } = yield* ServerConnection.resolve()
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    const entry = yield* waitForPanacodeCapability(client, process.cwd(), input.id)
    process.stdout.write(JSON.stringify(entry) + EOL)
  }),
)
