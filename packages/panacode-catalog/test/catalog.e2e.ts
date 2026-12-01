import { expect, test } from "bun:test"
import { buildCatalog } from "../src/build.js"
import { inventory } from "../src/inventory.js"

const sourceRoot = process.env.PANACODE_GROK_SOURCE_ROOT
if (!sourceRoot) throw new Error("Set PANACODE_GROK_SOURCE_ROOT to the directory containing the pinned checkouts")

test("reproduces every official entry and identifies every pinned skill from the Git trees", async () => {
  const first = await buildCatalog(sourceRoot)
  const second = await buildCatalog(sourceRoot)
  expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  expect(first.plugins).toHaveLength(36)
  expect(first.sources).toHaveLength(35)
  expect(first.skills).toHaveLength(713)
  expect(inventory.sources).toEqual(first.sources)
  expect(inventory.plugins).toEqual(first.plugins)
  expect(inventory.skills).toEqual(first.skills)
  expect(new Set(first.skills.map((skill) => skill.id)).size).toBe(713)
  expect(first.skills.filter((skill) => skill.plugins.length !== 0)).toHaveLength(452)
  expect(first.skills.filter((skill) => skill.runtimePlugins.length !== 0)).toHaveLength(366)
  expect(first.skills.flatMap((skill) => skill.indexedPlugins)).toHaveLength(321)
  expect(first.skills.every((skill) => /^[0-9a-f]{64}$/.test(skill.sha256))).toBe(true)
  expect(first.skills.filter((skill) => skill.path.startsWith("pstack/skills/"))).not.toHaveLength(0)
  expect(
    first.skills.filter((skill) => skill.indexedPlugins.length > 0 && skill.runtimePlugins.length === 0),
  ).toHaveLength(2)
  expect(
    first.skills.filter((skill) => skill.runtimePlugins.length > 0 && skill.indexedPlugins.length === 0),
  ).toHaveLength(47)
  expect(first.promptEvidence.core).toHaveLength(63)
  expect(first.promptEvidence.callsites).toHaveLength(124)
  expect(first.promptEvidence.plugins).toHaveLength(90)
  expect(first.behaviorCases.flatMap((item) => item.anchors).sort()).toEqual(
    first.promptEvidence.core.map((item) => item.name).sort(),
  )
  const componentCount = (key: string) =>
    first.plugins.reduce((count, plugin) => {
      const entries = plugin.components[key]
      return count + (Array.isArray(entries) ? entries.length : 0)
    }, 0)
  expect(["agents", "commands", "hooks", "mcpServers"].map(componentCount)).toEqual([6, 9, 5, 31])
}, 180_000)
