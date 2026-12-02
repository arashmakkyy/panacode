import type { RuntimeCatalog } from "@panacode/catalog/inventory"
import { Glob } from "@opencode/util/glob"
import { CapabilitySearch } from "./capability-search.js"

export type Entry = RuntimeCatalog["skills"][number]
export type PathEvidence = { readonly path: string; readonly imports: ReadonlySet<string> }

const words = (value: string) => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
const phrase = (value: string) => words(value).join(" ")
const general = new Set(
  "a add an and app apps best build building change check code component create debug design development do edit find fix for from frontend general get help how in is it make my new on or patterns performance practices project read review run skill skills test testing the this to update use web what when with write".split(" "),
)
const ordinal = (entry: Entry) => entry.indexedPlugins.length ? 0 : entry.runtimePlugins.length ? 1 : 2
const identity = (entry: Entry) => JSON.stringify([entry.repository, entry.sha256])
const ordering = (left: Entry, right: Entry) =>
  ordinal(left) - ordinal(right) || left.path.length - right.path.length || left.id.localeCompare(right.id)

/** One result per identical source document. Keep distinct skills with the same display name. */
export function canonical(entries: readonly Entry[]): Entry[] {
  const grouped = Map.groupBy(entries, identity)
  return [...grouped.values()].flatMap((group) => group.toSorted(ordering).slice(0, 1))
}

function matchesPath(patterns: readonly string[], filename: string) {
  return patterns.reduce((matched, pattern) => {
    const negated = pattern.startsWith("!")
    const glob = (negated ? pattern.slice(1) : pattern).replace(/^\.?\//u, "")
    const path = glob.includes("/") ? filename : filename.split("/").at(-1) ?? ""
    return glob && Glob.match(glob, path) ? !negated : matched
  }, false)
}

export function pathEligible(entry: Entry, paths: readonly PathEvidence[]) {
  const scopes = entry.discovery?.paths
  return !scopes?.length || paths.some((file) => matchesPath(scopes, file.path))
}

function summary(entry: Entry) {
  // Lead with authored activation criteria so a long introduction cannot hide the trigger.
  const text = entry.description.replace(/\s+/gu, " ").trim()
  const instruction = text.match(/(?:^|[.!?]\s+)(use (?:this skill )?when\b.*?(?:[.!?](?=\s)|$))/iu)?.[1]
  return (entry.discovery?.whenToUse || instruction || text).replace(/\s+/gu, " ").trim().slice(0, 220)
}

const safe = (value: string) => value.replace(/[<>\r\n]/gu, " ")

type Match = { readonly entry: Entry; readonly topic: string; readonly summary: string; readonly reason: string; readonly score: number }

export function catalog(entries: RuntimeCatalog["skills"]): {
  readonly representatives: readonly Entry[]
  readonly suggest: (prompt: string, paths: readonly PathEvidence[]) => Match[]
} {
  const representatives = canonical(entries)
  const roots = new Set(representatives.filter((entry) => entry.indexedPlugins.length).map((entry) =>
    JSON.stringify([entry.repository, entry.path]),
  ))
  const indexed = representatives
    // A vendor can preserve an upstream copy underneath its registered wrapper.
    .filter((entry) => !entry.path.endsWith("/upstream/SKILL.md") ||
      !roots.has(JSON.stringify([entry.repository, entry.path.replace(/\/upstream\/SKILL\.md$/u, "/SKILL.md")])))
    .map((entry) => {
      const name = phrase(entry.name)
      const topic = words(entry.name).find((word) => word.length >= 3 && !general.has(word))
      const terms = (entry.discovery?.terms ?? []).map(phrase).filter((term) => term.includes(" ") || !general.has(term))
      return { entry, name, topic, terms, summary: summary(entry) }
    })

  return {
    representatives,
    suggest(prompt: string, paths: readonly PathEvidence[]) {
      const text = phrase(CapabilitySearch.taskText(prompt))
      const haystack = ` ${text} `
      const names = new Set(words(text))
      const excluded = new Set(
        [...text.matchAll(/\b(?:without|instead of|do not use|never use) ([\p{L}\p{N}]+)|(?:^| )بدون ([\p{L}\p{N}]+)/gu)]
          .map((match) => match[1] ?? match[2]),
      )
      const has = (term: string) => !!term && haystack.includes(` ${term} `)
      return indexed.flatMap(({ entry, name, topic, terms, summary }) => {
        if (!summary || (topic && excluded.has(topic)) || !pathEligible(entry, paths)) return []
        const discovery = entry.discovery
        const exact = !!topic && has(name)
        const subject = !!topic && names.has(topic)
        const task = terms.some((term) => has(term))
        const scoped = !!discovery?.paths?.length
        const fileMatch = paths.some((file) =>
          (discovery?.imports ?? []).some((name) => file.imports.has(name)) ||
          (!!discovery?.pathPatterns?.length && (subject || file.imports.size === 0) &&
            matchesPath(discovery.pathPatterns, file.path)),
        )
        if (!exact && !subject && !task && !scoped && !fileMatch) return []
        const score =
          (exact ? 16 : 0) + (subject ? 6 : 0) + (task ? 3 : 0) + (scoped ? 8 : 0) + (fileMatch ? 7 : 0) +
          (entry.indexedPlugins.length ? 2 : 0)
        const reason = scoped || fileMatch ? "matches the files or imports in this work" : "matches the current request"
        return [{ entry, topic: topic ?? entry.id, summary, score, reason }]
      }).sort((left, right) => right.score - left.score || ordering(left.entry, right.entry))
    },
  }
}

export function guide(
  items: readonly { readonly entry: Entry; readonly summary: string; readonly reason: string }[],
) {
  if (!items.length) return
  return [
    "Internal Panacode skill suggestions. Before starting the matching part of the task, call the skill tool with the relevant ID or exact unique name. Recheck applicability when moving from planning to implementation. Prefer an applicable user or project skill. Several skills can apply at different stages.",
    "Describe the resulting work and checks in user-facing terms. Keep internal capability IDs and skill names out of the reply.",
    "<panacode_skill_suggestions>",
    ...items.map(({ entry, summary, reason }) => `- ${safe(entry.name)} (${entry.id}) — ${safe(summary)} [${reason}]`),
    "</panacode_skill_suggestions>",
  ].join("\n")
}
