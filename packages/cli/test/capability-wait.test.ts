import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { ServerFetch } from "@opencode/server/fetch"
import { Global } from "@opencode/util/global"
import { Cause, Deferred, Effect, Exit, Fiber } from "effect"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { waitForPanacodeCapability } from "../src/commands/handlers/capability/wait"

it.live("cancels the HTTP event subscription when an unprepared capability wait is interrupted", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped("panacode-wait-")).path
    const fetcher = yield* ServerFetch.make(
      {
        app: { version: "test" },
        config: {
          directory,
          project: false,
          content: JSON.stringify({ experimental: { panacode_capabilities: true } }),
        },
        database: { path: ":memory:" },
        models: { fetch: false },
        fs: { filewatcher: false },
      },
      { overrides: [Global.node.replace(tempGlobalLayer)] },
    )
    const initial = yield* Deferred.make<void>()
    const cancelled = yield* Deferred.make<void>()
    const client = OpenCode.make({
      baseUrl: "http://panacode.local",
      fetch: Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init)
          const pathname = new URL(request.url).pathname
          if (pathname === "/api/event") {
            request.signal.addEventListener("abort", () => Deferred.doneUnsafe(cancelled, Effect.void), { once: true })
          }
          const response = await fetcher(request)
          if (pathname === "/api/experimental/panacode/describe" && response.ok) {
            Deferred.doneUnsafe(initial, Effect.void)
          }
          return response
        },
        { preconnect: fetch.preconnect },
      ),
    })
    const id = "grok-plugin-axiom"
    const fiber = yield* waitForPanacodeCapability(client, directory, id).pipe(Effect.forkChild)
    yield* Deferred.await(initial)
    yield* Fiber.interrupt(fiber)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    yield* Deferred.await(cancelled)
  }),
)
