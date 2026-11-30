export * as PanacodeAgentPolicy from "./agent-policy.js"

import { Agent } from "@opencode/schema/agent"
import type { Permission } from "@opencode/schema/permission"
import { Wildcard } from "../util/wildcard.js"

export const general = Agent.ID.make("general")
export const explore = Agent.ID.make("explore")
export const orchestrator = Agent.ID.make("panacode-orchestrator")
export const plan = Agent.ID.make("panacode-plan")
export const browser = Agent.ID.make("panacode-browser-verification")

const readOnly = ["read", "glob", "grep"]
const actions = new Map<Agent.ID, ReadonlyArray<string>>([
  [explore, readOnly],
  [plan, [...readOnly, "websearch", "todowrite"]],
  [
    orchestrator,
    [...readOnly, "skill", "panacode_find_skills", "subagent", "question", "todowrite", "webfetch", "websearch"],
  ],
  [browser, ["browser"]],
])

/** Intersect the role and existing policy, preserving resource rules and their last-match precedence. */
export function narrow(agent: Agent.ID | undefined, existing: Permission.Ruleset): Permission.Ruleset {
  const allowed = agent === undefined ? undefined : actions.get(agent)
  if (!allowed) return existing
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...existing.flatMap((rule) =>
      allowed.flatMap((action) => (Wildcard.match(action, rule.action) ? [{ ...rule, action }] : [])),
    ),
  ]
}
