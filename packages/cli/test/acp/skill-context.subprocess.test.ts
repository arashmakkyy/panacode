import type { PromptResponse } from "@agentclientprotocol/sdk"
import { expect, test } from "bun:test"
import path from "node:path"
import { createAcpFixture, expectOk, initialize, newSession, toolCallStream } from "./subprocess"

const id = "capability-baseline"
const description = "Baseline fixture for specialized guidance"
const instructions = "Use the capability baseline reference to perform the fixture task."
const reference = "reference.md"
const specializedPrompt = "Apply the baseline fixture."
const executable = process.env.PANACODE_CAPABILITIES_TEST_EXECUTABLE

test("advertises skill metadata on ordinary prompts and loads its body on demand", async () => {
  const requests: Array<{ payload: string; step: boolean; time: number }> = []
  await using fixture = await createAcpFixture({
    capabilityFlag: false,
    executable,
    respond(request) {
      const payload = JSON.stringify(request)
      const step = payload.includes('"name":"skill"')
      requests.push({ payload, step, time: performance.now() })
      if (step && payload.includes(specializedPrompt) && !payload.includes("call_baseline")) {
        return toolCallStream("call_baseline", "skill", { id })
      }
      return "completed"
    },
  })
  const directory = path.join(fixture.root, "config", "skills", id)
  await Bun.write(
    path.join(directory, "SKILL.md"),
    `---\nname: ${id}\ndescription: ${description}\n---\n${instructions}\n`,
  )
  await Bun.write(path.join(directory, reference), "Reference fixture\n")

  const acp = fixture.spawn()
  await initialize(acp)
  const ordinary = await newSession(acp, fixture.home)
  const specialized = await newSession(acp, fixture.home)
  const start = performance.now()
  for (const [sessionId, text] of [
    [ordinary.sessionId, "Say hello."],
    [specialized.sessionId, specializedPrompt],
  ]) {
    const result = expectOk(
      await acp.request<PromptResponse>("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    )
    expect(result.stopReason).toBe("end_turn")
  }
  const steps = requests.filter((request) => request.step)
  expect(steps).toHaveLength(3)
  expect(steps[0]?.payload).toContain(description)
  expect(steps[0]?.payload).not.toContain(instructions)
  expect(steps[1]?.payload).toContain(description)
  expect(steps[1]?.payload).not.toContain(instructions)
  expect(steps[2]?.payload).toContain(instructions)
  expect(steps[2]?.payload).toContain(reference)

  if (process.env.PANACODE_CAPABILITIES_BASELINE_CAPTURE === "1") {
    console.info(
      JSON.stringify({
        scenario: "acp.skill.model",
        model: "panaai/test-model",
        source: "local scripted provider fixture",
        elapsedMs: Math.round(performance.now() - start),
        calls: requests.map((request) => ({
          scenario: request.payload.includes(specializedPrompt) ? "skill-tool" : "ordinary",
          step: request.step,
          utf8Bytes: Buffer.byteLength(request.payload),
          arrivalMs: Math.round(request.time - start),
        })),
      }),
    )
  }
  const replay = process.env.PANACODE_CAPABILITIES_BASELINE_REPLAY_FILE
  if (replay) {
    await Bun.write(
      replay,
      JSON.stringify(
        requests.map((request) => ({
          scenario: request.payload.includes(specializedPrompt) ? "skill-tool" : "ordinary",
          step: request.step,
          body: JSON.parse(request.payload),
        })),
      ),
    )
  }
}, 120_000)

test("keeps user skill guidance stable with the internal catalog enabled and searches the two sources separately", async () => {
  const requests: Array<{ scenario: string; step: boolean; body: unknown }> = []
  const ordinary = "Say hello."
  const discover = "Search for the baseline fixture."
  await using fixture = await createAcpFixture({
    capabilityFlag: true,
    executable,
    respond(body) {
      const serialized = JSON.stringify(body)
      const step = serialized.includes('"name":"skill"')
      const searching = serialized.includes(discover)
      const specialized = serialized.includes(specializedPrompt)
      requests.push({ scenario: searching ? "discovery" : specialized ? "skill-tool" : "ordinary-compact", step, body })
      if (step && searching && !serialized.includes("call_find")) {
        return toolCallStream("call_find", "panacode_find_skills", { query: "specialized guidance" })
      }
      if (step && specialized && !serialized.includes("call_baseline")) {
        return toolCallStream("call_baseline", "skill", { id })
      }
      return "completed"
    },
  })
  await Bun.write(
    path.join(fixture.root, "config", "skills", id, "SKILL.md"),
    `---\nname: ${id}\ndescription: ${description}\n---\n${instructions}\n`,
  )
  await Bun.write(path.join(fixture.root, "config", "skills", id, reference), "Reference fixture\n")
  const acp = fixture.spawn()
  await initialize(acp)
  for (const text of [ordinary, ordinary, discover, specializedPrompt]) {
    const session = await newSession(acp, fixture.home)
    const result = expectOk(
      await acp.request<PromptResponse>("session/prompt", {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text }],
      }),
    )
    expect(result.stopReason).toBe("end_turn")
  }
  const steps = requests.filter((request) => request.step)
  expect(steps.filter((request) => request.scenario === "ordinary-compact")).toHaveLength(2)
  expect(steps.filter((request) => request.scenario === "discovery")).toHaveLength(2)
  // Native title generation is asynchronous and can arrive after the prompt result.
  const background = requests.filter((request) => !request.step)
  expect(background.filter((request) => request.scenario === "discovery").length).toBeLessThanOrEqual(1)
  for (const request of background) {
    expect(JSON.stringify(request.body)).toContain("You name conversations so the user can find them later")
  }
  const skillSteps = steps.filter((request) => request.scenario === "skill-tool")
  expect(skillSteps).toHaveLength(2)
  expect(JSON.stringify(skillSteps[0]?.body)).not.toContain(instructions)
  expect(JSON.stringify(skillSteps[1]?.body)).toContain(instructions)
  expect(JSON.stringify(skillSteps[1]?.body)).toContain(reference)
  const compact = steps.slice(0, 2).map((item) => JSON.stringify(item.body))
  for (const payload of compact) {
    expect(payload).toContain('"name":"panacode_find_skills"')
    expect(payload).toContain("<available_skills>")
    expect(payload).toContain(description)
    expect(payload).not.toContain("<panacode_skill_suggestions>")
    expect(payload).not.toContain(instructions)
  }
  expect(compact[0]).toBe(compact[1])
  const search = JSON.stringify(steps.findLast((request) => request.scenario === "discovery")?.body)
  expect(search).toContain("call_find")
  expect(JSON.parse(search).messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: "tool", content: '{"entries":[]}' }),
  ]))
  const replay = process.env.PANACODE_CAPABILITIES_DISCOVERY_REPLAY_FILE
  if (replay) await Bun.write(replay, JSON.stringify(requests))
}, 120_000)
