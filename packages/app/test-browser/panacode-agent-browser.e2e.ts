import assert from "node:assert/strict"
import { chromium } from "@playwright/test"
import { Schema } from "effect"
import { completion, eventually, fixture, model, toolCalls } from "../../cli/test/fixture/panacode-session"
import { Browser } from "../../plugin-browser/src/rpc"

async function verifyBrowserProfile() {
  const tabID = "tab_" + crypto.randomUUID()
  const names = ["browser_snapshot", "browser_click", "browser_snapshot"]

  await using app = await fixture(
    (request) => {
      if (!request.messages.some((item) => item.role === "user" && item.content === "verify local page"))
        return completion("stop", { role: "assistant", content: "No browser attached" })

      const results = request.messages.filter((item) => item.role === "tool")
      const name = names[results.length]

      if (name)
        return toolCalls([
          {
            id: "call_browser_" + results.length,
            name,
            args: name === "browser_click" ? { tabID, ref: "e1" } : { tabID },
          },
        ])

      return completion("stop", { role: "assistant", content: "Local verification finished" })
    },
    { flags: "panacode_agent_profiles,panacode_automation_budget" },
  )

  const { api } = await app.boot()

  const root = await api.session.create({
    location: { directory: app.project },
    title: "Browser job owner",
    model: model("root-model"),
    permissions: [{ action: "browser", resource: "*", effect: "allow" }],
  })

  await api.experimental.panacode.setAutomationBudget({ sessionID: root.id, limits: { calls: 8 } })

  const child = (title: string) =>
    api.session.create({
      title,
      parentID: root.id,
      model: model(),
      agent: "panacode-browser-verification",
    })

  const prompt = (sessionID: string, text: string) => api.session.prompt({ sessionID, text })

  const idle = (sessionID: string) =>
    eventually(
      () => api.session.get({ sessionID }),
      (session) => session.outcome !== undefined,
    )

  const disconnected = await child("Disconnected")
  await prompt(disconnected.id, "probe missing browser")
  assert.equal((await idle(disconnected.id)).outcome, "succeeded")
  const absent = app.requests.find((entry) => entry.messages.some((item) => item.content === "probe missing browser"))
  assert.match(String(absent?.messages[0]?.content), /Browser verification needs an attached browser/)
  assert.equal(absent?.tools?.some((tool) => tool.function.name.startsWith("browser_")) ?? false, false)

  const connected = await child("Connected")

  using site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        `<!doctype html><title>Local verification fixture</title>
        <p role="status">Waiting</p>
        <button onclick="document.querySelector('[role=status]').textContent='Verified by Chromium'">Verify state</button>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      ),
  })

  const chromiumBrowser = await chromium.launch(
    process.env.PANACODE_E2E_CHROMIUM ? { executablePath: process.env.PANACODE_E2E_CHROMIUM } : {},
  )

  const controller = new AbortController()

  try {
    const page = await chromiumBrowser.newPage()
    await page.goto(site.url.href)

    const tab = {
      id: tabID,
      url: page.url(),
      title: await page.title(),
      loading: false,
      canGoBack: false,
      canGoForward: false,
      generation: 1,
    }

    const attachment = { sessionID: connected.id, connectionID: crypto.randomUUID() }

    const options = {
      location: { directory: app.project },
      signal: controller.signal,
    }

    const decode = Schema.decodeUnknownSync(Browser.Control)
    const events = api.event.subscribe({ signal: controller.signal })[Symbol.asyncIterator]()
    const first = await events.next()
    assert.equal(first.value?.type, "server.connected")
    const rpc = api.rpc(Browser.Definition)
    const attached = Promise.withResolvers<void>()
    const observed: string[] = []
    const commands: string[] = []

    const driver = async () => {
      for (;;) {
        const event = await events.next()

        if (event.done) return

        if (event.value.type !== "rpc.experimental.browser.control") continue
        const control = decode(event.value.data)

        if (control.connectionID !== attachment.connectionID) continue

        if (control.type === "attached") {
          await rpc.state({ ...attachment, state: { tabs: [tab], focusedTabID: tabID } }, options)
          attached.resolve()
        }

        if (control.type !== "command") continue
        const request = { ...attachment, requestID: control.requestID }
        const command = await rpc.command(request, options)
        commands.push(command.action.type)

        if (command.action.type !== "snapshot" && command.action.type !== "click")
          throw new Error("Unexpected browser command")
        assert.equal(command.action.tabID, tabID)

        if (command.action.type === "click") await page.getByRole("button", { name: "Verify state" }).click()
        const content = await page.getByRole("status").innerText()
        observed.push(content)
        const value = command.action.type === "click" ? tab : { tab, content, truncated: false }
        await rpc.result({ ...request, outcome: { type: "success", result: { value, files: [] } } }, options)
      }
    }

    const running = driver().catch((error) => {
      if (!controller.signal.aborted) attached.reject(error)
    })

    const connection = rpc.attach({ ...attachment, version: 4 }, options).catch((error) => {
      if (!controller.signal.aborted) attached.reject(error)
    })

    try {
      await attached.promise
      await prompt(connected.id, "verify local page")
      assert.equal((await idle(connected.id)).outcome, "succeeded")
      assert.deepEqual(commands, ["snapshot", "click", "snapshot"])
      assert.deepEqual(observed, ["Waiting", "Verified by Chromium", "Verified by Chromium"])

      const requests = app.requests.filter((request) =>
        request.messages.some((item) => item.content === "verify local page"),
      )

      assert.match(String(requests[0]?.messages[0]?.content), /Exercise the changed behavior/)
      assert.ok(
        requests
          .at(-1)
          ?.messages.some(
            (item) => item.role === "tool" && JSON.stringify(item.content)?.includes("Verified by Chromium"),
          ),
      )
    } finally {
      controller.abort()
      await Promise.all([running, connection])
    }
  } finally {
    await chromiumBrowser.close()
  }
}

await verifyBrowserProfile()

console.log("Panacode browser profile verified a local Chromium interaction over native RPC.")
