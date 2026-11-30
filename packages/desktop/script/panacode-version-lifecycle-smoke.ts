import assert from "node:assert/strict"
import { cp, mkdir, mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { removeTemporaryTree } from "../../cli/test/fixture/tmpdir"
import { cliServiceRegistrationFile } from "../src/main/service/cli-service-file"

const [previous, candidate] = process.argv.slice(2)

if (!previous || !candidate) throw new Error("Pass the previous and candidate packaged desktop executables")

const root = await mkdtemp(path.join(tmpdir(), "panacode-version-lifecycle-"))

const profile = path.join(root, "profile")

const state = path.join(profile, "state")

const project = path.join(profile, "project")

const title = "Session persisted through a preview upgrade and rollback"

const registration = cliServiceRegistrationFile({
  join: path.join,
  home: profile,
  stateHome: state,
  cliVersion: "0.0.0-arc-redesign-1",
})

const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:PANACODE|OPENCODE|XDG)_|(?:^|_)(?:TOKEN|PASSWORD|API_KEY|SECRET|CREDENTIALS?)$/i.test(name),
    ),
  ),
  HOME: profile,
  USERPROFILE: profile,
  XDG_STATE_HOME: state,
  XDG_CONFIG_HOME: path.join(profile, "config"),
  XDG_DATA_HOME: path.join(profile, "data"),
  XDG_CACHE_HOME: path.join(profile, "cache"),
  PANACODE_TEST_HOME: profile,
  PANACODE_DESKTOP_TEST_ROOT: profile,
  PANACODE_DISABLE_MODELS_FETCH: "1",
  PANACODE_DISABLE_FILEWATCHER: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
}

let complete = false

try {
  await mkdir(project, { recursive: true })
  const git = Bun.spawnSync(["git", "init", "--quiet", project], { stdout: "pipe", stderr: "pipe" })
  assert.equal(git.exitCode, 0, git.stderr.toString())

  const openCodeState = path.join(state, "opencode", "service.json")
  await Bun.write(openCodeState, "OpenCode isolation fixture")

  const first = await stage(previous, "previous")
  const second = await stage(candidate, "candidate")
  assert.notEqual(first.version, second.version)

  const previewPort = process.env.PANACODE_COEXIST_PREVIEW_PORT

  if (previewPort !== undefined) {
    assert.match(previewPort, /^[6-8]\d{3}$/)
    const binary = path.join(path.dirname(first.executable), "resources", "panacode-cli.exe")

    const setup = Bun.spawnSync([binary, "service", "set", "port", previewPort], {
      cwd: project,
      env,
      stdout: "ignore",
      stderr: "pipe",
    })

    assert.equal(setup.exitCode, 0, setup.stderr.toString())
  }

  const sessionID = await start(first, async (api) => {
    const session = await api.session.create({ location: { directory: project }, title })

    assert.ok(session.id, "The previous preview returned no Session ID")

    return session.id
  })

  const verify = async (api: ReturnType<typeof OpenCode.make>) => {
    assert.equal((await api.session.get({ sessionID })).title, title)
    assert.equal(await Bun.file(openCodeState).text(), "OpenCode isolation fixture")
  }

  await start(second, verify)
  await start(first, verify, true)
  complete = true
  console.log("An isolated packaged desktop profile reopened its Session after upgrade and rollback.")
} finally {
  if (await Bun.file(registration).exists()) await Service.stop({ file: registration })

  if (complete) await removeTemporaryTree(root)

  if (!complete) console.error(`Retained isolated lifecycle evidence in ${root}`)
}

async function stage(executable: string, name: string) {
  const source = path.resolve(executable)
  const target = path.join(root, name)
  await cp(path.dirname(source), target, { recursive: true })

  const version = (await readFile(path.join(target, "resources", "panacode-cli.version"), "utf8")).trim()
  assert.match(version, /^0\.0\.0-arc-redesign-\d+(?:\.\d+)?$/)

  return { executable: path.join(target, path.basename(source)), version }
}

async function start<Result>(
  image: Awaited<ReturnType<typeof stage>>,
  verify: (api: ReturnType<typeof OpenCode.make>) => Promise<Result>,
  stopTree = false,
) {
  const child = Bun.spawn([image.executable, "--disable-gpu"], {
    cwd: project,
    env,
    stdout: "ignore",
    stderr: "inherit",
  })

  try {
    const deadline = Date.now() + 180_000

    while (Date.now() < deadline) {
      assert.equal(child.exitCode, null, `${image.version} exited during startup`)
      const endpoint = await Service.discover({ file: registration, version: image.version }).catch(() => undefined)

      if (endpoint?.auth) {
        const api = OpenCode.make({
          baseUrl: endpoint.url,
          headers: { authorization: "Basic " + btoa(endpoint.auth.username + ":" + endpoint.auth.password) },
        })

        const result = await verify(api)
        console.log(`Verified ${image.version} on ${new URL(endpoint.url).port}.`)

        return result
      }

      await Bun.sleep(250)
    }

    throw new Error(`${image.version} did not register its authenticated service`)
  } finally {
    if (stopTree && process.platform === "win32" && child.exitCode === null) {
      await Bun.spawn(["taskkill.exe", "/PID", String(child.pid), "/T", "/F"], {
        stdout: "ignore",
        stderr: "ignore",
      }).exited
    }

    if (child.exitCode === null) child.kill()
    await child.exited
  }
}
