export * as CapabilitySearch from "./capability-search.js"

import { createTextSearch, normalizeSearchText } from "@opencode/codemode"

const aliases = new Map([
  ["احراز هویت", "authentication login"],
  ["ثبت نام", "signup registration"],
  ["ورود", "login signin authentication"],
  ["رمز عبور", "password"],
  ["مجوز", "permissions authorization"],
  ["امنیت", "security"],
  ["پایگاه داده", "database"],
  ["ذخیره سازی", "storage"],
  ["استقرار", "deploy deployment"],
  ["توسعه", "development"],
  ["مستندات", "documentation"],
  ["جستجو", "search"],
  ["جست وجو", "search"],
  ["تحقیق", "research"],
  ["هشدار", "alert monitoring notification"],
  ["پایش", "monitoring observability"],
  ["نظارت", "monitoring observability"],
  ["گزارش خطا", "error reporting"],
  ["اشکال زدایی", "debug debugger"],
  ["آزمون", "test testing"],
  ["مرورگر", "browser"],
  ["خودکارسازی", "automation"],
  ["وب خزش", "crawl scraping"],
  ["خزش", "crawl scraping"],
  ["رزرو", "booking scheduling"],
  ["تقویم", "calendar schedule"],
  ["پرداخت", "payment checkout"],
  ["صورتحساب", "billing invoice"],
  ["اشتراک", "subscription"],
  ["تصویر", "image"],
  ["ویدیو", "video"],
  ["ویدئو", "video"],
  ["تبدیل", "convert transform"],
  ["طراحی", "design"],
  ["رابط کاربری", "UI interface"],
  ["دسترس پذیری", "accessibility"],
  ["مهاجرت", "migration"],
  ["تحلیل", "analytics"],
  ["پشتیبان گیری", "backup"],
  ["پیامک", "sms"],
  ["زمان بندی", "schedule scheduling"],
  ["تلفن", "phone"],
  ["کیف پول", "wallet"],
  ["بازبینی کد", "code review"],
  ["درخواست ادغام", "pull request"],
  ["ری اکت", "react"],
  ["ریاکت", "react"],
  ["ریکت", "react"],
])

const normalize = (value: string) => normalizeSearchText(value).toLowerCase()

export function taskText(input: string) {
  const query = normalize(input)
  const translations = [...aliases].flatMap(([term, english]) => (query.includes(term) ? english.split(" ") : []))
  return [query, ...new Set(translations)].join(" ")
}

export function make<Entry extends { id: string; name: string; description?: string }>(
  entries: readonly Entry[],
  tags?: (entry: Entry) => readonly string[],
) {
  const rank = createTextSearch(entries, (entry) => ({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    tags: tags?.(entry),
  }))
  const ids = new Map(entries.map((entry) => [normalize(entry.id), entry]))
  const names = Map.groupBy(entries, (entry) => normalize(entry.name))
  return (input: string) => {
    const query = normalize(input)
    if (!query) return entries
    const exact = ids.get(query)
    if (exact) return [exact]
    const options = names.get(query)
    if (options) return options
    return rank(taskText(query))
  }
}
