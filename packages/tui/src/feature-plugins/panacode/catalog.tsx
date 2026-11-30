import { invokePanacodeCapability, readPanacodeCapability } from "@opencode/client"
import type { PanacodeCapability } from "@opencode/schema/panacode-capability"
import { createResource, createSignal, Match, onCleanup, Show, Switch } from "solid-js"
import { DialogIntegration } from "../../component/dialog-integration"
import { useClient } from "../../context/client"
import { useTheme } from "../../context/theme"
import { useDialog } from "../../ui/dialog"
import { DialogPrompt } from "../../ui/dialog-prompt"
import { DialogSelect, type DialogSelectOption, type DialogSelectRef } from "../../ui/dialog-select"
import { useToast } from "../../ui/toast"
import { errorMessage } from "../../util/error"
import { DialogAutomationBudget } from "./automation-budget"

type Choice =
  | { action: "select"; id: string }
  | { action: "prepare"; id?: string }
  | { action: "enable" | "disable" | "run"; id: string; command?: string }
  | { action: "page"; cursor?: string }
  | { action: "connect"; integrationID: string }
  | { action: "search" | "back" | "rollback" | "usage" | "site" | "retry" }

type Form = { type: "search" | "site" } | { type: "command"; id: string; name: string }
const title = "Panacode capabilities"

function entryStatus(entry: PanacodeCapability.Entry) {
  if (entry.enabled) return "Enabled"
  if (entry.prepared) return "Prepared"
  return "In catalog"
}

