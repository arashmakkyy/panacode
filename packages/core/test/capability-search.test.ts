import { expect, test } from "bun:test"
import { CapabilitySearch } from "@opencode/core/panacode/capability-search"
import { inventory } from "@panacode/catalog/inventory"

const rank = CapabilitySearch.make(inventory.skills, (skill) => skill.plugins)
const pageSize = 50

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
