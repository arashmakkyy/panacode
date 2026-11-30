import data from "../runtime-catalog.json" with { type: "json" }
import type { Catalog } from "./build.js"

export type RuntimeCatalog = Pick<Catalog, "version" | "sources" | "plugins" | "skills">

export const inventory: RuntimeCatalog = {
  version: 1,
  sources: data.sources,
  plugins: data.plugins,
  skills: data.skills,
}
