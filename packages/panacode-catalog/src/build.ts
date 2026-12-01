import path from "node:path"

export interface CatalogSkill {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly repository: string
  readonly commit: string
  readonly path: string
  readonly sha256: string
  readonly blob: string
  readonly bytes: number
  readonly resourceRoot: string
  readonly plugins: readonly string[]
  readonly indexedPlugins: readonly string[]
  readonly runtimePlugins: readonly string[]
  readonly disableModelInvocation: boolean
  readonly userInvocable: boolean
}

export interface Catalog {
  readonly version: 1
  readonly sources: ReadonlyArray<{
    readonly repository: string
    readonly commit: string
    readonly submodules: ReadonlyArray<{ readonly repository: string; readonly commit: string; readonly path: string }>
  }>
  readonly plugins: ReadonlyArray<{
    readonly name: string
    readonly repository: string
    readonly commit: string
    readonly root: string
    readonly version?: string
    readonly components: Readonly<Record<string, unknown>>
  }>
  readonly skills: readonly CatalogSkill[]
  readonly promptEvidence: {
    readonly core: ReadonlyArray<{
      readonly group: string
      readonly name: string
      readonly path: string
      readonly role: string
      readonly line?: number
    }>
    readonly callsites: ReadonlyArray<{ readonly path: string; readonly line: number }>
    readonly plugins: ReadonlyArray<{ readonly plugin: string; readonly path: string; readonly kind: string }>
  }
  readonly behaviorCases: ReadonlyArray<{
    readonly id: string
    readonly stage: number
    readonly entry: string
    readonly anchors: readonly string[]
    readonly trigger: string
    readonly input: string
    readonly expected: string
    readonly failure: string
  }>
}

export async function buildCatalog(sourceRoot: string, options?: { fetch?: boolean }): Promise<Catalog> {
  const args = ["python", path.resolve(import.meta.dir, "extract.py"), path.resolve(sourceRoot)]
  if (options?.fetch) args.push("--fetch")
  const child = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, PYTHONUTF8: "1" },
  })
  const [status, output, errors] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (status !== 0) throw new Error(errors.trim() || `Catalog extractor exited with status ${status}`)
  // The bundled extractor is the only producer of this build-time data.
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
  return JSON.parse(output) as Catalog
}

if (import.meta.main) {
  const [sourceRoot, output, ...flags] = process.argv.slice(2)
  if (!sourceRoot || !output) throw new Error("Pass the pinned source root and the output JSON path")
  const unknown = flags.find((flag) => flag !== "--fetch" && flag !== "--runtime")
  if (unknown) throw new Error(`Unknown catalog build option ${unknown}`)
  const catalog = await buildCatalog(sourceRoot, { fetch: flags.includes("--fetch") })
  const data = flags.includes("--runtime")
    ? { version: catalog.version, sources: catalog.sources, plugins: catalog.plugins, skills: catalog.skills }
    : catalog
  await Bun.write(output, JSON.stringify(data, null, 2) + "\n")
}
