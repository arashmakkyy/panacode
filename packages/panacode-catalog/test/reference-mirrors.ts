import path from "node:path"
import { pathToFileURL } from "node:url"
import lock from "../sources.lock.json" with { type: "json" }

export function referenceMirrors(sourceRoot: string) {
  const mirrors = new Map<string, URL>()
  function add(source: { repository: string; commit: string }, directory: string) {
    mirrors.set(`${source.repository}\0${source.commit}`, pathToFileURL(directory))
  }
  add(lock.marketplace, path.resolve(sourceRoot, "plugin-marketplace"))
  add(lock.grokBuild, path.resolve(sourceRoot, "grok-build"))
  for (const plugin of lock.plugins) {
    if (plugin.source !== "remote") continue
    const checkout = path.resolve(sourceRoot, "grok-plugin-sources", plugin.name)
    add(plugin, checkout)
    for (const submodule of plugin.submodules ?? []) add(submodule, path.join(checkout, submodule.path))
  }
  return (source: { repository: string; commit: string }) => {
    const mirror = mirrors.get(`${source.repository}\0${source.commit}`)
    if (!mirror) throw new Error(`Missing pinned local mirror for ${source.repository}`)
    return mirror
  }
}
