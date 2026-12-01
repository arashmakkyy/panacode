import { invokePanacodeCapability, readPanacodeCapability } from "@opencode/client"
import { createKeyed, createLatest, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import type { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Option, Schema } from "effect"
import { createSignal, createUniqueId, For, onCleanup, Show } from "solid-js"
import type definition from "./index"

type Capability = Awaited<ReturnType<typeof readPanacodeCapability>>

const errorSchema = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }))

export default function CatalogDialog(props: {
  session: MountedSession
  close: () => void
  manageConnections: () => void
}) {
  const ctx = usePlugin<typeof definition>()
  const client = () => props.session.server.client
  const location = () => ({ directory: props.session.directory })
  const queryID = createUniqueId()
  const siteID = createUniqueId()
  const [query, setQuery] = createSignal("")
  const [page, setPage] = createSignal<{ query: string; cursor?: string }>({ query: "" })
  const [selection, setSelection] = createSignal<string>()
  const [argumentsText, setArgumentsText] = createSignal("")
  const [usageOpen, setUsageOpen] = createSignal(false)
  const [generation, setGeneration] = createSignal(0)
  const [mutation, setMutation] = createSignal("")
  const [feedback, setFeedback] = createSignal("")
  const [failure, setFailure] = createSignal("")
  const lifecycle = new AbortController()
  const signal = AbortSignal.any([ctx.signal, lifecycle.signal])
  onCleanup(() => lifecycle.abort())

  const update = () => setGeneration((value) => value + 1)
  createKeyed(client, (api) => {
    const controller = new AbortController()
    onCleanup(() => controller.abort())

    const events = api.event.subscribe({
      types: ["panacode.capability.updated", "mcp.status.changed"],
      signal: controller.signal,
    })

    void (async () => {
      for await (const _ of events) update()
    })().catch(() => {
      if (!controller.signal.aborted) setFailure(ctx.t("error"))
    })
  })

  const listing = createLatest(
    () => ({ api: client(), page: page(), location: location(), generation: generation() }),
    async (request, signal) => {
      const catalog = request.api.experimental.panacode

      const [results, status] = await Promise.all([
        request.page.query
          ? catalog.search({ ...request.page, location: request.location, limit: 20 }, { signal })
          : catalog.list({ ...request.page, location: request.location, limit: 20 }, { signal }),
        catalog.status({ location: request.location }, { signal }),
      ])

      return { page: request.page, results: results.data, status: status.data }
    },
  )

  const detail = createLatest(
    () => {
      const id = selection()

      if (id) return { api: client(), id, location: location(), generation: generation() }
    },
    (request, signal) => readPanacodeCapability(request.api, { id: request.id, location: request.location }, signal),
  )

  const current = () => (detail.latest?.entry.id === selection() ? detail.latest : undefined)

  const siteSetup = createLatest(
    () => {
      if (current()?.connections.some((server) => server.setup === "datadog-site"))
        return { api: client(), location: location(), generation: generation() }
    },
    async (request, signal) =>
      (await request.api.experimental.panacode.datadogSetup({ location: request.location }, { signal })).data,
  )

  const ledger = createLatest(
    () => (usageOpen() ? { api: client(), sessionID: props.session.id, generation: generation() } : undefined),
    (request, signal) =>
      request.api.experimental.panacode.automationBudget({ sessionID: request.sessionID }, { signal }),
  )

  const results = () => {
    const previous = listing.latest
    const requested = page()

    if (previous?.page.query === requested.query && previous.page.cursor === requested.cursor) return previous.results
  }

  const operation = <Result,>(run: () => Promise<Result>, completed: string, close?: boolean) => {
    if (signal.aborted || mutation()) return
    setFailure("")
    setFeedback("")
    setMutation(ctx.t("state.updating"))
    void run()
      .then(() => {
        if (signal.aborted) return

        if (close) return props.close()
        setFeedback(completed)
        update()
      })
      .catch((error) => {
        if (!signal.aborted) setFailure(problem(error))
      })
      .finally(() => {
        if (!signal.aborted) setMutation("")
      })
  }

  const problem = (error: Parameters<typeof errorSchema>[0]) =>
    Option.getOrUndefined(errorSchema(error))?.message ?? ctx.t("error")

  const status = (entry: PanacodeCapability.Entry) => {
    if (entry.enabled) return ctx.t("state.enabled")

    if (entry.prepared) return ctx.t("state.prepared")

    return ctx.t("state.catalog")
  }

  const connection = (server: Capability["connections"][number], enabled: boolean) => {
    const state = server.connection?.status.status

    if (state === "needs_auth") return ctx.t("setup.account")

    if (state === "connected") return ctx.t("setup.connected")

    if (state === "failed") return ctx.t("setup.failed")

    if (server.setup === "settings") return ctx.t("setup.settings")

    if (state === "disabled") return ctx.t("setup.disabled")

    return enabled ? ctx.t("setup.waiting") : ctx.t("setup.enable")
  }

  const invoke = (id: string, command?: string) =>
    operation(
      () =>
        invokePanacodeCapability(
          client(),
          { id, sessionID: props.session.id, command, text: command ? argumentsText() : undefined },
          signal,
        ),
      "",
      true,
    )

  const prepare = (id?: string) =>
    operation(
      () => client().experimental.panacode.prepare({ id, location: location() }, { signal }),
      ctx.t("prepare.done"),
    )

  const error = () => listing.error ?? detail.error ?? siteSetup.error ?? ledger.error
  const errorText = () => failure() || (error() ? problem(error()) : "")

  return (
    <Dialog size="large">
      <DialogHeader>
        <DialogTitle>{ctx.t("title")}</DialogTitle>
      </DialogHeader>
      <DialogBody class="flex min-h-0 flex-col gap-3 overflow-y-auto">
        <form
          class="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            setPage({ query: query().trim() })
            setSelection(undefined)
          }}
        >
          <div class="flex min-w-48 flex-1 flex-col gap-1">
            <label for={queryID} class="text-12-medium">
              {ctx.t("search.label")}
            </label>
            <input
              id={queryID}
              dir="auto"
              type="search"
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
              class="w-full rounded-md border border-v2-border-border-base bg-surface-base px-2 py-1.5 text-13-regular"
            />
          </div>
          <Button type="submit" variant="submit">
            {ctx.t("search.run")}
          </Button>
        </form>
        <div class="flex flex-wrap items-center gap-2">
          <Button variant="outline" disabled={!!mutation()} onClick={() => prepare()}>
            {ctx.t("prepare.all")}
          </Button>
          <Button
            variant="outline"
            disabled={!!mutation()}
            onClick={() =>
              operation(
                () => client().experimental.panacode.rollback({ location: location() }, { signal }),
                ctx.t("rollback.done"),
              )
            }
          >
            {ctx.t("rollback")}
          </Button>
          <Button variant="outline" aria-expanded={usageOpen()} onClick={() => setUsageOpen((value) => !value)}>
            {ctx.t("usage")}
          </Button>
        </div>
        <Show when={listing.latest?.status.activeRelease}>
          {(release) => (
            <p class="break-all text-12-regular text-v2-text-text-muted">
              {ctx.t("source.release")} <code>{release()}</code>
            </p>
          )}
        </Show>
        <Show when={usageOpen()}>
          <Show when={ledger.latest} fallback={<p>{ctx.t("state.loading")}</p>}>
            {(budget) => (
              <dl class="grid grid-cols-2 gap-1 text-12-regular">
                <dt>{ctx.t("usage.calls")}</dt>
                <dd>{budget().spent.calls}</dd>
                <dt>{ctx.t("usage.tokens")}</dt>
                <dd>{budget().spent.tokens}</dd>
                <dt>{ctx.t("usage.usd")}</dt>
                <dd>{budget().spent.usd}</dd>
              </dl>
            )}
          </Show>
        </Show>
        <Show when={mutation() || feedback()}>
          {(message) => (
            <p role="status" class="text-12-regular">
              {message()}
            </p>
          )}
        </Show>
        <Show when={errorText()}>
          {(message) => (
            <div role="alert" class="flex flex-wrap items-center gap-2 text-12-regular">
              <span>{message()}</span>
              <Button
                variant="outline"
                onClick={() => {
                  setFailure("")
                  update()
                }}
              >
                {ctx.t("retry")}
              </Button>
            </div>
          )}
        </Show>
        <div class="grid min-w-0 gap-4 md:grid-cols-2">
          <div class="flex min-w-0 flex-col gap-1">
            <Show when={listing.loading}>
              <p role="status" class="text-12-regular">
                {ctx.t("state.loading")}
              </p>
            </Show>
            <For
              each={results()?.entries}
              fallback={!listing.loading && !listing.error ? <p>{ctx.t("search.empty")}</p> : undefined}
            >
              {(entry) => (
                <button
                  type="button"
                  aria-pressed={entry.id === selection()}
                  dir="auto"
                  class="flex w-full flex-col gap-1 rounded-md border border-v2-border-border-base px-2 py-1.5 text-start"
                  onClick={() => {
                    setSelection(entry.id)
                    setArgumentsText("")
                    setFailure("")
                  }}
                >
                  <span class="text-13-medium">
                    {entry.name} · {status(entry)}
                  </span>
                  <code dir="ltr" class="break-all text-11-regular text-v2-text-text-muted">
                    {entry.path}
                  </code>
                </button>
              )}
            </For>
            <div class="flex gap-1">
              <Show when={page().cursor}>
                <Button variant="outline" onClick={() => setPage({ query: page().query })}>
                  {ctx.t("page.first")}
                </Button>
              </Show>
              <Show when={results()?.nextCursor}>
                {(cursor) => (
                  <Button variant="outline" onClick={() => setPage({ query: page().query, cursor: cursor() })}>
                    {ctx.t("page.next")}
                  </Button>
                )}
              </Show>
            </div>
          </div>
          <Show when={current()}>
            {(view) => (
              <section aria-label={view().entry.name} class="flex min-w-0 flex-col gap-2 text-12-regular">
                <h3 dir="auto" class="text-14-medium">
                  {view().entry.name}
                </h3>
                <p>{status(view().entry)}</p>
                <code dir="ltr" class="break-all">
                  {view().entry.id}
                </code>
                <code dir="ltr" class="break-all">
                  {view().entry.source.repository}
                </code>
                <code dir="ltr" class="break-all">
                  {view().entry.source.commit}
                </code>
                <code dir="ltr" class="break-all">
                  {view().entry.path}
                </code>
                <Show when={view().entry.description}>{(text) => <p dir="auto">{text()}</p>}</Show>
                <div class="flex flex-wrap gap-1">
                  <Show
                    when={view().entry.prepared}
                    fallback={
                      <Button disabled={!!mutation()} variant="outline" onClick={() => prepare(view().entry.id)}>
                        {ctx.t("prepare.one")}
                      </Button>
                    }
                  >
                    <Button
                      disabled={!!mutation()}
                      variant="outline"
                      onClick={() => {
                        const action = view().entry.enabled ? "disable" : "enable"
                        operation(
                          () =>
                            client().experimental.panacode[action](
                              { id: view().entry.id, location: location() },
                              { signal },
                            ),
                          ctx.t("state.saved"),
                        )
                      }}
                    >
                      {view().entry.enabled ? ctx.t("disable") : ctx.t("enable")}
                    </Button>
                  </Show>
                  <Show
                    when={view().entry.enabled && view().entry.kind === "skill" && view().entry.userInvocable !== false}
                  >
                    <Button disabled={!!mutation()} variant="submit" onClick={() => invoke(view().entry.id)}>
                      {ctx.t("run")}
                    </Button>
                  </Show>
                </div>
                <Show when={view().entry.enabled && view().entry.plugin?.commands.length}>
                  <label class="flex flex-col gap-1">
                    {ctx.t("run.arguments")}
                    <input
                      dir="auto"
                      value={argumentsText()}
                      onInput={(event) => setArgumentsText(event.currentTarget.value)}
                      class="rounded-md border border-v2-border-border-base bg-surface-base px-2 py-1.5"
                    />
                  </label>
                  <For each={view().entry.plugin?.commands}>
                    {(command) => (
                      <Button
                        disabled={!!mutation()}
                        variant="outline"
                        onClick={() => invoke(view().entry.id, command.name)}
                      >
                        {command.name}
                      </Button>
                    )}
                  </For>
                </Show>
                <For each={view().connections}>
                  {(server) => (
                    <p>
                      {server.name} · {connection(server, view().entry.enabled)}
                    </p>
                  )}
                </For>
                <Show
                  when={view().connections.some(
                    (server) => server.setup === "settings" || server.connection?.status.status === "needs_auth",
                  )}
                >
                  <Button variant="outline" onClick={props.manageConnections}>
                    {ctx.t("setup.manage")}
                  </Button>
                </Show>
                <Show when={view().connections.some((server) => server.setup === "datadog-site") && siteSetup.latest}>
                  {(setup) => (
                    <div class="flex flex-col gap-1">
                      <label for={siteID}>{ctx.t("setup.site")}</label>
                      <select
                        id={siteID}
                        value={setup().site ?? setup().defaultSite}
                        disabled={!!mutation()}
                        onChange={(event) => {
                          const selected = setup().sites.find((site) => site.value === event.currentTarget.value)

                          if (!selected) return
                          operation(
                            () =>
                              client().experimental.panacode.setDatadogSite(
                                { location: location(), site: selected.value },
                                { signal },
                              ),
                            ctx.t("state.saved"),
                          )
                        }}
                        class="rounded-md border border-v2-border-border-base bg-surface-base px-2 py-1.5"
                      >
                        <For each={setup().sites}>{(site) => <option value={site.value}>{site.label}</option>}</For>
                      </select>
                    </div>
                  )}
                </Show>
              </section>
            )}
          </Show>
        </div>
      </DialogBody>
    </Dialog>
  )
}
