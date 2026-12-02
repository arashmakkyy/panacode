import { Flock } from "@opencode/util/flock"
import { retry } from "@opencode/util/retry"
import { Schema } from "effect"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { cp, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { buffer, text } from "node:stream/consumers"
import type { Catalog } from "./build.js"
import type { RuntimeCatalog } from "./inventory.js"

const Source = Schema.Struct({ repository: Schema.String, commit: Schema.String })
type Source = typeof Source.Type
type Skill = Source & { readonly path: string; readonly sha256: string }
type ResourceSkill = Skill & { readonly resourceRoot: string }
type CatalogSource = Catalog["sources"][number]
const Release = Schema.Struct({
  id: Schema.String,
  sources: Schema.Array(Source),
  inventory: Schema.optionalKey(Schema.String),
})
const State = Schema.Struct({ current: Release, previous: Schema.optional(Release) })
const Inventory = Schema.Struct({
  version: Schema.Literal(1),
  sources: Schema.Array(
    Schema.Struct({
      ...Source.fields,
      submodules: Schema.Array(Schema.Struct({ ...Source.fields, path: Schema.String })),
    }),
  ),
  plugins: Schema.Array(
    Schema.Struct({
      ...Source.fields,
      name: Schema.String,
      root: Schema.String,
      version: Schema.optionalKey(Schema.String),
      components: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
  skills: Schema.Array(
    Schema.Struct({
      ...Source.fields,
      id: Schema.String,
      name: Schema.String,
      description: Schema.String,
      path: Schema.String,
      sha256: Schema.String,
      blob: Schema.String,
      bytes: Schema.Int,
      resourceRoot: Schema.String,
      plugins: Schema.Array(Schema.String),
      indexedPlugins: Schema.Array(Schema.String),
      runtimePlugins: Schema.Array(Schema.String),
      disableModelInvocation: Schema.Boolean,
      userInvocable: Schema.Boolean,
      discovery: Schema.optionalKey(Schema.Struct({
        whenToUse: Schema.optionalKey(Schema.String),
        paths: Schema.optionalKey(Schema.Array(Schema.String)),
        pathPatterns: Schema.optionalKey(Schema.Array(Schema.String)),
        imports: Schema.optionalKey(Schema.Array(Schema.String)),
        terms: Schema.optionalKey(Schema.Array(Schema.String)),
      })),
    }),
  ),
})
const decodeState = Schema.decodeUnknownSync(State)
const decodeSource = Schema.decodeUnknownSync(Source)
const decodeEnabled = Schema.decodeUnknownSync(Schema.Array(Schema.String))
const decodeInventory = Schema.decodeUnknownSync(Schema.fromJsonString(Inventory))
let cachedInventory: { readonly file: string; readonly catalog: RuntimeCatalog } | undefined

function sha256(input: string | Uint8Array) {
  return createHash("sha256").update(input).digest("hex")
}

function readOptional(file: string) {
  return readFile(file, "utf8").catch((cause) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined
    throw cause
  })
}

export function createStore(directory: string) {
  const root = path.resolve(directory)
  const locks = path.join(root, "locks")
  const activeFile = path.join(root, "active.json")
  const enabledFile = path.join(root, "enabled.json")
  const pendingDefaults = path.join(root, "pending-defaults")
  const datadogSiteFile = path.join(root, "datadog-site")

  function directoryFor(source: Source) {
    const remote = new URL(source.repository)
    if (remote.protocol !== "https:" || remote.username || remote.password) throw new Error("Expected an HTTPS source")
    if (!/^[a-f0-9]{40}$/.test(source.commit)) throw new Error("Expected a full Git commit ID")
    return path.join(root, "sources", sha256(source.repository), source.commit)
  }

  async function ready(source: Source) {
    const data = await readOptional(path.join(directoryFor(source), "source.json"))
    if (data === undefined) return false
    const stored = decodeSource(JSON.parse(data))
    return stored.repository === source.repository && stored.commit === source.commit
  }

  async function active() {
    const data = await readOptional(activeFile)
    return data === undefined ? undefined : decodeState(JSON.parse(data))
  }

  async function activeInventory(fallback: RuntimeCatalog): Promise<RuntimeCatalog> {
    const release = (await active())?.current
    if (release?.inventory === undefined) return fallback
    return readInventory(release.inventory)
  }

  async function readInventory(digest: string): Promise<RuntimeCatalog> {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid catalog inventory digest")
    const file = path.join(root, "inventories", `${digest}.json`)
    if (cachedInventory?.file === file) return cachedInventory.catalog
    const data = await readFile(file, "utf8")
    if (sha256(data) !== digest) throw new Error("Catalog inventory digest mismatch")
    const catalog = decodeInventory(data)
    cachedInventory = { file, catalog }
    return catalog
  }

  async function checkout(source: Source) {
    if (!(await ready(source))) throw new Error(`Source revision is not ready: ${source.commit}`)
    return path.join(directoryFor(source), "checkout")
  }

  async function writeState(file: string, data: string) {
    const temporary = `${file}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, data, { flag: "wx" })
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  async function enabled() {
    const data = await readOptional(enabledFile)
    return new Set(data === undefined ? [] : decodeEnabled(JSON.parse(data)))
  }

  async function skillBytes(checkout: string, skill: Skill, signal?: AbortSignal) {
    if (!relativePath(skill.path)) {
      throw new Error("Invalid skill path")
    }
    const bytes = await git(checkout, ["show", `${skill.commit}:${skill.path}`], signal)
    if (sha256(bytes) !== skill.sha256) throw new Error(`Skill digest mismatch: ${skill.path}`)
    return bytes
  }

  async function resourcePath(skill: ResourceSkill, target: string) {
    if ((skill.resourceRoot !== "." && !relativePath(skill.resourceRoot)) || (target && !relativePath(target))) {
      throw new Error("Invalid resource path")
    }
    const revision = await realpath(await checkout(skill))
    const root = await realpath(path.join(revision, skill.resourceRoot))
    const relativeRoot = path.relative(revision, root).split(path.sep).join("/")
    if (relativeRoot && !relativePath(relativeRoot)) throw new Error("Skill directory leaves its pinned source")
    const requested = await realpath(path.join(root, target))
    const relativeTarget = path.relative(root, requested).split(path.sep).join("/")
    if (relativeTarget && !relativePath(relativeTarget)) throw new Error("Resource leaves its pinned skill")
    return requested
  }

  function chunk(data: Uint8Array, offset: number, size: number) {
    const end = offset + data.byteLength
    return {
      bytes: Buffer.from(data).toString("base64"),
      offset,
      size,
      done: end >= size,
      ...(end < size && { nextOffset: end }),
    }
  }

  return {
    ready,
    active,
    activeInventory,
    async skill(fallback: RuntimeCatalog, id: string, commit?: string) {
      const catalog = await activeInventory(fallback)
      const current = catalog.skills.find((item) => item.id === id)
      if (!commit || current?.commit === commit) return { item: current, current: true }
      const bundled = fallback.skills.find((item) => item.id === id && item.commit === commit)
      if (bundled) return { item: bundled, current: false }
      const directory = path.join(root, "inventories")
      const files = await readdir(directory).catch((cause) => {
        if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return []
        throw cause
      })
      for (const file of files) {
        if (!/^[a-f0-9]{64}\.json$/.test(file)) continue
        const saved = await readInventory(file.slice(0, -5))
        const item = saved.skills.find((skill) => skill.id === id && skill.commit === commit)
        if (item) return { item, current: false }
      }
      return { item: undefined, current: false }
    },
    checkout,
    enabled,
    datadogSite: () => readOptional(datadogSiteFile),
    async setDatadogSite(site: string) {
      await using _ = await Flock.acquire(datadogSiteFile, { dir: locks })
      await writeState(datadogSiteFile, site)
    },
    async initializeDefaults(ids: readonly string[], prepare: () => Promise<boolean>, signal?: AbortSignal) {
      await using _ = await Flock.acquire(path.join(root, "defaults"), { dir: locks, signal })
      {
        await using _selection = await Flock.acquire(enabledFile, { dir: locks, signal })
        if (await active()) return false
        const selected = (await readOptional(enabledFile)) !== undefined
        if ((await readOptional(pendingDefaults)) === undefined) {
          if (selected) return false
          await writeState(pendingDefaults, "true")
        }
        if (!selected) await writeState(enabledFile, JSON.stringify([...new Set(ids)].sort()))
      }
      if (!(await prepare())) return false
      signal?.throwIfAborted()
      await rm(pendingDefaults, { force: true })
      return true
    },
    async setEnabled(id: string, value: boolean) {
      await using _ = await Flock.acquire(enabledFile, { dir: locks })
      const entries = await enabled()
      if (value) entries.add(id)
      if (!value) entries.delete(id)
      await writeState(enabledFile, JSON.stringify([...entries].sort()))
    },
    async prepare(
      source: Source,
      skills: readonly Skill[],
      options?: { mirror?: URL; signal?: AbortSignal; submodules?: CatalogSource["submodules"] },
    ) {
      const target = directoryFor(source)
      if (options?.mirror && options.mirror.protocol !== "file:") throw new Error("Expected a local Git mirror")
      if (skills.some((skill) => skill.repository !== source.repository || skill.commit !== source.commit)) {
        throw new Error("Skill belongs to a different source revision")
      }
      options?.signal?.throwIfAborted()
      await using _ = await Flock.acquire(target, { dir: locks, signal: options?.signal })
      if (await ready(source)) {
        const checkout = path.join(target, "checkout")
        for (const skill of skills) await skillBytes(checkout, skill, options?.signal)
        return checkout
      }
      await mkdir(path.dirname(target), { recursive: true })
      const staging = await mkdtemp(path.join(path.dirname(target), ".prepare-"))
      try {
        const checkout = path.join(staging, "checkout")
        await mkdir(checkout)
        const transport = options?.mirror?.href ?? source.repository
        await git(checkout, ["init", "--quiet"], options?.signal)
        await retry(
          () =>
            git(
              checkout,
              ["fetch", "--quiet", "--depth=1", "--no-tags", "--end-of-options", transport, source.commit],
              options?.signal,
            ),
          {
            attempts: 2,
            retryIf: (error) =>
              !options?.mirror &&
              !options?.signal?.aborted &&
              error instanceof Error &&
              /early EOF|unexpected disconnect|curl (18|28|56)\b/i.test(error.message),
          },
        )
        await git(checkout, ["checkout", "--quiet", "--detach", source.commit], options?.signal)
        const head = new TextDecoder().decode(await git(checkout, ["rev-parse", "HEAD"], options?.signal)).trim()
        if (head !== source.commit) throw new Error(`Unexpected checkout revision: ${head}`)
        for (const submodule of options?.submodules ?? []) {
          if (!relativePath(submodule.path) || !(await ready(submodule))) {
            throw new Error(`Submodule is not ready: ${submodule.path}`)
          }
          const entry = new TextDecoder().decode(
            await git(checkout, ["ls-tree", source.commit, "--", submodule.path], options?.signal),
          )
          if (entry !== `160000 commit ${submodule.commit}\t${submodule.path}\n`) {
            throw new Error(`Submodule has an unexpected pinned revision: ${submodule.path}`)
          }
          const destination = path.join(checkout, submodule.path)
          await mkdir(destination, { recursive: true })
          // Git can create an empty placeholder for a gitlink during checkout.
          await rmdir(destination)
          await cp(path.join(directoryFor(submodule), "checkout"), destination, {
            recursive: true,
            errorOnExist: true,
            force: false,
          })
        }
        await materializeLinks(checkout, source.commit, options?.signal)
        for (const skill of skills) await skillBytes(checkout, skill, options?.signal)
        options?.signal?.throwIfAborted()
        await writeFile(
          path.join(staging, "source.json"),
          JSON.stringify(Source.make({ repository: source.repository, commit: source.commit })),
        )
        await rename(staging, target)
        return path.join(target, "checkout")
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
    },
    async read(skill: Skill) {
      return new TextDecoder("utf-8", { fatal: true }).decode(await skillBytes(await checkout(skill), skill))
    },
    async readPinnedText(source: Source, target: string) {
      if (!relativePath(target)) throw new Error("Invalid pinned source path")
      const directory = await checkout(source)
      const tree = (await git(directory, ["ls-tree", "-z", source.commit, "--", `:(literal)${target}`])).toString(
        "utf8",
      )
      if (!tree) return undefined
      const blob = /^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(tree)?.[1]
      if (!blob) throw new Error(`Expected a regular pinned source file: ${target}`)
      return new TextDecoder("utf-8", { fatal: true }).decode(await git(directory, ["cat-file", "blob", blob]))
    },
    async pinnedFiles(source: Source, target: string) {
      if (!relativePath(target)) throw new Error("Invalid pinned source directory")
      const directory = await checkout(source)
      const tree = await git(directory, ["ls-tree", "-rz", source.commit, "--", `:(literal)${target}`])
      return tree
        .toString("utf8")
        .split("\0")
        .flatMap((entry) => {
          const separator = entry.indexOf("\t")
          return /^100(?:644|755) blob /.test(entry) ? [entry.slice(separator + 1)] : []
        })
    },
    async resources(skill: ResourceSkill, directory: string, offset: number, limit: number) {
      const entries = (await readdir(await resourcePath(skill, directory), { withFileTypes: true }))
        .filter((item) => relativePath(item.name) && (item.isDirectory() || item.isFile()))
        .map((entry) => ({
          path: directory ? `${directory}/${entry.name}` : entry.name,
          kind: entry.isDirectory() ? ("directory" as const) : ("file" as const),
        }))
        .sort((left, right) => left.path.localeCompare(right.path, "en"))
      const end = offset + limit
      return {
        entries: entries.slice(offset, end),
        total: entries.length,
        ...(end < entries.length && { nextOffset: end }),
      }
    },
    async readResource(skill: ResourceSkill, target: string, offset: number, limit: number) {
      if (!target) throw new Error("Expected a resource file")
      if (target === path.posix.basename(skill.path)) {
        const bytes = await skillBytes(await checkout(skill), skill)
        return chunk(bytes.subarray(offset, offset + limit), offset, bytes.byteLength)
      }
      const file = await open(await resourcePath(skill, target), "r")
      try {
        const stat = await file.stat()
        if (!stat.isFile()) throw new Error("Expected a resource file")
        const bytes = Buffer.alloc(Math.min(limit, Math.max(0, stat.size - offset)))
        const result = await file.read(bytes, 0, bytes.length, offset)
        if (bytes.length && !result.bytesRead) throw new Error("Resource changed while reading")
        return chunk(bytes.subarray(0, result.bytesRead), offset, stat.size)
      } finally {
        await file.close()
      }
    },
    async activate(id: string, sources: readonly Source[], inventory?: RuntimeCatalog) {
      if (!id.trim() || sources.length === 0) throw new Error("An active catalog needs a release ID and sources")
      await using _ = await Flock.acquire(activeFile, { dir: locks })
      for (const source of sources) {
        if (!(await ready(source))) throw new Error(`Source revision is not ready: ${source.commit}`)
      }
      const previous = await active()
      const content = inventory && JSON.stringify(inventory)
      const current = Release.make({
        id,
        sources: sources.map((source) => ({ repository: source.repository, commit: source.commit })),
        ...(content === undefined ? {} : { inventory: sha256(content) }),
      })
      if (previous?.current.id === id) {
        if (
          JSON.stringify(previous.current.sources) !== JSON.stringify(current.sources) ||
          (previous.current.inventory !== undefined && previous.current.inventory !== current.inventory)
        )
          throw new Error("Catalog release ID already in use")
        if (previous.current.inventory === current.inventory) return
      }
      if (inventory && content !== undefined && current.inventory) {
        const sourceIDs = new Set(sources.map(sourceKey))
        if (
          inventory.sources.length !== sources.length ||
          inventory.sources.some((source) => !sourceIDs.has(sourceKey(source))) ||
          inventory.skills.some((skill) => !sourceIDs.has(sourceKey(skill))) ||
          inventory.plugins.some((plugin) => !sourceIDs.has(sourceKey(plugin)))
        ) {
          throw new Error("Catalog inventory references an unprepared source")
        }
        const directory = path.join(root, "inventories")
        await mkdir(directory, { recursive: true })
        await writeState(path.join(directory, `${current.inventory}.json`), content)
      }
      await writeState(
        activeFile,
        JSON.stringify(
          State.make({ current, previous: previous?.current.id === id ? previous.previous : previous?.current }),
        ),
      )
    },
    async rollback() {
      await using _ = await Flock.acquire(activeFile, { dir: locks })
      const state = await active()
      if (!state?.previous) throw new Error("No earlier catalog release is available")
      for (const source of state.previous.sources) {
        if (!(await ready(source))) throw new Error(`Previous catalog source is not ready: ${source.commit}`)
      }
      await writeState(activeFile, JSON.stringify(State.make({ current: state.previous, previous: state.current })))
    },
  }
}

export async function prepareCatalog(
  store: ReturnType<typeof createStore>,
  catalog: Pick<Catalog, "sources" | "skills">,
  options?: {
    mirrorFor?: (source: Source) => URL | undefined
    signal?: AbortSignal
    background?: {
      onSourceReady: () => Promise<unknown>
      onSourceError: (source: Source, error: unknown) => Promise<unknown>
    }
  },
) {
  const directories = new Map<string, string>()
  const skills = Map.groupBy(catalog.skills, sourceKey)
  const sources = new Map(catalog.sources.map((source) => [sourceKey(source), source]))
  const preparing = new Set<string>()
  const failed = new Set<string>()
  async function prepare(source: CatalogSource) {
    const key = sourceKey(source)
    if (directories.has(key) || failed.has(key)) return
    if (preparing.has(key)) throw new Error(`Cyclic source dependency: ${source.repository}`)
    preparing.add(key)
    try {
      for (const submodule of source.submodules) {
        const dependency = sourceKey(submodule)
        const pinned = sources.get(dependency)
        if (!pinned) throw new Error(`Missing pinned source for submodule ${submodule.path}`)
        await prepare(pinned)
        if (failed.has(dependency)) {
          failed.add(key)
          return
        }
      }
      if (options?.background && (await store.ready(source))) {
        directories.set(key, await store.checkout(source))
        return
      }
      const checkout = await store.prepare(source, skills.get(key) ?? [], {
        mirror: options?.mirrorFor?.(source),
        signal: options?.signal,
        submodules: source.submodules,
      })
      directories.set(key, checkout)
    } catch (error) {
      options?.signal?.throwIfAborted()
      if (!options?.background) throw error
      failed.add(key)
      await options.background.onSourceError(source, error)
      return
    } finally {
      preparing.delete(key)
    }
    await options?.background?.onSourceReady()
  }
  if (!options?.background) {
    for (const source of catalog.sources) await prepare(source)
    return directories
  }
  // Use a bounded pool for independent sources so a slow download does not stop the rest.
  const submodules = new Set(catalog.sources.flatMap((source) => source.submodules.map(sourceKey)))
  const dependent = (source: CatalogSource) => source.submodules.length > 0 || submodules.has(sourceKey(source))
  const unique = [...sources.values()]
  const independent = unique.filter((source) => !dependent(source))
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (;;) {
        const source = independent.shift()
        if (!source) return
        await prepare(source)
      }
    }),
  )
  for (const source of unique.filter(dependent)) await prepare(source)
  return directories
}

function sourceKey(source: Source) {
  return `${source.repository}\0${source.commit}`
}

function relativePath(file: string) {
  return file
    .split("/")
    .every(
      (part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git" && !/[\\:\0]/.test(part),
    )
}

async function materializeLinks(checkout: string, commit: string, signal?: AbortSignal) {
  const tree = new TextDecoder().decode(await git(checkout, ["ls-tree", "-rz", commit], signal))
  const links = new Map<string, string>()
  for (const entry of tree.split("\0")) {
    if (!entry.startsWith("120000 ")) continue
    const file = entry.slice(entry.indexOf("\t") + 1)
    const target = new TextDecoder().decode(await git(checkout, ["show", `${commit}:${file}`], signal))
    const relative = path.posix.normalize(path.posix.join(path.posix.dirname(file), target))
    if (
      !target ||
      path.posix.isAbsolute(target) ||
      /[\\:\0]/.test(target) ||
      relative === ".." ||
      relative.startsWith("../") ||
      relative.split("/").some((part) => part.toLowerCase() === ".git")
    ) {
      throw new Error(`Resource link escapes its pinned source: ${file}`)
    }
    links.set(file, relative)
  }

  const visiting = new Set<string>()
  const completed = new Set<string>()
  async function materialize(file: string, target: string) {
    if (completed.has(file)) return
    if (visiting.has(file)) throw new Error(`Cyclic resource link: ${file}`)
    visiting.add(file)
    for (const [dependency, destination] of links) {
      if (target === dependency || target.startsWith(`${dependency}/`) || dependency.startsWith(`${target}/`)) {
        await materialize(dependency, destination)
      }
    }
    signal?.throwIfAborted()
    const output = path.join(checkout, file)
    await rm(output)
    await cp(path.join(checkout, target), output, { recursive: true, errorOnExist: true, force: false })
    visiting.delete(file)
    completed.add(file)
  }
  for (const [file, target] of links) await materialize(file, target)
}

async function git(cwd: string, args: readonly string[], signal?: AbortSignal) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")))
  const child = spawn(
    "git",
    [
      "-c",
      "core.longpaths=true",
      "-c",
      "core.autocrlf=false",
      "-c",
      "core.symlinks=false",
      "-c",
      "core.hooksPath=.git/no-hooks",
      "-C",
      cwd,
      ...args,
    ],
    {
      signal,
      env: {
        ...env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: path.join(cwd, ".git", "empty-global-config"),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  )
  const [exitCode, result, error] = await Promise.all([
    new Promise<number | null>((resolve, reject) => {
      child.once("error", reject)
      child.once("close", resolve)
    }),
    buffer(child.stdout),
    text(child.stderr),
  ])
  if (exitCode !== 0) throw new Error(error.trim() || `Git ${args[0]} exited with code ${exitCode}`)
  return result
}
