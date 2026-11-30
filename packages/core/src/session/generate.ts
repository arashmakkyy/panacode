export * as SessionGenerate from "./generate.js"

import type { FileSystem } from "../filesystem.js"
import { LLMClient, Message, SystemPart, type AIError, type Usage } from "@opencode/ai/effect"
import { Effect, Exit } from "effect"
import { Bus } from "../bus.js"
import { Flag } from "../flag.js"
import { PanacodeAutomationBudget } from "../panacode/automation-budget.js"
import { Database } from "../database/database.js"
import { Instance } from "../instance/service.js"
import { Plugin } from "../plugin/service.js"
import type { Instructions } from "../instructions/index.js"
import { SessionContext } from "./context.js"
import { SessionEvent } from "./event.js"
import type { AgentNotFoundError } from "./error.js"
import { SessionHistory } from "./history.js"
import { SessionModelRequest } from "./model-request.js"
import { ModelRetry } from "../model-retry.js"
import type { SessionRunnerModel } from "./runner/model.js"
import type { SessionSchema } from "./schema.js"
import { SessionUsage } from "./usage.js"

export type Error =
  | AgentNotFoundError
  | Instructions.InitializationBlocked
  | SessionRunnerModel.Error
  | AIError
  | PanacodeAutomationBudget.Rejected
  | FileSystem.DirectoryNotFoundError

export type Result = SessionUsage.Recorded & { readonly text: string }

/**
 * Generates text from current Session context without mutating history.
 * Usage is reported like a step's and added to the Session's totals.
 */
export const generate = Effect.fn("SessionGenerate.generate")(function* (input: {
  session: SessionSchema.Info
  prompt: string
  automationTask?: PanacodeAutomationBudget.Task
  isolatedSystem?: string
}) {
  const instances = yield* Instance.Service
  const database = yield* Database.Service
  const llm = yield* LLMClient.Service
  const bus = yield* Bus.Service

  return yield* Effect.gen(function* () {
    yield* Plugin.awaitActivation
    const context = yield* SessionContext.Service
    const selection = yield* context.select(input.session.id)
    const model = yield* context.resolveModel(selection.session, { kind: "generate", agent: selection.agent.id })
    const history =
      input.isolatedSystem === undefined
        ? yield* SessionHistory.preview(database.db, selection.session.id, selection.instructions, model.ref)
        : undefined
    const transcript = history
      ? SessionModelRequest.baseTranscript({
          agent: selection.agent.info,
          model,
          tools: selection.tools,
          initial: history.initial,
          messages: history.messages,
        })
      : { system: [SystemPart.make(input.isolatedSystem ?? "")], messages: [] }
    const prepared = yield* context.request.generate({
      session: selection.session,
      agent: selection.agent.id,
      model,
      tools: history ? selection.tools : undefined,
      system: transcript.system,
      messages: [
        ...transcript.messages,
        ...(history?.instructionUpdate ? [Message.system(history.instructionUpdate)] : []),
        Message.user(input.prompt),
      ],
    })
    yield* Effect.logInfo("sending session generation request", {
      sessionID: selection.session.id,
      providerID: model.ref.providerID,
      modelID: model.ref.id,
    })
    const flags = yield* Flag.Service
    const budget = PanacodeAutomationBudget.make(database.db)
    const request = llm.generate(prepared.request, prepared.options)
    const send = Effect.gen(function* () {
      let usage: Usage | undefined
      const metered = yield* budget.meter(
        {
          sessionID: selection.session.id,
          kind: "generation",
          task: input.automationTask,
          model,
          maxTokens: prepared.request.maxTokens,
        },
        request.pipe(
          Effect.tap((response) =>
            Effect.sync(() => {
              usage = response.usage
            }),
          ),
        ),
        () => usage,
      )
      if (Exit.isFailure(metered.outcome)) return yield* Effect.failCause(metered.outcome.cause)
      return metered.outcome.value
    })
    const response = yield* input.automationTask !== undefined || (yield* flags.enabled("panacode_automation_budget"))
      ? send.pipe(
          Effect.catchTag("PanacodeAutomationBudget.Rejected", (error) => Effect.succeed(error)),
          ModelRetry.retry,
        )
      : request.pipe(ModelRetry.retry)
    if (response instanceof PanacodeAutomationBudget.Rejected) return yield* response
    const usage = SessionUsage.record(response.usage, model.cost)
    yield* bus.publish(SessionEvent.UsageRecorded, { sessionID: selection.session.id, source: "generate", ...usage })
    return { text: response.text, ...usage }
  }).pipe(instances.provide(input.session))
})
