import { Command, createLatest, usePlugin, type MountedSession, type Plugin } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Schema } from "effect"
import { createSignal, Show } from "solid-js"
import type definition from "./index"

const isUnavailable = Schema.is(Schema.Struct({ _tag: Schema.Literal("PanacodeCapabilityNotFound") }))

function AutomationUsage(props: { session: MountedSession }) {
  const ctx = usePlugin<typeof definition>()
  const [attempt, retry] = createSignal(0)
  const usage = createLatest(
    () => ({ session: props.session, attempt: attempt() }),
    (request, signal) =>
      request.session.server.client.experimental.panacode.automationBudget({ sessionID: request.session.id }, { signal }),
  )
  const unavailable = () => isUnavailable(usage.error)

  return (
    <Dialog>
      <DialogHeader>
        <DialogTitle>{ctx.t("title")}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <Show when={usage.loading}>
          <p role="status">{ctx.t("loading")}</p>
        </Show>
        <Show when={usage.error}>
          <div class="flex items-center justify-between gap-3">
            <p role="alert">{ctx.t(unavailable() ? "unavailable" : "failed")}</p>
            <Show when={!unavailable()}>
              <Button
                size="small"
                variant="ghost"
                onClick={(event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
                  // Starting the request removes the retry button. Keep keyboard focus in the dialog.
                  event.currentTarget.closest<HTMLElement>("[role=dialog]")?.focus({ preventScroll: true })
                  retry((value) => value + 1)
                }}
              >
                {ctx.t("retry")}
              </Button>
            </Show>
          </div>
        </Show>
        <Show when={usage.latest?.spent}>
          {(spent) => (
            <dl class="grid grid-cols-2 gap-2 text-13-regular">
              <dt>{ctx.t("calls")}</dt>
              <dd>{spent().calls}</dd>
              <dt>{ctx.t("tokens")}</dt>
              <dd>{spent().tokens}</dd>
              <dt>{ctx.t("usd")}</dt>
              <dd>{spent().usd}</dd>
            </dl>
          )}
        </Show>
      </DialogBody>
    </Dialog>
  )
}

const setup: Plugin.Setup<typeof definition> = (ctx) => {
  ctx.add(
    Command,
    (): Command => ({
      id: "open",
      title: ctx.t("title"),
      group: ctx.t("session"),
      section: "session",
      enabled: ctx.sessions.current() !== undefined,
      run: () => {
        const session = ctx.sessions.current()
        if (session) ctx.dialogs.open(() => <AutomationUsage session={session} />)
      },
    }),
  )
}

export default setup
