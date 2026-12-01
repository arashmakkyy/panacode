export * as PanacodeResearchEvidence from "./research-evidence.js"

import { PanacodeResearch } from "@opencode/schema/panacode-research"
import { Option, Schema } from "effect"

const json = <S extends Schema.ConstraintDecoder<unknown, never>>(schema: S) => {
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(schema))
  return (text: string) => {
    const message = text.trim()
    const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]+)\r?\n```$/i.exec(message)
    return Option.getOrUndefined(decode(fenced?.[1] ?? message))
  }
}
const promptText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))
export const plan = json(
  Schema.Struct({ questions: Schema.Array(promptText).check(Schema.isMinLength(1), Schema.isMaxLength(4)) }),
)
export const candidates = json(
  Schema.Struct({
    findings: Schema.Array(
      Schema.Struct({
        claim: PanacodeResearch.Finding.fields.claim,
        evidence: PanacodeResearch.Finding.fields.evidence,
      }),
    ).check(Schema.isMaxLength(20)),
  }),
)
export const verdicts = json(
  Schema.Struct({
    findings: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        status: Schema.Literals(["supported", "conflict", "unsupported"]),
        evidence: PanacodeResearch.Finding.fields.evidence,
      }),
    ).check(Schema.isMaxLength(20)),
  }),
)
export const outline = json(
  Schema.Struct({
    sections: Schema.Array(
      Schema.Struct({
        heading: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
        findings: Schema.Array(Schema.String).check(Schema.isMaxLength(20)),
      }),
    ).check(Schema.isMaxLength(8)),
  }),
)

export function urls(input: ReadonlyArray<string>) {
  return [
    ...new Set(
      input.flatMap((text) => {
        const url = URL.parse(text)
        if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return []
        url.hash = ""
        return [url.href]
      }),
    ),
  ].slice(0, 8)
}

const normalized = (text: string) => text.trim().replace(/\s+/g, " ")

export function cited(input: PanacodeResearch.Finding["evidence"], documents: Record<string, string>) {
  const valid = input.filter((item) => {
    if (!Object.hasOwn(documents, item.sourceID)) return false
    const document = documents[item.sourceID]
    const quote = normalized(item.quote)
    return quote.length >= 8 && document !== undefined && normalized(document).includes(quote)
  })
  return [...new Map(valid.map((item) => [item.sourceID + "\0" + item.quote, item])).values()]
}

export function verified(
  findings: ReadonlyArray<PanacodeResearch.Finding>,
  evaluations: NonNullable<ReturnType<typeof verdicts>>,
  documents: Record<string, string>,
): PanacodeResearch.Finding[] {
  return findings.map((finding) => {
    const decisions = evaluations.findings.filter((item) => item.id === finding.id)
    if (decisions.length !== 1) return { ...finding, status: "unsupported", evidence: [] }
    const decision = decisions[0]!
    const evidence = cited(decision.evidence, documents)
    const valid =
      finding.evidence.length > 0 &&
      evidence.length === decision.evidence.length &&
      new Set(evidence.map((item) => item.sourceID)).size >= (decision.status === "conflict" ? 2 : 1)
    if (!valid || decision.status === "unsupported") return { ...finding, status: "unsupported", evidence: [] }
    return { ...finding, status: decision.status, evidence }
  })
}

const plain = (text: string) =>
  normalized(text)
    .replace(/[<>&\[\]!`*_|]/g, "")
    .replace(/https?:\/\/\S+/gi, "")
const formatLink = (url: string) => url.replace(/[()]/g, (char) => (char === "(" ? "%28" : "%29"))

export function render(state: PanacodeResearch.State, proposed?: NonNullable<ReturnType<typeof outline>>) {
  const accepted = new Map(
    state.findings
      .filter((item) => item.status === "supported" || item.status === "conflict")
      .map((item) => [item.id, item]),
  )
  const available = new Map(state.sources.filter((item) => item.status === "read").map((item) => [item.id, item]))
  const block = (item: PanacodeResearch.Finding) => {
    const links = [...new Set(item.evidence.map((proof) => proof.sourceID))].flatMap((id) => {
      const source = available.get(id)
      return source ? [`[${id}](${formatLink(source.url)})`] : []
    })
    return `- ${item.status === "conflict" ? "Conflicting evidence: " : ""}${plain(item.claim)} ${links.join(" ")}`.trimEnd()
  }
  const ids = proposed?.sections.flatMap((section) => section.findings) ?? []
  const valid =
    ids.length === accepted.size && new Set(ids).size === accepted.size && ids.every((id) => accepted.has(id))
  const body =
    valid && proposed
      ? proposed.sections
          .filter((section) => section.findings.length > 0)
          .map((section) =>
            [
              `### ${plain(section.heading) || "Findings"}`,
              ...section.findings.map((id) => block(accepted.get(id)!)),
            ].join("\n"),
          )
      : [...accepted.values()].map(block)
  const unverified = state.findings
    .filter((item) => item.status === "unsupported")
    .map((item) => "- " + plain(item.claim))
  const inaccessible = state.sources
    .filter((item) => item.status !== "read")
    .map((item) => `- ${item.id} ${item.status}: ${plain(item.detail ?? "Source was not read")}`)
  return [
    ...(body.length > 0 ? body : ["No findings have been verified yet."]),
    ...(unverified.length > 0 ? ["### Unsupported claims\n" + unverified.join("\n")] : []),
    ...(inaccessible.length > 0 ? ["### Source coverage\n" + inaccessible.join("\n")] : []),
  ].join("\n\n")
}
