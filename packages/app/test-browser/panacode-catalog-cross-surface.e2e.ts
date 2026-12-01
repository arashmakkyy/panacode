import assert from "node:assert/strict"
import path from "node:path"
import { chromium, expect, type Page } from "@playwright/test"
import { fixture, completion, eventually, model } from "../../cli/test/fixture/panacode-session"
import { inventory } from "../../panacode-catalog/src/inventory"
import { createStore, prepareCatalog } from "../../panacode-catalog/src/store"
import { referenceMirrors } from "../../panacode-catalog/test/reference-mirrors"
import { createAppFixture } from "../../tui/test/fixture/app"
import { sessionHref } from "../e2e/utils/app"

const query = "مرورگر"

const selectedID = "grok-54ce698ed5ee96893aa32fdd"

const siblingID = "grok-e01af074f3101608995bd3ca"

const reply = "The selected skill was recorded."

async function desktopCatalog(page: Page, skillPath: string) {
  await expect(page.locator('[data-component="composer-editor"]')).toBeEditable({ timeout: 30_000 })
  await page.keyboard.press("Control+K")
  const palette = page.getByRole("dialog")
  await palette.getByRole("combobox").fill("Panacode capabilities")
  await palette.getByRole("option", { name: /^Panacode capabilities/ }).click()
  const catalog = page.getByRole("dialog", { name: "Panacode capabilities" })
  await catalog.getByRole("searchbox", { name: "Search capabilities" }).fill(query)
  await catalog.getByRole("button", { name: "Search", exact: true }).click()
  const selected = catalog.getByRole("button", { name: /^browser-use/ }).filter({ hasText: skillPath })
  await expect(selected)
    .toBeVisible({ timeout: 30_000 })
    .catch(async (error) => {
      throw new Error(`Desktop catalog: ${await catalog.innerText({ timeout: 2_000 })}`, { cause: error })
    })
  await selected.click()
  const detail = catalog.getByRole("region", { name: "browser-use" })
  await expect(detail.getByText(selectedID, { exact: true })).toBeVisible()

  return detail
}

async function selectTui(tui: Awaited<ReturnType<typeof createAppFixture>>, label: string) {
  await tui.waitForFrame((frame) => frame.includes(label) && tui.inputFilterFocused(), { maxPasses: 150 })
  await tui.mockInput.typeText(label)
  tui.mockInput.pressEnter()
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

  const source = inventory.sources.find(
    (entry) => entry.repository === skill?.repository && entry.commit === skill.commit,
  )

  if (!skill || !source) throw new Error("Missing the pinned Browser Use source")

  await using app = await fixture(() => completion("stop", { role: "assistant", content: reply }), {
    flags: "panacode_capabilities,panacode_automation_budget",
  })

  const store = createStore(path.join(app.root, "data", "panacode", "capabilities"))
  await prepareCatalog(
    store,
    { sources: [source], skills: inventory.skills },
    { mirrorFor: referenceMirrors(sourceRoot) },
  )
  let server = await app.boot(true)

  const session = await server.api.session.create({
    location: { directory: app.project },
    title: "Shared Panacode catalog",
    model: model("root-model"),
    permissions: [{ action: "skill", resource: "*", effect: "allow" }],
  })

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

      const response = await fetch(target, {
        method: request.method,
        headers,
        body: request.body,
        signal: request.signal,
      })

      if (target.pathname.startsWith("/api/experimental/panacode/") && !response.ok) {
        console.error(target.pathname, response.status, (await response.clone().text()).slice(0, 400))
      }

      return response
    },
  })

  const browser = await chromium.launch(browserPath ? { executablePath: browserPath } : {})

  try {
    const context = await browser.newContext({
      baseURL: proxy.url.href,
      serviceWorkers: "block",
    })

    const page = await context.newPage()
    page.on("requestfailed", (request) => {
      const pathname = new URL(request.url()).pathname
      const error = request.failure()?.errorText

      if (pathname.startsWith("/api/experimental/panacode/") && error !== "net::ERR_ABORTED")
        console.error(pathname, error)
    })

    await page.goto(sessionHref(session.id, proxy.url.origin))
    const detail = await desktopCatalog(page, skill.path)
    await expect(detail.getByRole("button", { name: "Enable capability", exact: true })).toBeVisible()

    {
      await using tui = await createAppFixture({
        width: 100,
        height: 30,
        args: { sessionID: session.id },
        endpoint: server.endpoint,
      })

      await tui.ready
      await tui.waitForFrame((frame) => frame.includes(session.title ?? "") && tui.textareaFocused(), {
        maxPasses: 150,
      })
      await tui.mockInput.typeText("/capabilities")
      await tui.waitForFrame((frame) => frame.includes("Panacode capabilities"))
      tui.mockInput.pressEnter()
      await selectTui(tui, "Search catalog")
      await tui.waitForFrame((frame) => frame.includes("Search Panacode capabilities") && tui.textareaFocused())
      await tui.mockInput.pasteBracketedText(query)
      tui.mockInput.pressEnter()
      await selectTui(tui, "grok/skills/browser-use")
      await tui.waitForFrame((frame) => frame.includes("Enable capability"))

      const cli = Bun.spawn(
        [process.execPath, "run", "src/index.ts", "capability", "enable", selectedID, "--server", server.url],
        {
          cwd: path.resolve(import.meta.dir, "../../cli"),
          env: app.env,
          stdout: "pipe",
          stderr: "pipe",
        },
      )

      const [code, stdout, stderr] = await Promise.all([
        cli.exited,
        new Response(cli.stdout).text(),
        new Response(cli.stderr).text(),
      ])

      assert.equal(code, 0, stderr)
      assert.match(stdout, /"enabled": true/)

      await expect(
        detail.getByRole("button", {
          name: "Run in this Session",
          exact: true,
        }),
      ).toBeVisible()
      await selectTui(tui, "Run skill in this Session")

      const result = await eventually(
        () => server.api.message.list({ sessionID: session.id, limit: 40 }),
        (value) => value.data.some((message) => message.type === "skill" && message.skill === selectedID),
      )

      assert.equal(result.data.filter((message) => message.type === "skill" && message.skill === siblingID).length, 0)
    }

    await page.goto("about:blank")
    await server.kill()
    server = await app.boot(true)
    await page.goto(sessionHref(session.id, proxy.url.origin))
    const recovered = await desktopCatalog(page, skill.path)
    await expect(
      recovered.getByRole("button", {
        name: "Disable capability",
        exact: true,
      }),
    ).toBeVisible()
    await expect(recovered.getByText(skill.commit, { exact: true })).toBeVisible()

    const history = await server.api.message.list({
      sessionID: session.id,
      limit: 40,
    })

    assert.ok(history.data.some((message) => message.type === "skill" && message.skill === selectedID))
    await context.close()
  } finally {
    await browser.close()
  }
}

await main()

console.log(
  "Panacode CLI, TUI, and the desktop renderer shared a pinned catalog selection and recovered it after restart.",
)
