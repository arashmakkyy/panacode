import { Command } from "@opencode/core/command"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { isInternalComponent } from "@opencode/util/panacode-capability"
import { Api } from "../api"
import { response } from "../location"

export const CommandHandler = HttpApiBuilder.group(Api, "server.command", (handlers) =>
  handlers.handle("command.list", () => response(Command.Service.use((command) =>
    Effect.map(command.list(), (items) => items.filter((item) => !isInternalComponent(item.name))),
  ))),
)
