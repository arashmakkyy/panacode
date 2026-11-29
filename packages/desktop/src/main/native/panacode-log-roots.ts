import { ProductIdentity } from "@opencode/util/product-identity"

export function debugServerLogRoots(
  join: (...parts: string[]) => string,
  home: string,
  userData: string,
  xdgData?: string,
) {
  const data = xdgData || join(home, ".local", "share")

  return [...new Set([data, userData].map((base) => join(base, ProductIdentity.slug, "log")))]
}
