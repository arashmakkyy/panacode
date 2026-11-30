import { Command, type Plugin } from "@opencode/plugin/gui"
import { onIdle } from "@opencode/plugin/gui/builtin"
import { lazy, onCleanup, Suspense } from "solid-js"
import type definition from "./index"

const setup: Plugin.Setup<typeof definition> = (ctx) => {
  const Catalog = lazy(() => import("./dialog"))
  onCleanup(onIdle(() => void Catalog.preload()))
  ctx.add(
    Command,
    (): Command => ({
      id: "open",
      title: ctx.t("title"),
      group: ctx.t("command.group"),
      section: "session",
      enabled: ctx.sessions.current() !== undefined,
      slash: { name: "capabilities" },
      run: () => {
        const session = ctx.sessions.current()

        if (!session) return
        ctx.dialogs.open((dialog) => (
          <Suspense>
            <Catalog
              session={session}
              close={dialog.close}
              manageConnections={() => {
                dialog.close()
                ctx.layout.settings("extensions")
              }}
            />
          </Suspense>
        ))
      },
    }),
  )
}

export default setup
