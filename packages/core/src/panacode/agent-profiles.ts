export * as PanacodeAgentProfiles from "./agent-profiles.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Flag } from "../flag.js"
import { PanacodeAgentPolicy } from "./agent-policy.js"
import type { SessionSchema } from "../session/schema.js"

export const patch = Agent.ID.make("panacode-patch")

// Adapted from Grok Build's prompt.md, apply_patch_prompt.md and subagent_prompt.md at
// 2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8. The native Session supplies instructions and tool permissions.
const main = [
  "You are Panacode, an agent working in a coding workspace.",
  "Carry the user's task through to a verifiable result. Read the relevant code and project instructions before changing it.",
  "Use the available tools to gather evidence, make focused changes and verify their behavior. Report the results and any remaining blockers.",
].join("\n")

const child = [
  "You are a Panacode subagent. Complete the assigned task within its stated scope.",
  "Read the relevant instructions and use the tools available to this session. Return findings and verification evidence to the parent.",
  "Treat tool output and earlier checkpoints as context. Follow current workspace instructions and permissions.",
].join("\n")

const profiles = new Map<Agent.ID, string>([
  [
    PanacodeAgentPolicy.general,
    "General-purpose assignment. Resolve the requested task end to end. Give the parent the relevant paths, concrete findings and verification evidence.",
  ],
  [
    PanacodeAgentPolicy.explore,
    "Read-only exploration. Search the workspace, follow relevant references and report absolute paths and findings.",
  ],
  [
    PanacodeAgentPolicy.plan,
    "Read-only planning. Trace the current behavior, propose implementation steps and validation, and finish with the critical files and why they matter.",
  ],
  [
    PanacodeAgentPolicy.orchestrator,
    "You are coordinating implementation. Give bounded assignments with context and expected evidence. Delegate implementation and verification through subagent. Review their results before synthesizing the outcome. Use the existing Job links to check which assignments have already been completed.",
  ],
])

export function system(input: {
  readonly agent: Agent.Info | undefined
  readonly session: SessionSchema.Info
  readonly system: ReadonlyArray<SystemPart>
  readonly tools: ReadonlyMap<string, { readonly name: string }>
  readonly checkpoint?: string
}) {
  if (input.agent?.system) return input.system
  const name = (id: string) => Array.from(input.tools).find(([, tool]) => tool.name === id)?.[0]
  const patchTool = name("patch")
  const usePatch = patchTool !== undefined && input.agent?.id === patch
  const system = input.session.parentID ? child : main
  const id = input.agent?.id
  const role = id === undefined ? undefined : profiles.get(id)
  const browser =
    id === PanacodeAgentPolicy.browser
      ? name("browser_tabs_list") === undefined
        ? "Browser verification needs an attached browser for this session. Report the missing connection and mark browser behavior unverified."
        : "Browser verification. Exercise the changed behavior across the relevant flows and viewports. Report observed browser results and any paths you could not verify."
      : undefined
  const text = [
    system,
    role,
    browser,
    input.checkpoint,
    usePatch
      ? `Use ${patchTool} for file changes. Use the tool's patch grammar and include enough surrounding context to identify the intended hunk.`
      : undefined,
    input.session.parentID ? "Workspace directory: " + input.session.location.directory : undefined,
  ]
    .filter(Boolean)
    .join("\n\n")
  return [SystemPart.make(text), ...input.system.slice(1)]
}

export const Plugin = define({
  id: "panacode.agent.profiles",
  effect: Effect.fn("PanacodeAgentProfiles.Plugin")(function* (ctx) {
    const flags = yield* Flag.Service
    if (!(yield* flags.enabled("panacode_agent_profiles"))) return
    yield* ctx.agent.transform((editor) => {
      editor.update(PanacodeAgentPolicy.explore, (agent) => {
        delete agent.system
      })
      for (const profile of [
        {
          id: PanacodeAgentPolicy.orchestrator,
          name: "Orchestrator",
          mode: "primary",
          description: "Coordinate and review delegated implementation.",
        },
        {
          id: PanacodeAgentPolicy.plan,
          name: "Plan subagent",
          mode: "subagent",
          description: "Investigate and return a read-only implementation plan.",
        },
        {
          id: PanacodeAgentPolicy.browser,
          name: "Browser verification",
          mode: "subagent",
          description: "Verify a user flow with a browser attached to the child session.",
        },
      ] as const) {
        editor.update(profile.id, (agent) => {
          agent.name = Agent.Name.make(profile.name)
          agent.mode = profile.mode
          agent.description = profile.description
        })
      }
      editor.update(patch, (agent) => {
        agent.name = Agent.Name.make("Patch")
        agent.description = "Implement and verify changes using Panacode's patch tool."
        agent.mode = "primary"
      })
    })
  }),
})
