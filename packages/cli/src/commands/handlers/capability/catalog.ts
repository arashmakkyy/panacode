import { invokePanacodeCapability, readPanacodeCapability } from "@opencode/client"
import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Runtime } from "../../../framework/runtime"
import { Commands } from "../../commands"
import { createClient, location, request } from "../auth/shared"

const spec = Commands.commands.capability.commands

function print(value: object) {
  process.stdout.write(JSON.stringify(value, null, 2) + EOL)
}

function page(input: Runtime.Input<typeof spec.list>) {
  return {
    location,
    kind: Option.getOrUndefined(input.kind),
    cursor: Option.getOrUndefined(input.cursor),
    limit: Option.getOrUndefined(input.limit),
  }
}

export const CatalogHandlers = {
  list: Runtime.handler(
    spec.list,
    Effect.fn("cli.capability.list")(function* (input) {
      const client = yield* createClient()
      const result = yield* request((signal) => client.experimental.panacode.list(page(input), { signal }))
      print(result.data)
    }),
  ),
  search: Runtime.handler(
    spec.search,
    Effect.fn("cli.capability.search")(function* (input) {
      const client = yield* createClient()
      const result = yield* request((signal) =>
        client.experimental.panacode.search({ ...page(input), query: input.query }, { signal }),
      )
      print(result.data)
    }),
  ),
  show: Runtime.handler(
    spec.show,
    Effect.fn("cli.capability.show")(function* (input) {
      const client = yield* createClient()
      print(yield* request((signal) => readPanacodeCapability(client, { location, id: input.id }, signal)))
    }),
  ),
  status: Runtime.handler(
    spec.status,
    Effect.fn("cli.capability.status")(function* () {
      const client = yield* createClient()
      const result = yield* request((signal) => client.experimental.panacode.status({ location }, { signal }))
      print(result.data)
    }),
  ),
  prepare: Runtime.handler(
    spec.prepare,
    Effect.fn("cli.capability.prepare")(function* (input) {
      const client = yield* createClient()
      const id = Option.getOrUndefined(input.id)
      const result = yield* request((signal) => client.experimental.panacode.prepare({ location, id }, { signal }))
      print(result.data)
    }),
  ),
  enable: Runtime.handler(
    spec.enable,
    Effect.fn("cli.capability.enable")(function* (input) {
      const client = yield* createClient()
      const result = yield* request((signal) =>
        client.experimental.panacode.enable({ location, id: input.id }, { signal }),
      )
      print(result.data)
    }),
  ),
  disable: Runtime.handler(
    spec.disable,
    Effect.fn("cli.capability.disable")(function* (input) {
      const client = yield* createClient()
      const result = yield* request((signal) =>
        client.experimental.panacode.disable({ location, id: input.id }, { signal }),
      )
      print(result.data)
    }),
  ),
  run: Runtime.handler(
    spec.run,
    Effect.fn("cli.capability.run")(function* (input) {
      const client = yield* createClient()
      yield* request((signal) =>
        invokePanacodeCapability(
          client,
          {
            id: input.id,
            sessionID: input.sessionID,
            command: Option.getOrUndefined(input.command),
            text: Option.getOrUndefined(input.text),
            resume: !input.admitOnly,
          },
          signal,
        ),
      )
      print({ id: input.id, sessionID: input.sessionID })
    }),
  ),
  usage: Runtime.handler(
    spec.usage,
    Effect.fn("cli.capability.usage")(function* (input) {
      const client = yield* createClient()
      print(
        yield* request((signal) =>
          client.experimental.panacode.automationBudget({ sessionID: input.sessionID }, { signal }),
        ),
      )
    }),
  ),
  rollback: Runtime.handler(
    spec.rollback,
    Effect.fn("cli.capability.rollback")(function* () {
      const client = yield* createClient()
      const result = yield* request((signal) => client.experimental.panacode.rollback({ location }, { signal }))
      print(result.data)
    }),
  ),
}