export function DialogPanacodeCatalog(props: { sessionID: string; selectedID?: string }) {
  const client = useClient()
  const dialog = useDialog()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const [selected, setSelected] = createSignal(props.selectedID)
  const [paging, setPaging] = createSignal<{ query: string; cursor?: string }>({ query: "" })
  const [form, setForm] = createSignal<Form>()
  const [busy, setBusy] = createSignal<string>()
  const controller = new AbortController()
  const options = { signal: controller.signal }
  let list: DialogSelectRef<Choice> | undefined
  const catalog = () => client.api.experimental.panacode
  const [session, { refetch: refreshSession }] = createResource(() =>
    client.api.session
      .get({ sessionID: props.sessionID }, options)
      .then((data) => ({ location: data.location }))
      .catch((error: unknown) => ({ error: errorMessage(error) })),
  )
  const location = () => {
    const data = session.latest
    if (data && "location" in data) return data.location
  }
  const [page, { refetch: refreshPage }] = createResource(
    () => {
      const place = location()
      if (place) return { ...paging(), location: place, limit: 20 }
    },
    (request) =>
      (request.query ? catalog().search(request, options) : catalog().list(request, options))
        .then((data) => ({ page: data.data, query: request.query }))
        .catch((error: unknown) => ({ error: errorMessage(error) })),
  )
  const [details, { refetch: refreshDetails }] = createResource(
    () => {
      const place = location()
      const id = selected()
      if (place && id) return { location: place, id }
    },
    (request) =>
      readPanacodeCapability(client.api, request, controller.signal)
        .then((data) => ({ details: data }))
        .catch((error: unknown) => ({ error: errorMessage(error) })),
  )
  const [sites, { refetch: refreshSites }] = createResource(
    () => form()?.type === "site" && location(),
    (place) =>
      catalog()
        .datadogSetup({ location: place }, options)
        .then((data) => ({ setup: data.data }))
        .catch((error: unknown) => ({ error: errorMessage(error) })),
  )
  const refresh = () => {
    void refreshPage()
    void refreshDetails()
  }
  onCleanup(() => controller.abort())
  onCleanup(client.event.on("server.connected", () => void refreshSession()))
  onCleanup(client.event.on("panacode.capability.updated", refresh))
  onCleanup(client.event.on("mcp.status.changed", () => void refreshDetails()))

  const current = () => {
    const result = details.latest
    if (result && "details" in result && result.details.entry.id === selected()) return result.details
  }
  const error = () => {
    const result = selected() ? details.latest : page.latest
    const placement = session.latest
    if (placement && "error" in placement) return placement.error
    return result && "error" in result ? result.error : undefined
  }
  const choices = (): DialogSelectOption<Choice>[] => {
    if (error()) return [{ title: "Retry", value: { action: "retry" } }]
    if (!location()) return []
    const data = current()
    if (data) {
      const entry = data.entry
      return [
        { title: "Back to catalog", value: { action: "back" } },
        ...(!entry.prepared
          ? [{ title: "Prepare capability", value: { action: "prepare", id: entry.id } } as const]
          : []),
        ...(entry.prepared
          ? [
              {
                title: entry.enabled ? "Disable capability" : "Enable capability",
                value: { action: entry.enabled ? "disable" : "enable", id: entry.id },
              } as const,
            ]
          : []),
        ...(entry.enabled && entry.kind === "skill" && entry.userInvocable !== false
          ? [{ title: "Run skill in this Session", value: { action: "run", id: entry.id } } as const]
          : []),
        ...(entry.enabled
          ? (entry.plugin?.commands ?? []).map((command) => ({
              title: command.name,
              description: command.description,
              value: { action: "run", id: entry.id, command: command.name } as const,
            }))
          : []),
        ...data.connections.flatMap((server) => {
          const actions: DialogSelectOption<Choice>[] = []
          if (server.setup === "datadog-site") actions.push({ title: "Choose Datadog site", value: { action: "site" } })
          if (server.connection?.status.status === "needs_auth" && server.connection.integrationID) {
            actions.push({
              title: "Connect " + server.name,
              value: { action: "connect", integrationID: server.connection.integrationID },
            })
          }
          return actions
        }),
      ]
    }
    if (selected()) return [{ title: "Back to catalog", value: { action: "back" } }]
    const result = page.latest
    const rows = result && "page" in result ? result.page : undefined
    return [
      { title: "Search catalog", value: { action: "search" } },
      { title: "Prepare all sources", value: { action: "prepare" } },
      { title: "Roll back catalog", value: { action: "rollback" } },
      { title: "Automation usage", value: { action: "usage" } },
      ...(rows?.entries ?? []).map((entry) => ({
        title: entry.name,
        description: entry.path,
        footer: entryStatus(entry),
        searchText: [entry.id, entry.source.repository, entry.path].join(" "),
        value: { action: "select", id: entry.id } as const,
      })),
      ...(paging().cursor ? [{ title: "First page", value: { action: "page" } } as const] : []),
      ...(rows?.nextCursor
        ? [{ title: "Next page", value: { action: "page", cursor: rows.nextCursor } } as const]
        : []),
    ]
  }

  const mutate = (label: string, execute: () => Promise<unknown>, close?: boolean) => {
    if (busy()) return
    setBusy(label)
    void execute()
      .then(() => {
        if (controller.signal.aborted) return
        if (close) return dialog.clear()
        setForm(undefined)
        list?.setFilter("")
        refresh()
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) toast.error(error)
      })
      .finally(() => setBusy(undefined))
  }
  const invoke = (id: string, command?: string, text?: string) =>
    mutate(
      "Adding capability to the Session…",
      () => invokePanacodeCapability(client.api, { sessionID: props.sessionID, id, command, text }, controller.signal),
      true,
    )
  const choose = (choice: Choice) => {
    if (busy()) return
    if (choice.action === "retry") {
      void refreshSession()
      refresh()
      return
    }
    if (choice.action === "back") return setSelected(undefined)
    if (choice.action === "select") {
      list?.setFilter("")
      return setSelected(choice.id)
    }
    if (choice.action === "page") return setPaging({ ...paging(), cursor: choice.cursor })
    if (choice.action === "search" || choice.action === "site") return setForm({ type: choice.action })
    if (choice.action === "usage") return dialog.replace(() => <DialogAutomationBudget sessionID={props.sessionID} />)
    if (choice.action === "connect") {
      const id = selected()
      return dialog.replace(() => (
        <DialogIntegration
          integrationID={choice.integrationID}
          autoConnect
          onConnected={() => {
            dialog.replace(() => <DialogPanacodeCatalog sessionID={props.sessionID} selectedID={id} />)
          }}
        />
      ))
    }
    if (choice.action === "run") {
      if (choice.command) return setForm({ type: "command", id: choice.id, name: choice.command })
      return invoke(choice.id)
    }
    const place = location()
    if (!place) return
    if (choice.action === "prepare")
      return mutate("Preparing pinned sources…", () => catalog().prepare({ location: place, id: choice.id }, options))
    if (choice.action === "rollback")
      return mutate("Restoring the previous release…", () => catalog().rollback({ location: place }, options))
    if (choice.action === "enable" || choice.action === "disable") {
      const action = choice.action
      return mutate("Updating capability…", () => catalog()[action]({ location: place, id: choice.id }, options))
    }
  }
  const info = () => {
    const data = current()
    if (!data) return busy() ?? error() ?? (page.loading || details.loading ? "Loading catalog…" : paging().query)
    const state = (server: (typeof data.connections)[number]) => {
      const phase = server.connection?.status.status
      if (phase === "needs_auth") return "Sign-in required"
      if (phase === "connected") return "Connected"
      if (phase === "failed") return "Connection failed"
      if (server.setup === "datadog-site") return "Datadog site setup"
      if (server.setup === "settings") return "Configuration required"
      if (phase === "disabled") return "Disabled"
      return data.entry.enabled ? "Waiting for connection" : "Enable to connect"
    }
    return [
      busy() ?? entryStatus(data.entry),
      data.entry.source.repository + " @ " + data.entry.source.commit,
      data.entry.path,
      ...data.connections.map((server) => server.name + " · " + state(server)),
    ].join("\n")
  }
  const command = () => {
    const active = form()
    if (active?.type === "command") return active
  }
  const siteSetup = () => {
    const result = sites.latest
    if (result && "setup" in result) return result.setup
  }

  return (
    <Switch
      fallback={
        <DialogSelect
          ref={(ref) => {
            list = ref
          }}
          title={current()?.entry.name ?? title}
          options={choices()}
          footer={
            <text fg={theme.text.muted} wrapMode="word">
              {info()}
            </text>
          }
          onSelect={(item) => choose(item.value)}
        />
      }
    >
      <Match when={form()?.type === "search"}>
        <DialogPrompt
          title="Search Panacode capabilities"
          value={paging().query}
          onConfirm={(value) => {
            setPaging({ query: value.trim() })
            setForm(undefined)
          }}
          onCancel={() => setForm(undefined)}
        />
      </Match>
      <Match when={command()} keyed>
        {(active) => (
          <DialogPrompt
            title="Plugin command arguments"
            placeholder="Optional arguments"
            busy={busy() !== undefined}
            onConfirm={(text) => invoke(active.id, active.name, text)}
            onCancel={() => setForm(undefined)}
          />
        )}
      </Match>
      <Match when={form()?.type === "site"}>
        <DialogSelect
          title="Choose Datadog site"
          onCancel={() => setForm(undefined)}
          current={siteSetup()?.site}
          options={siteSetup()?.sites.map((site) => ({ title: site.label, value: site.value })) ?? []}
          footer={
            <Show when={sites.latest}>
              <text fg={theme.text.muted}>
                {sites.latest && "error" in sites.latest ? sites.latest.error : (busy() ?? "")}
              </text>
            </Show>
          }
          onSelect={(item) => {
            const place = location()
            if (place)
              mutate("Saving Datadog site…", () =>
                catalog().setDatadogSite({ location: place, site: item.value }, options),
              )
          }}
          actions={[
            {
              selection: "none",
              title: "Refresh",
              command: "panacode.catalog.sites.refresh",
              onTrigger: () => void refreshSites(),
            },
          ]}
        />
      </Match>
    </Switch>
  )
}
