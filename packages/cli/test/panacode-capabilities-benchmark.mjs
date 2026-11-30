import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"

const [engineDirectory, modelPath, replayPath] = process.argv.slice(2)
if (!engineDirectory || !modelPath || !replayPath)
  throw new Error("Pass the engine directory, GGUF model, and replay file")

const resolve = createRequire(path.resolve(engineDirectory, "package.json")).resolve
const { Template } = await import(pathToFileURL(resolve("@huggingface/jinja")).href)
const { getLlama, LlamaCompletion } = await import(pathToFileURL(resolve("node-llama-cpp")).href)
const replay = JSON.parse(await readFile(replayPath, "utf8"))

await using llama = await getLlama({ gpu: false, logLevel: "error" })
await using model = await llama.loadModel({ modelPath: path.resolve(modelPath) })
const template = new Template(model.fileInfo.metadata.tokenizer.chat_template)
await using context = await model.createContext({ contextSize: 8192, sequences: 1, threads: 3 })
const sequence = context.getSequence()
using completion = new LlamaCompletion({ contextSequence: sequence })

const inputs = replay.map((request) => {
  const prompt = template.render({
    // OpenAI assistant tool calls can have null content. Qwen's template expects a string there.
    messages: request.body.messages.map((message) => ({ ...message, content: message.content ?? "" })),
    tools: request.body.tools ?? [],
    add_generation_prompt: true,
    enable_thinking: false,
  })
  return { scenario: request.scenario, step: request.step, tokens: model.tokenize(prompt, true) }
})

for (const { scenario, step, tokens } of inputs) {
  await sequence.clearHistory()
  for (const cachePrompt of [false, true]) {
    const meter = sequence.tokenMeter.getState()
    const start = performance.now()
    const { firstDifferentIndex } = sequence.compareContextTokens(tokens)
    await completion.generateCompletion(tokens, { maxTokens: 16, temperature: 0, seed: 1 })
    const usage = sequence.tokenMeter.diff(meter)
    console.log(
      JSON.stringify({
        scenario,
        step,
        cachePrompt,
        inputTokens: tokens.length,
        outputTokens: usage.usedOutputTokens,
        evaluatedInputTokens: usage.usedInputTokens,
        matchedPrefixTokens: firstDifferentIndex,
        elapsedMs: Math.round(performance.now() - start),
      }),
    )
  }
}
