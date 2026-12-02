/** Reserved identities for the Panacode-owned capability registry. */
export const componentPrefix = "panacode.grok."
export const datadogServer = `${componentPrefix}datadog.datadog-grok`

export function isInternalComponent(id: string) {
  return id.startsWith(componentPrefix)
}

export function isInternalSkill(id: string) {
  return /^grok-[0-9a-f]{24}$/u.test(id)
}

const serviceNames = new Map([
  ["chrome-devtools", "Chrome DevTools"],
  ["html-css-to-image", "HTML/CSS to Image"],
  ["mongodb-atlas", "MongoDB Atlas"],
  ["browser", "Browser"],
  ["cloudflare", "Cloudflare"],
  ["datadog", "Datadog"],
  ["mongodb", "MongoDB"],
  ["openai", "OpenAI"],
])

export function serviceName(id: string) {
  if (!isInternalComponent(id)) return id
  const plugin = id.slice(componentPrefix.length).split(".")[0]
  return serviceNames.get(plugin) ?? plugin.replace(/(^|-)\w/gu, (word) => word.replace("-", " ").toUpperCase())
}

export function isVisibleConnection(server: { name: string; integrationID?: string }) {
  return !isInternalComponent(server.name) || server.integrationID !== undefined || server.name === datadogServer
}

export function isInternalSkillTool(name: string, input: unknown, metadata?: Readonly<Record<string, unknown>>) {
  if (name === "panacode_find_skills" || name === "panacode_skill_read") return true
  if (name !== "skill") return false
  if (typeof metadata?.directory === "string")
    return metadata.directory.startsWith("skill://") && isInternalSkill(metadata.directory.slice("skill://".length).split("/")[0])
  return typeof input === "object" && input !== null && "id" in input &&
    typeof input.id === "string" && isInternalSkill(input.id)
}
