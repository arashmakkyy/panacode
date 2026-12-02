import { expect, test } from "bun:test"
import { CapabilitySearch } from "@opencode/core/panacode/capability-search"
import { inventory } from "@panacode/catalog/inventory"
import { catalog, guide } from "../src/panacode/skill-matching"

const rank = CapabilitySearch.make(inventory.skills, (skill) => skill.plugins)
const pageSize = 50
const internal = catalog(inventory.skills)
const react = "grok-e4d98ade58ada664f00edcd4"

test("suggests the published React skill from the original mixed-language request and preserves its activation criteria", () => {
  const task = "یه وب اپ میخوام که دوستان میرن بیرون کافه و اینا بیان دنگاشونو حساب کنن و معلوم شه کی چقدر به کی باید بده + هرچی فیچر دیگه نیازه.\nreact میخوام باشه کامل بزنش"
  const results = internal.suggest(task, [])
  expect(results[0]?.entry.id).toBe(react)
  expect(results.filter((match) => /react-best-practices/.test(match.entry.name))).toHaveLength(1)
  expect(guide(results.slice(0, 3))).toContain("Use when writing, reviewing, or refactoring React components")
  expect(internal.suggest("ری‌اکت میخوام", [])[0]?.entry.id).toBe(react)
  expect(internal.suggest(`${"x".repeat(9000)} React`, [])[0]?.entry.id).toBe(react)
})

test("recommends from file evidence and leaves unrelated or explicitly excluded skills out", () => {
  expect(internal.suggest("Fix the dashboard", [])).toEqual([])
  expect(internal.suggest("Fix the dashboard", [{ path: "src/components/Entry.tsx", imports: new Set(["react"]) }])[0]?.entry.id).toBe(react)
  expect(internal.suggest("Use Vue instead of React", [{ path: "src/components/Entry.tsx", imports: new Set(["vue"]) }])
    .map((item) => item.entry.id)).not.toContain(react)
  expect(internal.suggest("Fix the dashboard", [{ path: "src/components/Entry.tsx", imports: new Set(["solid-js"]) }])
    .map((item) => item.entry.id)).not.toContain(react)
  expect(internal.suggest("سلام", [])).toEqual([])
})

test("uses the registered Grok copy to represent identical Stripe skills", () => {
  const copies = inventory.skills.filter((entry) => entry.name === "stripe-apps")
  expect(copies).toHaveLength(7)
  expect(new Set(copies.map((entry) => entry.sha256)).size).toBe(1)
  const selected = internal.representatives.filter((entry) => entry.name === "stripe-apps")
  expect(selected).toHaveLength(1)
  expect(selected[0]?.indexedPlugins).toEqual(["stripe"])
})

test("finds every pinned ID and ranks a source-derived task description for each skill", async () => {
  const records = inventory.skills.map((skill) => {
    const query = skill.description.slice(0, 512)
    const matches = rank(query)
    const position = matches.findIndex((match) => match.id === skill.id)
    return {
      id: skill.id,
      query,
      expected: skill.id,
      exact: rank(skill.id).map((match) => match.id),
      rank: position < 0 ? null : position + 1,
      firstPage: position >= 0 && position < pageSize,
    }
  })
  const curated = [
    { query: "ساخت هشدار و مدیریت اعلان‌ها", expected: "axiom-alerting" },
    { query: "ساخت هشدار و مديريت اعلان‌ها", expected: "axiom-alerting" },
    { query: "استقرار پایگاه‌داده", expected: "netlify-database" },
    { query: "استقرار پايگاه‌داده", expected: "netlify-database" },
    { query: "صورتحساب و اشتراک", expected: "clerk-billing" },
    { query: "خودکارسازی کارها در مرورگر", expected: "browser-use" },
    { query: "automation tasks in a browser", expected: "browser-use" },
  ].map((entry) => {
    const position = rank(entry.query).findIndex((match) => match.name === entry.expected)
    return { ...entry, rank: position < 0 ? null : position + 1, firstPage: position >= 0 && position < pageSize }
  })
  const destination = process.env.PANACODE_GROK_SEARCH_REPORT
  if (destination) {
    await Bun.write(destination, JSON.stringify({ pageSize, records, curated }, null, 2) + "\n")
  }
  expect(records).toHaveLength(713)
  expect(records.filter((entry) => entry.exact.length !== 1 || entry.exact[0] !== entry.id)).toEqual([])
  expect(records.filter((entry) => !entry.firstPage)).toEqual([])
  expect(curated.filter((entry) => !entry.firstPage)).toEqual([])
  expect(rank("browser-use").map((skill) => skill.id)).toEqual(
    inventory.skills.filter((skill) => skill.name === "browser-use").map((skill) => skill.id),
  )
  expect(rank("ناموجودترینمهارت").length).toBe(0)
})
