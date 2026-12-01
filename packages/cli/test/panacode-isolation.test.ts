import { expect, test } from "bun:test"
import { Effect } from "effect"
import { manualUpdates } from "../src/panacode/manual-updates"
import { cleanShellConfig } from "../src/panacode/shell-path"
import { UpgradeError } from "../src/services/updater"

test("uninstall preserves OpenCode and user-authored compound PATH entries", () => {
  const keep =
    "# opencode\nexport PATH=/home/user/.opencode/bin:$PATH\nexport PATH=/home/user/.panacode/bin:/opt/bin:$PATH\n"
  expect(
    cleanShellConfig(keep + "# panacode\nexport PATH=/home/user/.panacode/bin:$PATH\n", "/home/user/.panacode/bin"),
  ).toBe(keep)
  expect(cleanShellConfig("fish_add_path /home/user/.panacode/bin\n" + keep, "/home/user/.panacode/bin")).toBe(keep)
})

test("automatic checks, explicit upgrades and apply use only the Panacode distribution policy", async () => {
  const service = manualUpdates({ method: () => Effect.succeed("curl"), removal: () => undefined }, UpgradeError)
  expect(await Effect.runPromise(service.run())).toBeUndefined()
  expect(await Effect.runPromise(service.check())).toMatchObject({
    type: "unavailable",
    message: expect.stringContaining("arashmakkyy/panacode/releases"),
  })
  for (const action of [
    service.apply("latest"),
    service.upgrade("brew", "latest"),
    Effect.asVoid(service.latest("npm")),
  ]) {
    expect(await Effect.runPromise(Effect.flip(action))).toBeInstanceOf(UpgradeError)
  }
})
