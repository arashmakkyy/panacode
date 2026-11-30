import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "./fixture/tmpdir"

const [panacode, opencode] = process.argv.slice(2).map((file) => path.resolve(file))
if (!panacode || !opencode) throw new Error("Pass the Panacode and OpenCode executable paths in that order")

await using directory = await tmpdir()
const home = directory.path
const project = path.join(home, "project")
await mkdir(project)
const git = Bun.spawnSync(["git", "init", "--quiet", project], { stdout: "pipe", stderr: "pipe" })
assert.equal(git.exitCode, 0, git.stderr.toString())

const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:PANACODE|OPENCODE|XDG)_|(?:^|_)(?:TOKEN|PASSWORD|API_KEY|SECRET|CREDENTIALS?)$/i.test(name),
    ),
  ),
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: path.join(home, "config"),
  XDG_DATA_HOME: path.join(home, "data"),
  XDG_CACHE_HOME: path.join(home, "cache"),
  XDG_STATE_HOME: path.join(home, "state"),
  PANACODE_DISABLE_MODELS_FETCH: "1",
  PANACODE_DISABLE_FILEWATCHER: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
}
const credentials = {
  panacode: crypto.randomUUID(),
  opencode: crypto.randomUUID(),
}

const servers: ReturnType<typeof start>[] = []
try {
  servers.push(start("Panacode", panacode, ["/api/info"], credentials.panacode))
  servers.push(start("OpenCode", opencode, ["/api/info", "/session"], credentials.opencode))
  const endpoints = await Promise.all(
    servers.map(async (server) => {
      const reader = server.child.stdout.getReader()
      const decoder = new TextDecoder()
      let output = ""
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) throw new Error(`${server.product} exited without a ready endpoint`)
          output += decoder.decode(chunk.value, { stream: true })
          const endpoint = /server listening on (http:\/\/127\.0\.0\.1:\d+)/i.exec(output)?.[1]
          if (endpoint) return { ...server, endpoint }
        }
      } finally {
        reader.releaseLock()
      }
    }),
  )
  assert.equal(new Set(endpoints.map((server) => server.endpoint)).size, 2)
  for (const server of endpoints) {
    const wrongPassword = server.password === credentials.panacode ? credentials.opencode : credentials.panacode
    const request = (route: string, password: string) =>
      fetch(new URL(route, server.endpoint), {
        headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
        signal: AbortSignal.timeout(5000),
      })
    const results = []
    for (const route of server.routes) {
      const allowed = await request(route, server.password)
      const valid = allowed.ok && allowed.headers.get("content-type")?.startsWith("application/json")
      await allowed.body?.cancel()
      if (!valid) continue
      const denied = await request(route, wrongPassword)
      results.push(denied.status)
      await denied.body?.cancel()
      break
    }
    assert.deepEqual(results, [401], `${server.product} must accept only its own credential on its private API`)
    console.log(`${server.product} authenticated on ${server.endpoint} in the shared test checkout`)
  }
} finally {
  for (const server of servers) if (server.child.exitCode === null) server.child.kill()
  await Promise.all(servers.map((server) => server.child.exited))
}

function start(product: string, executable: string, routes: string[], password: string) {
  return {
    product,
    routes,
    password,
    child: Bun.spawn([executable, "serve", "--port", "0", "--hostname", "127.0.0.1"], {
      cwd: project,
      env: {
        ...env,
        PANACODE_PASSWORD: credentials.panacode,
        OPENCODE_PASSWORD: credentials.opencode,
        OPENCODE_SERVER_PASSWORD: credentials.opencode,
      },
      stdout: "pipe",
      stderr: "inherit",
      signal: AbortSignal.timeout(120_000),
    }),
  }
}
