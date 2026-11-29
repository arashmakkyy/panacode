import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Service } from "@opencode/client/service"
import { ProductIdentity } from "@opencode/util/product-identity"
import { cliServiceRegistrationFile } from "../src/main/service/cli-service-file"
import { desktopServiceArguments } from "../src/main/service/panacode-service"

const resources = path.join(import.meta.dirname, "../resources")

const windows = process.platform === "win32"

const binary = path.join(resources, ProductIdentity.sidecar + (windows ? ".exe" : ""))

const version = (await readFile(path.join(resources, "panacode-cli.version"), "utf8")).trim()

assert.match(version, /^0\.0\.0-arc-redesign-\d+(?:\.\d+)?$/)

const root = await mkdtemp(path.join(tmpdir(), "panacode-coexist-"))

const stateHome = path.join(root, "state")

const registration = cliServiceRegistrationFile({ join: path.join, home: root, stateHome, cliVersion: version })

const reserved = windows ? [28844, 28894] : [49324, 49374]

const listeners = []

let child: ReturnType<typeof Bun.spawn> | undefined

try {
  for (const port of reserved) {
    listeners.push(Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response(String(port)) }))
  }

  const fixtures = [
    "state/opencode/service.json",
    "config/opencode/opencode.json",
    "data/opencode/opencode.db",
    "data/opencode/log/opencode.log",
  ]

  for (const file of fixtures) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await writeFile(path.join(root, file), "OpenCode coexistence fixture")
  }

  child = Bun.spawn([binary, ...desktopServiceArguments(false, windows)], {
    cwd: root,
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      XDG_CONFIG_HOME: path.join(root, "config"),
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_STATE_HOME: stateHome,
      XDG_CACHE_HOME: path.join(root, "cache"),
      PANACODE_TEST_HOME: root,
      PANACODE_DISABLE_MODELS_FETCH: "1",
      PANACODE_DISABLE_FILEWATCHER: "1",
      OPENCODE_DB: path.join(root, fixtures[2]),
      OPENCODE_CONFIG: path.join(root, fixtures[1]),
    },
    stdout: "ignore",
    stderr: "inherit",
  })
  const deadline = Date.now() + 180_000
  let endpoint

  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, "Preview exited before reaching readiness")
    endpoint = await Service.discover({ file: registration, version }).catch(() => undefined)

    if (endpoint) break
    await Bun.sleep(250)
  }

  assert.ok(endpoint, "Preview did not register and authenticate before the startup deadline")
  const port = Number(new URL(endpoint.url).port)
  assert.ok(port >= 6000 && port < 9000, `Unexpected preview port ${port}`)

  for (const listener of listeners) assert.equal(await (await fetch(listener.url)).text(), String(listener.port))

  for (const file of fixtures)
    assert.equal(await readFile(path.join(root, file), "utf8"), "OpenCode coexistence fixture")
  const files = await readdir(path.join(stateHome, "panacode"))
  assert.ok(files.includes("service-arc-redesign.json"))
  assert.ok(!files.includes("service.json"))
  console.log(`Panacode ${version} ready on ${port} while ports ${reserved.join(" and ")} remained occupied.`)
} finally {
  if (child) {
    child.kill()
    await child.exited
  }

  for (const listener of listeners) await listener.stop(true)
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}
