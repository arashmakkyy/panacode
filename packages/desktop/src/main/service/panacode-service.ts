import { ProductIdentity } from "@opencode/util/product-identity"

// The bundled CLI owns the channel port and any saved override. Only the source development sandbox overrides it.
export function desktopServiceArguments(isolated: boolean, windowsPackaged: boolean) {
  return [
    "serve",
    "--service",
    ...(isolated || windowsPackaged ? ["--hostname", "127.0.0.1"] : []),
    ...(isolated ? ["--port", String(ProductIdentity.isolatedDevPort)] : []),
  ]
}
