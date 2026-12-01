import { OpenCode } from "@opencode/client"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { ServiceConfig } from "../../src/services/service-config"
import { isolatedEnv } from "./environment"

const chatModel = {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  limit: { context: 100_000, input: 10_000, output: 200 },
}

const price = { input: 1, output: 2 }
export const providerUsage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }

export function completion(
  finish: "stop" | "tool_calls" | "length",
  delta: unknown,
  usage: typeof providerUsage | null = providerUsage,
) {
  const chunks = [
    { choices: [{ index: 0, delta, finish_reason: null }], usage: null },
    { choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: null },
    { choices: [], usage },
  ]
  return new Response(chunks.map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  })
}

export interface ProviderRequest {
  readonly model: string
  readonly tools?: ReadonlyArray<{ readonly function: { readonly name: string; readonly description?: string } }>
  readonly messages: ReadonlyArray<{ role: string; content?: unknown }>
}

export async function eventually<T>(run: () => Promise<T>, accept: (value: T) => boolean) {
  const deadline = performance.now() + 12_000
  for (;;) {
    const value = await run()
    if (accept(value)) return value
    if (performance.now() >= deadline) throw new Error("Timed out. Last response: " + JSON.stringify(value))
    await Bun.sleep(30)
  }
}

export async function fixture(
  respond: (body: ProviderRequest) => Response | Promise<Response>,
  options?: {
    readonly flags?: string
    readonly config?: Record<string, unknown>
    readonly providerIdleTimeout?: number
  },
) {
  const root = await mkdtemp(path.join(tmpdir(), "panacode-budget-e2e-"))
  const project = path.join(root, "workspace")
  const config = path.join(root, "config")
  const models = path.join(root, "models.json")
  const password = "budget-e2e-fixture"
  await Promise.all([mkdir(project), mkdir(config)])
  const requests: ProviderRequest[] = []
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: options?.providerIdleTimeout,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/chat/completions" || request.method !== "POST")
        return new Response(null, { status: 404 })
      const body: ProviderRequest = await request.json()
      requests.push(body)
      return respond(body)
    },
  })
  await Bun.write(models, "{}")
  await Bun.write(path.join(config, ServiceConfig.filename()), JSON.stringify({ password }))
  await Bun.write(
    path.join(config, "panacode.json"),
    JSON.stringify({
      ...options?.config,
      update: "disable",
      model: "panaai/root-model",
      providers: {
        panaai: {
          name: "Loopback budget fixture",
          package: "aisdk:@ai-sdk/openai-compatible",
          settings: { apiKey: "local-fixture", baseURL: new URL("/v1", provider.url).href },
          models: {
            "root-model": { ...chatModel, name: "Root model", cost: price },
            "worker-model": { ...chatModel, name: "Worker model", cost: price },
            "unpriced-model": { ...chatModel, name: "Unpriced model" },
          },
        },
      },
    }),
  )

  const env = isolatedEnv(root, {
    USERPROFILE: root,
    PANAAI_API_KEY: undefined,
    PANACODE_CONFIG: undefined,
    PANACODE_CONFIG_CONTENT: undefined,
    PANACODE_CONFIG_PROJECT_DISABLE: "1",
    PANACODE_DISABLE_CLAUDE_CODE: "1",
    PANACODE_FLAGS: options?.flags ?? "panacode_automation_budget",
    PANACODE_MODELS_PATH: models,
    PANACODE_PASSWORD: password,
    OPENCODE_SERVER_PASSWORD: undefined,
  })
  const processes = new Set<ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>>()
  return {
    root,
    project,
    env,
    requests,
    async boot(managed = false) {
      const process = Bun.spawn(
        [
          processExec,
          "run",
          "src/index.ts",
          "serve",
          "--hostname",
          "127.0.0.1",
          "--port",
          "0",
          ...(managed ? ["--service"] : []),
        ],
        {
          cwd: path.join(import.meta.dir, "../.."),
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env,
        },
      )
      processes.add(process)
      const listening = Promise.withResolvers<string>()
      const stderr = new Response(process.stderr).text()
      const stdout = (async () => {
        let pending = ""
        const text = process.stdout.pipeThrough(new TextDecoderStream())
        for await (const chunk of text) {
          pending += chunk
          const match = pending.match(/server listening on (http:\/\/[^\s]+)/)
          if (match?.[1]) listening.resolve(match[1])
          if (pending.length > 16_384) pending = pending.slice(-256)
        }
        listening.reject(new Error("Panacode did not start. " + pending + "\n" + (await stderr)))
      })()
      const url = await listening.promise
      const endpoint = { url, auth: { type: "basic" as const, username: "opencode", password } }
      const headers = { authorization: "Basic " + btoa("opencode:" + password) }
      return {
        url,
        endpoint,
        headers,
        api: OpenCode.make({ baseUrl: url, headers }),
        async kill() {
          process.kill("SIGKILL")
          await process.exited
          await stdout
          processes.delete(process)
        },
      }
    },
    async [Symbol.asyncDispose]() {
      for (const process of processes) process.kill("SIGKILL")
      await Promise.all([...processes].map((process) => process.exited))
      await provider.stop(true)
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    },
  }
}
const processExec = process.execPath

export const model = (id = "worker-model") => ({ providerID: "panaai", id })

export function toolCalls(calls: ReadonlyArray<{ id: string; name: string; args: unknown }>) {
  return completion("tool_calls", {
    role: "assistant",
    tool_calls: calls.map((call, index) => ({
      index,
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    })),
  })
}
