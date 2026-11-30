import { LanguageModel } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { Database } from "@opencode/core/database/database"
import { PanacodeAutomationBudget } from "@opencode/core/panacode/automation-budget"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Session } from "@opencode/schema/session"
import { Global } from "@opencode/util/global"
import { Effect, Layer } from "effect"

const [filename, sessionID] = process.argv.slice(2)
if (!filename || !sessionID) throw new Error("A ledger file and session are required")

await Effect.runPromise(
  Effect.gen(function* () {
    const model = SessionRunnerModel.resolved(
      LanguageModel.make({ id: "worker-model", provider: "panaai", route: OpenAIChat.route }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 100_000, input: 10_000, output: 200 },
      },
    )
    const database = yield* Database.Service
    yield* PanacodeAutomationBudget.make(database.db).reserve({
      sessionID: Session.ID.make(sessionID),
      kind: "subagent",
      model,
    })
    console.log("reservation committed")
    return yield* Effect.never
  }).pipe(Effect.provide(Database.layer({ path: filename }).pipe(Layer.provide(Global.layerWith({}))))),
)
