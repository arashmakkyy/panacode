import assert from "node:assert/strict"
import path from "node:path"
import { chromium, expect, type Page } from "@playwright/test"
import { fixture, completion, eventually, model, toolCalls } from "../../cli/test/fixture/panacode-session"
import { inventory } from "../../panacode-catalog/src/inventory"
import { createStore, prepareCatalog } from "../../panacode-catalog/src/store"
import { referenceMirrors } from "../../panacode-catalog/test/reference-mirrors"
import { createAppFixture } from "../../tui/test/fixture/app"
import { sessionHref } from "../e2e/utils/app"

const selectedID = "grok-e4d98ade58ada664f00edcd4"
const selectedName = "react-best-practices"
const task = "Use React to add a totals panel to the cafe app."
const reply = "The totals panel is complete."
const userSkill = "project-currency"

async function checkDesktop(page: Page) {
  await expect(page.locator('[data-component="composer-editor"]')).toBeEditable({ timeout: 30_000 })
  await page.keyboard.press("Control+K")
  const palette = page.getByRole("dialog")
  const search = palette.getByRole("combobox")
  await expect(search).toBeFocused()
  await search.fill("Panacode capabilities")
  await expect(palette.getByRole("option", { name: /Panacode capabilities/ })).toHaveCount(0)
  await search.press("Escape")
  await expect(palette).toHaveCount(0)

  await page.keyboard.press("Control+,")
  const settings = page.getByTestId("settings-screen")
  await settings.getByRole("tab", { name: "Extensions", exact: true }).click()
  await settings.getByRole("tab", { name: "Skills", exact: true }).click()
  await expect(settings.getByText(userSkill, { exact: true })).toBeVisible()
  await expect(settings.getByText(selectedName, { exact: true })).toHaveCount(0)
  await settings.getByRole("button", { name: "Back to app", exact: true }).click()
}

async function main() {
  const sourceRoot = process.env.PANACODE_GROK_SOURCE_ROOT
  const frontend = process.env.PANACODE_CATALOG_FRONTEND_URL
  const browserPath = process.env.PANACODE_E2E_CHROMIUM
  if (!sourceRoot || !frontend) throw new Error("Set the pinned source root and the local built frontend URL")

  const assets = new URL(frontend)
  if (assets.protocol !== "http:" || assets.hostname !== "127.0.0.1")
    throw new Error("Serve the built frontend on loopback")

  const skill = inventory.skills.find((entry) => entry.id === selectedID)
  const source = inventory.sources.find((entry) => entry.repository === skill?.repository && entry.commit === skill.commit)
  if (!skill || !source) throw new Error("Missing the pinned React skill source")

  let firstRequest: string | undefined
  let used = false
  await using app = await fixture((body) => {
    const text = JSON.stringify(body.messages)
    if (!text.includes(task) || !body.tools?.some((tool) => tool.function.name === "skill"))
      return completion("stop", { role: "assistant", content: "Cafe project" })
    if (text.includes("fixture_load_react")) {
      used = text.includes(skill.sha256)
      return completion("stop", { role: "assistant", content: reply })
    }
    firstRequest = text
    return toolCalls([{ id: "fixture_load_react", name: "skill", args: { id: skill.name } }])
  }, { flags: "panacode_capabilities" })

  const store = createStore(path.join(app.root, "data", "panacode", "capabilities"))
  await prepareCatalog(store, { sources: [source], skills: inventory.skills }, { mirrorFor: referenceMirrors(sourceRoot) })
  await Bun.write(path.join(app.root, "config", "skills", userSkill, "SKILL.md"),
    `---\nname: ${userSkill}\ndescription: Check currency conventions in this workspace\n---\nDisplay local currency consistently.\n`,
  )

  let server = await app.boot(true)
  const session = await server.api.session.create({
    location: { directory: app.project },
    title: "Shared Panacode session",
    model: model("root-model"),
    permissions: [{ action: "skill", resource: "*", effect: "allow" }],
  })

  const requests: string[] = []
  using proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    async fetch(request) {
      const incoming = new URL(request.url)
      const api = incoming.pathname.startsWith("/api/")
      const target = new URL(incoming.pathname + incoming.search, api ? server.url : assets)
      const headers = new Headers(request.headers)
      headers.delete("host")
      headers.set("accept-encoding", "identity")
      if (api) headers.set("authorization", server.headers.authorization)
      if (/^\/api\/experimental\/panacode\/(?:list|search|describe)$/u.test(incoming.pathname))
        requests.push(incoming.pathname)
      return fetch(target, { method: request.method, headers, body: request.body, signal: request.signal })
    },
  })

  const cli = Bun.spawn(
    [process.execPath, "run", "src/index.ts", "capability", "enable", selectedID, "--server", server.url],
    { cwd: path.resolve(import.meta.dir, "../../cli"), env: app.env, stdout: "pipe", stderr: "pipe" },
  )
  const [code, stdout, stderr] = await Promise.all([
    cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text(),
  ])
  assert.equal(code, 0, stderr)
  assert.match(stdout, /"enabled": true/)

  const browser = await chromium.launch(browserPath ? { executablePath: browserPath } : {})
  try {
    const context = await browser.newContext({ baseURL: proxy.url.href, serviceWorkers: "block" })
    const page = await context.newPage()
    const href = sessionHref(session.id, proxy.url.origin)
    await page.goto(href)
    await checkDesktop(page)

    {
      await using tui = await createAppFixture({
        width: 100, height: 30, args: { sessionID: session.id }, endpoint: server.endpoint,
      })
      await tui.ready
      await tui.waitForFrame((frame) => frame.includes(session.title ?? "") && tui.textareaFocused())
      await tui.mockInput.pasteBracketedText(task)
      tui.mockInput.pressEnter()
      await tui.waitForFrame((frame) => frame.includes(reply), { maxPasses: 400 })
      assert(!tui.captureCharFrame().includes(selectedName))
      assert(firstRequest?.includes(selectedID) && firstRequest.includes(userSkill))
      assert(used, "The model did not receive the verified React skill body")
    }
    await expect(page.getByText(reply, { exact: true })).toBeVisible()
    await expect(page.getByText(selectedName, { exact: true })).toHaveCount(0)

    await page.goto("about:blank")
    await server.kill()
    server = await app.boot(true)
    await page.goto(href)
    await checkDesktop(page)
    await expect(page.getByText(reply, { exact: true })).toBeVisible()
    await expect(page.getByText(selectedName, { exact: true })).toHaveCount(0)
    const history = await eventually(
      () => server.api.message.list({ sessionID: session.id, limit: 40 }),
      (value) => value.data.some((item) => item.type === "assistant" && item.content.some((part) =>
        part.type === "tool" && part.name === "skill" && part.state.status === "completed" &&
        part.state.metadata?.skillID === selectedID,
      )),
    )
    assert(history.data.some((item) => item.type === "user" && item.text === task))
    assert.deepEqual(requests, [])
    await context.close()
  } finally {
    await browser.close()
  }
}

await main()
console.log("The shared server loaded the pinned skill from a TUI prompt, kept it out of the desktop and TUI inventories, and recovered the session after restart.")
