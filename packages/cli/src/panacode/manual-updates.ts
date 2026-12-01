import { ProductIdentity } from "@opencode/util/product-identity"
import { Effect } from "effect"
import type { Interface, UpgradeError } from "../services/updater"

// Panacode distributes manual releases. Keep upstream's update transport disconnected until a fork-owned feed exists.
export function manualUpdates(installer: Pick<Interface, "method" | "removal">, error: typeof UpgradeError): Interface {
  const message = `Download a Panacode release from ${ProductIdentity.releases}`
  const manual = () =>
    new error({ title: "Panacode updates", detail: message, retry: "Install the downloaded release." })
  return {
    method: installer.method,
    removal: installer.removal,
    managed: () => Effect.succeed(manual()),
    run: () => Effect.succeed(undefined),
    check: () => Effect.succeed({ type: "unavailable", message }),
    latest: () => Effect.fail(manual()),
    apply: () => Effect.fail(manual()),
    upgrade: () => Effect.fail(manual()),
  }
}
