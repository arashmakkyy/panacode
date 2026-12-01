import { expect, test } from "bun:test"
import { PanacodeMarketplace } from "@opencode/core/panacode/marketplace"
import { inventory } from "@panacode/catalog/inventory"
import { Schema } from "effect"
import { fileURLToPath } from "node:url"
import { referenceMirrors } from "../../panacode-catalog/test/reference-mirrors"

test("probes the exact pinned hosted MCP endpoints without credentials", async () => {
  const root = process.env.PANACODE_GROK_SOURCE_ROOT
  const report = process.env.PANACODE_GROK_ACCOUNT_REPORT
  if (!root || !report) throw new Error("Set PANACODE_GROK_SOURCE_ROOT and PANACODE_GROK_ACCOUNT_REPORT")
  const mirror = referenceMirrors(root)
  const store = {
    async readPinnedText(source: { repository: string; commit: string }, file: string) {
      const checkout = fileURLToPath(mirror(source))
      const git = Bun.spawn(["git", "-C", checkout, "show", `${source.commit}:${file}`], { stderr: "ignore" })
      const [status, output] = await Promise.all([git.exited, new Response(git.stdout).text()])
      if (status === 0) return output
    },
  }
  const servers = (
    await Promise.all(
      inventory.plugins.map(async (plugin) =>
        (await PanacodeMarketplace.mcpServers(store, plugin)).map((server) => ({
          ...server,
          plugin: plugin.name,
          commit: plugin.commit,
        })),
      ),
    )
  ).flat()
  const hosted = servers.filter((server) => server.transport !== "stdio")
  expect(hosted).toHaveLength(28)
  const results = await Promise.all(
    hosted.map(async (server) => {
      const entry = { plugin: server.plugin, name: server.name, commit: server.commit, source: server.source }
      const url = server.definition.url
      if (
        !url ||
        !URL.canParse(url) ||
        url.includes("${") ||
        url.includes("{{") ||
        server.definition.setup !== undefined
      )
        return { ...entry, setupRequired: true, headers: Object.keys(server.definition.headers ?? {}) }
      const publicHeaders = new Headers(server.definition.headers)
      const exaSource = publicHeaders.get("x-exa-source")
      return {
        ...entry,
        ...(await probe(url, {
          ...(exaSource && !exaSource.includes("${") && !exaSource.includes("{{") ? { source: exaSource } : {}),
          ...(server.plugin === "clerk" ? { call: { name: "whoami" } } : {}),
        })),
      }
    }),
  )
  const publicAlternatives = await Promise.all([
    probe("https://mcp.exa.ai/mcp", {
      call: { name: "web_search_exa", args: { query: "OpenCode official documentation", numResults: 1 } },
    }),
    probe("https://mcp.firecrawl.dev/v2/mcp", {
      call: { name: "firecrawl_scrape", args: { url: "https://example.com", formats: ["markdown"] } },
    }),
  ])
  await Bun.write(report, JSON.stringify({ results, publicAlternatives }, null, 2) + "\n")
  expect(results.map((entry) => entry.plugin).sort()).toEqual(hosted.map((entry) => entry.plugin).sort())
}, 120_000)

async function probe(
  url: string,
  options: { source?: string; call?: { name: string; args?: Record<string, unknown> } } = {},
) {
  const endpoint = new URL(url)
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) throw new Error("Unexpected MCP URL")
  const headers = new Headers({ accept: "application/json, text/event-stream", "content-type": "application/json" })
  if (options.source) headers.set("x-exa-source", options.source)
  const result = { endpoint: endpoint.origin + endpoint.pathname }
  const signal = AbortSignal.timeout(20_000)
  const send = (body: Record<string, unknown>) =>
    fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
      redirect: "manual",
      signal,
    })
  try {
    const initialized = await send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "panacode-accountless-e2e", version: "1.0.0" },
      },
    })
    const authentication = initialized.headers.get("www-authenticate")?.split(/\s/)[0]
    const session = initialized.headers.get("mcp-session-id")
    const init = await readReply(initialized, 1)
    const handshake = { status: initialized.status, authentication, errorCode: init?.error?.code }
    if (!initialized.ok || !init?.result?.protocolVersion) return { ...result, initialize: handshake }
    if (session) headers.set("mcp-session-id", session)
    headers.set("mcp-protocol-version", init.result.protocolVersion)
    const notification = await send({ method: "notifications/initialized" })
    await notification.body?.cancel()
    const response = await send({ id: 2, method: "tools/list", params: {} })
    const listed = await readReply(response, 2)
    const catalog = {
      ...result,
      initialize: handshake,
      tools: { status: response.status, count: listed?.result?.tools?.length, errorCode: listed?.error?.code },
    }
    const call = options.call
    if (!call || !listed?.result?.tools?.some((tool) => tool.name === call.name)) return catalog
    const invoked = await send({ id: 3, method: "tools/call", params: { name: call.name, arguments: call.args ?? {} } })
    const reply = await readReply(invoked, 3)
    return {
      ...catalog,
      toolCall: {
        name: call.name,
        status: invoked.status,
        authentication: invoked.headers.get("www-authenticate")?.split(/\s/)[0],
        isError: reply?.result?.isError,
        errorCode: reply?.error?.code,
      },
    }
  } catch (error) {
    return { ...result, transportError: error instanceof Error ? error.name : "UnknownError" }
  }
}

const decodeReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Number),
      result: Schema.optionalKey(
        Schema.Struct({
          protocolVersion: Schema.optionalKey(Schema.String),
          tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
          isError: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      error: Schema.optionalKey(Schema.Struct({ code: Schema.Number })),
    }),
  ),
)

async function readReply(response: Response, id: number) {
  // A streamable server may hold the SSE stream open after the matching response.
  const type = response.headers.get("content-type")
  if (type?.includes("application/json")) {
    const decoded = decodeReply(await response.text())
    if (decoded._tag === "Some") return decoded.value
    return
  }
  if (!type?.includes("text/event-stream") || !response.body) {
    await response.body?.cancel()
    return
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  try {
    let pending = ""
    while (pending.length < 1_048_576) {
      const chunk = await reader.read()
      if (chunk.done) return
      pending += chunk.value
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ""
      for (const line of lines) {
        if (!line.startsWith("data:")) continue
        const message = decodeReply(line.slice(5))
        if (message._tag === "Some" && message.value.id === id) return message.value
      }
    }
  } finally {
    await reader.cancel()
  }
}
