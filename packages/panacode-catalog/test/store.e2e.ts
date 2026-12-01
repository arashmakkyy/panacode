import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createStore } from "../src/store.js"
import type { RuntimeCatalog } from "../src/inventory.js"

test("prepares a revision once, reads its resources offline and rolls back an atomic catalog switch", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "panacode-catalog-store-"))
  try {
    const origin = path.join(root, "upstream")
    function git(...args: string[]) {
      const result = Bun.spawnSync(["git", "-C", origin, ...args])
      if (result.exitCode !== 0) throw new Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    await Bun.write(path.join(origin, "workflows", "sample", "SKILL.md"), "# Original\n")
    await Bun.write(path.join(origin, "shared", "reference.md"), "reference\n")
    git("init", "--quiet")
    git("add", ".")
    const alias = path.join(root, "alias")
    await Bun.write(alias, "../../shared/reference.md")
    git("update-index", "--add", "--cacheinfo", `120000,${git("hash-object", "-w", alias)},workflows/sample/linked.md`)
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "first")
    const repository = "https://example.test/panacode-catalog-fixture"
    function pinned(body: string) {
      return {
        repository,
        commit: git("rev-parse", "HEAD"),
        path: "workflows/sample/SKILL.md",
        sha256: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
      }
    }
    const first = pinned("# Original\n")
    function inventory(pin: ReturnType<typeof pinned>): RuntimeCatalog {
      return {
        version: 1,
        sources: [{ repository: pin.repository, commit: pin.commit, submodules: [] }],
        plugins: [],
        skills: [
          {
            ...pin,
            id: "grok-000000000000000000000000",
            name: "sample",
            description: "Sample",
            blob: git("rev-parse", `${pin.commit}:${pin.path}`),
            bytes: Number(git("cat-file", "-s", `${pin.commit}:${pin.path}`)),
            resourceRoot: "workflows/sample",
            plugins: [],
            indexedPlugins: [],
            runtimePlugins: [],
            disableModelInvocation: false,
            userInvocable: true,
          },
        ],
      }
    }
    const store = createStore(path.join(root, "data", "panacode", "capabilities"))
    const mirror = pathToFileURL(origin)
    expect(await store.ready(first)).toBe(false)
    const prepared = await Promise.all([
      store.prepare(first, [first], { mirror }),
      store.prepare(first, [first], { mirror }),
    ])
    expect(prepared[0]).toBe(prepared[1])
    expect(await Bun.file(path.join(prepared[0], "shared", "reference.md")).text()).toBe("reference\n")
    expect(await Bun.file(path.join(prepared[0], "workflows", "sample", "linked.md")).text()).toBe("reference\n")
    expect(await store.read(first)).toBe("# Original\n")
    await store.activate("first", [first], inventory(first))

    await Bun.write(path.join(origin, first.path), "# Upgrade\n")
    git("add", ".")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "upgrade")
    const second = pinned("# Upgrade\n")
    await expect(store.activate("second", [second])).rejects.toThrow("is not ready")
    await expect(
      store.prepare(second, [second], { mirror, signal: AbortSignal.abort(new Error("aborted fixture")) }),
    ).rejects.toThrow("aborted fixture")
    expect(await store.ready(second)).toBe(false)
    await expect(store.prepare(second, [{ ...second, sha256: first.sha256 }], { mirror })).rejects.toThrow("digest")
    expect(await store.ready(second)).toBe(false)
    expect((await store.active())?.current.id).toBe("first")
    await store.prepare(second, [second], { mirror })
    await store.activate("second", [second], inventory(second))
    expect((await store.activeInventory(inventory(first))).skills[0]?.commit).toBe(second.commit)
    expect(await store.read(second)).toBe("# Upgrade\n")
    expect(await store.read(first)).toBe("# Original\n")
    const archived = await store.skill(inventory(second), "grok-000000000000000000000000", first.commit)
    expect(archived.current).toBe(false)
    expect(archived.item?.sha256).toBe(first.sha256)
    await store.rollback()
    expect((await store.active())?.current.id).toBe("first")
    const restarted = createStore(path.join(root, "data", "panacode", "capabilities"))
    const restored = (await restarted.activeInventory(inventory(second))).skills[0]
    expect(restored?.commit).toBe(first.commit)
    if (!restored) throw new Error("Original inventory missing after rollback")
    expect(await restarted.read(restored)).toBe("# Original\n")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)
