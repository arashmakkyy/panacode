import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildCatalog } from "../src/build.js"
import { createStore, prepareCatalog } from "../src/store.js"
import { referenceMirrors } from "./reference-mirrors.js"

const sourceRoot = process.env.PANACODE_GROK_SOURCE_ROOT
if (!sourceRoot) throw new Error("Set PANACODE_GROK_SOURCE_ROOT to the directory containing the pinned checkouts")

test("prepares all source revisions and reopens all 713 skills from the local store", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "panacode-catalog-corpus-"))
  try {
    const catalog = await buildCatalog(sourceRoot)
    const store = createStore(root)
    const prepared = await prepareCatalog(store, catalog, {
      mirrorFor: referenceMirrors(sourceRoot),
    })
    expect(prepared.size).toBe(35)
    const base44 = catalog.sources.find((source) => source.repository === "https://github.com/base44/skills")
    if (!base44) throw new Error("Missing Base44 source")
    const checkout = prepared.get(`${base44.repository}\0${base44.commit}`)
    if (!checkout) throw new Error("Base44 did not prepare")
    expect(await Bun.file(path.join(checkout, "plugins/base44/skills/base44-cli/SKILL.md")).text()).toBe(
      await Bun.file(path.join(checkout, "skills/base44-cli/SKILL.md")).text(),
    )
    const dependencies = catalog.sources.flatMap((source) =>
      source.submodules.map((submodule) => ({ source, submodule })),
    )
    expect(dependencies).toHaveLength(2)
    for (const edge of dependencies) {
      const parent = prepared.get(`${edge.source.repository}\0${edge.source.commit}`)
      if (!parent) throw new Error(`Source did not prepare: ${edge.source.repository}`)
      const git = Bun.spawnSync(["git", "-C", path.join(parent, edge.submodule.path), "rev-parse", "HEAD"])
      expect(git.exitCode).toBe(0)
      expect(git.stdout.toString().trim()).toBe(edge.submodule.commit)
    }
    await store.activate("grok-reference", catalog.sources)
    expect((await store.active())?.current.sources).toHaveLength(35)
    for (const skill of catalog.skills) expect(typeof (await store.read(skill))).toBe("string")
    expect(catalog.skills).toHaveLength(713)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}, 600_000)
