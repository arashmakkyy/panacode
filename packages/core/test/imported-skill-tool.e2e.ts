import { expect } from "bun:test"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { ImportedSkills } from "@opencode/core/panacode/imported-skills"
import { PanacodeSkillRead } from "@opencode/core/panacode/skill-read"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { Skill } from "@opencode/core/skill"
import { Tool } from "@opencode/core/tool"
import { SkillTool } from "@opencode/core/tool/plugin/skill"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { inventory } from "@panacode/catalog/inventory"
import { createStore } from "@panacode/catalog/store"
import { DateTime, Deferred, Effect, Fiber, Layer } from "effect"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { tempGlobalLayer } from "./fixture/global"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity, toolNodeReplacements } from "./lib/tool"

const root = process.env.PANACODE_GROK_SOURCE_ROOT
if (!root) throw new Error("Set PANACODE_GROK_SOURCE_ROOT to the directory containing pinned checkouts")

const plugin = makeLocationNode({
  name: "test/imported-skill-plugin",
  layer: Layer.effectDiscard(
    registerToolPlugin(SkillTool.Plugin).pipe(Effect.andThen(registerToolPlugin(PanacodeSkillRead.Plugin))),
  ),
  deps: [Tool.node, FSUtil.node, Skill.node, Permission.node, Config.node, Flag.node, Global.node, Session.node],
})

it.live(
  "gates the model skill tool on selection, invocation rules and authorization before loading content",
  () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<Permission.AssertInput>()
      const approval = yield* Deferred.make<void>()
      const attempts: Permission.AssertInput[] = []
      const unexpectedRevert = () => Effect.die("The skill tool must not revert the session")
      let opened: SessionMessage.Skill | undefined
      let denied = false
      const permission = permissionLayer({
        assert: (input) =>
          Effect.gen(function* () {
            attempts.push(input)
            if (denied)
              return yield* new Permission.BlockedError({
                permission: input.action,
                resources: input.resources,
                rules: [{ action: input.action, resource: input.resources[0] ?? "", effect: "deny" }],
              })
            yield* Deferred.succeed(asked, input)
            yield* Deferred.await(approval)
          }),
      })
      const layer = AppNodeBuilder.build(
        LayerNode.group([Tool.node, plugin, Global.node, Flag.node, Permission.node, Config.node]),
        [
          ...toolNodeReplacements(permission),
          Flag.node.replace(Flag.testLayer([], { overrides: "panacode_capabilities" })),
          Global.node.replace(tempGlobalLayer),
          Session.node.replace(
            Layer.mock(Session.Service, {
              messages: (input) => Effect.succeed(opened && input.type === "skill" ? [opened] : []),
              revert: { stage: unexpectedRevert, clear: unexpectedRevert, commit: unexpectedRevert },
            }),
          ),
        ],
      )
      yield* Effect.gen(function* () {
        const global = yield* Global.Service
        const tools = yield* Tool.Service
        const store = createStore(path.join(global.data, "capabilities"))
        const sessionID = Session.ID.make("ses_imported_skill")
        const automatic = inventory.skills.find((skill) => skill.id === "grok-d42b3672b95cff48c51337be")
        const manual = inventory.skills.find((skill) => skill.id === "grok-ddfdb7b04a0689ded5e3b5cd")
        if (!automatic || !manual) return yield* Effect.die("Clerk pinned skill fixtures are missing")
        yield* Effect.promise(() =>
          store.prepare(automatic, [automatic, manual], {
            mirror: pathToFileURL(path.join(root, "grok-plugin-sources", "clerk")),
          }),
        )
        const run = (id: string) =>
          executeTool(tools, {
            sessionID,
            ...toolIdentity,
            call: { type: "tool-call", name: "skill", id: `call-${id}`, input: { id } },
          })
        expect((yield* run(automatic.id)).status).toBe("error")
        yield* Effect.promise(() => store.setEnabled(manual.id, true))
        expect((yield* run(manual.id)).status).toBe("error")
        expect(attempts).toEqual([])
        yield* Effect.promise(() => store.setEnabled(automatic.id, true))
        const pending = yield* run(automatic.id).pipe(Effect.forkChild)
        expect(yield* Deferred.await(asked)).toMatchObject({ action: "skill", resources: [automatic.id] })
        yield* Deferred.succeed(approval, undefined)
        const loaded = yield* Fiber.join(pending)
        expect(loaded.status).toBe("completed")
        expect(loaded.content?.[0]).toMatchObject({ text: expect.stringContaining(automatic.sha256) })
        expect(attempts).toHaveLength(1)
        denied = true
        expect(yield* run(automatic.id)).toEqual({
          status: "error",
          error: { type: "permission.rejected", message: "Permission denied: skill" },
        })
        expect(attempts).toHaveLength(2)
        denied = false
        const readManual = () =>
          executeTool(tools, {
            sessionID,
            ...toolIdentity,
            call: {
              type: "tool-call",
              name: "panacode_skill_read",
              id: "call-skill-bytes",
              input: { id: manual.id, commit: manual.commit, operation: "read" },
            },
          })
        expect((yield* readManual()).status).toBe("error")
        const selected = yield* ImportedSkills.loadForUser(global.data, Skill.ID.make(manual.id), {
          sessionID,
          agent: toolIdentity.agent,
        })
        opened = SessionMessage.Skill.make({
          id: SessionMessage.ID.create(),
          time: { created: yield* DateTime.now },
          type: "skill",
          skill: selected.info.id,
          name: selected.info.name,
          text: ImportedSkills.prepare(selected).output,
        })
        const read = yield* readManual()
        expect(read.status).toBe("completed")
        expect(read.content?.[0]).toMatchObject({ text: expect.stringContaining("End of resource.") })
        expect(opened.text).not.toContain(global.data)
        denied = true
        expect((yield* readManual()).status).toBe("error")
      }).pipe(Effect.provide(layer))
    }),
  30_000,
)
