import { expect } from "bun:test"
import { McpClient } from "@opencode/core/mcp/client"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { Mcp } from "@opencode/schema/mcp"
import { Effect, Schedule } from "effect"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { hostEnvironmentLayer } from "./fixture/environment"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(hostEnvironmentLayer)

function fixtureBrowser() {
  const value = process.env.PANACODE_GROK_TEST_CDP_URL
  if (!value || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(value))
    throw new Error("Start an isolated headless Chrome and set PANACODE_GROK_TEST_CDP_URL to its loopback endpoint")
  return value
}

const pageFixture = Effect.acquireRelease(
  Effect.sync(() =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response("<title>Panacode fixture</title><h1>Local test</h1>", {
          headers: { "content-type": "text/html" },
        }),
    }),
  ),
  (server) => Effect.promise(() => server.stop(true)),
)

const open = (server: string, directory: string, command: string[], variables: Record<string, string> = {}) =>
  McpClient.connect({
    server,
    directory,
    config: ConfigMCP.Local.make({
      type: "local",
      command,
      environment: {
        HOME: directory,
        USERPROFILE: directory,
        APPDATA: path.join(directory, "appdata"),
        LOCALAPPDATA: path.join(directory, "local"),
        XDG_CONFIG_HOME: path.join(directory, "config"),
        XDG_CACHE_HOME: path.join(directory, "cache"),
        npm_config_cache: process.env.PANACODE_GROK_TEST_NPM_CACHE ?? path.join(directory, "npm"),
        npm_config_yes: "true",
        ...variables,
      },
      timeout: Mcp.TimeoutConfig.make({ startup: 120_000, execution: 45_000 }),
    }),
  })

it.live(
  "Chrome DevTools takes a real snapshot without a browser account",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("panacode-chrome-mcp-")
      const fixture = yield* pageFixture
      const mcp = yield* open("chrome-devtools", tmp.path, [
        "npx",
        "chrome-devtools-mcp@1.14.0",
        "--no-usage-statistics",
        "--browserUrl",
        fixtureBrowser(),
      ])
      expect((yield* mcp.tools()).some((tool) => tool.name === "take_snapshot")).toBe(true)
      const page = yield* mcp.callTool({
        name: "new_page",
        args: { url: fixture.url.href },
      })
      if (page.isError) return yield* Effect.die(JSON.stringify(page.content))
      const target = page.content
        .flatMap((item) =>
          item.type === "text" ? item.text.split("\n").filter((line) => line.includes(fixture.url.href)) : [],
        )
        .map((line) => /^\s*(\d+):/.exec(line)?.[1])
        .find((id) => id !== undefined)
      if (!target) return yield* Effect.die(JSON.stringify(page.content))
      const snapshot = yield* mcp.callTool({ name: "take_snapshot", args: { pageId: Number(target) } })
      if (snapshot.isError) return yield* Effect.die(JSON.stringify(snapshot.content))
      expect(JSON.stringify(snapshot.content)).toContain("Local test")
    }),
  180_000,
)

it.live(
  "Browser Use runs browser_exec against an isolated local Chrome profile",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("panacode-browser-use-mcp-")
      const fixture = yield* pageFixture
      const command = ["uvx", "--python", "3.12", "browser-use@latest"]
      const variables = {
        ANONYMIZED_TELEMETRY: "false",
        BU_CDP_URL: fixtureBrowser(),
        BU_CDP_WS: "",
        BU_NAME: "panacode-qa",
        BH_TMP_DIR: path.join(tmp.path, "ipc"),
        BH_RUNTIME_DIR: path.join(tmp.path, "ipc"),
        BROWSER_USE_NO_UPDATE_CHECK: "1",
      }
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          const process = Bun.spawn([...command, "--reload"], {
            env: { ...Bun.env, ...variables, HOME: tmp.path, USERPROFILE: tmp.path },
            stdout: "ignore",
            stderr: "ignore",
          })
          await process.exited
        }),
      )
      const mcp = yield* open("browser-use", tmp.path, [...command, "--cli-mcp"], variables)
      expect((yield* mcp.tools()).some((tool) => tool.name === "browser_exec")).toBe(true)
      const result = yield* mcp.callTool({
        name: "browser_exec",
        args: {
          code: `new_tab(${JSON.stringify(fixture.url.href)})\nprint(page_info())`,
        },
      })
      if (result.isError) return yield* Effect.die(JSON.stringify(result.content))
      expect(JSON.stringify(result.content)).toContain("Panacode fixture")
    }),
  180_000,
)

it.live(
  "MongoDB MCP lists tools through stdio without an Atlas account",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("panacode-mongodb-mcp-")
      const database = process.env.PANACODE_GROK_MONGOD
      const port = database
        ? yield* Effect.sync(() => {
            const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
            const port = server.port
            server.stop(true)
            return port
          })
        : undefined
      if (database && port) {
        const dbpath = path.join(tmp.path, "database")
        yield* Effect.promise(() => mkdir(dbpath))
        const mongo = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.spawn([database, "--dbpath", dbpath, "--port", String(port), "--bind_ip", "127.0.0.1"], {
              stdout: "ignore",
              stderr: "ignore",
            }),
          ),
          (process) =>
            Effect.promise(async () => {
              process.kill()
              await process.exited
            }),
        )
        yield* Effect.tryPromise(async () => {
          if (mongo.exitCode !== null) throw new Error("Test mongod exited")
          const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } })
          socket.end()
        }).pipe(Effect.retry({ times: 100, schedule: Schedule.spaced("100 millis") }))
      }
      const mcp = yield* open("mongodb", tmp.path, ["npx", "-y", "mongodb-mcp-server@<3", "--readOnly"], {
        MDB_MCP_TELEMETRY: "disabled",
        ...(port ? { MDB_MCP_CONNECTION_STRING: `mongodb://127.0.0.1:${port}/?directConnection=true` } : {}),
      })
      expect((yield* mcp.tools()).some((tool) => tool.name === "list-databases")).toBe(true)
      if (port) {
        const result = yield* mcp.callTool({ name: "list-databases", args: { connectionId: "preconfigured" } })
        if (result.isError) return yield* Effect.die(JSON.stringify(result.content))
        expect(JSON.stringify(result.content)).toContain("admin")
      }
    }),
  180_000,
)
