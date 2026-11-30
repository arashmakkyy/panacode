import { PanacodeResearch } from "@opencode/schema/panacode-research"
import { useTerminalDimensions } from "@opentui/solid"
import { createResource, createSignal, onCleanup, Show } from "solid-js"
import { useClient } from "../../context/client"
import { useTheme } from "../../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../../ui/dialog"
import { DialogPrompt } from "../../ui/dialog-prompt"
import { DialogSelect, type DialogSelectOption, type DialogSelectRef } from "../../ui/dialog-select"
import { useToast } from "../../ui/toast"
import { errorMessage } from "../../util/error"

type Action = "start" | "pause" | "cancel" | "resume" | "report"
type Mutation = { action: "start"; objective: string; sources: string[] } | { action: "pause" | "cancel" | "resume" }

export function DialogPanacodeResearch(props: { sessionID: string }) {
  const client = useClient()
  const dialog = useDialog()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const [busy, setBusy] = createSignal(false)
  const [objective, setObjective] = createSignal<string>()
  const [starting, setStarting] = createSignal(false)
  const controller = new AbortController()
  const input = { sessionID: props.sessionID }
  const rpc = () => client.api.rpc(PanacodeResearch.Definition)
  let list: DialogSelectRef<Action> | undefined
  const [view, { refetch, mutate }] = createResource(() =>
    client.api.session
      .get(input, { signal: controller.signal })
      .then(async (session) => {
        const request = { location: session.location, signal: controller.signal }
        return { request, state: await rpc().state(input, request) }
      })
      .catch((error: unknown) => ({ error: errorMessage(error) })),
  )
  const loaded = () => {
    const result = view.latest
    return result && "request" in result ? result : undefined
  }
  onCleanup(() => controller.abort())
  onCleanup(
    client.event.listen(({ details: event }) => {
      if (event.type === "server.connected" || (event.type === "plugin.updated" && !loaded())) void refetch()
      if (event.type !== "rpc.experimental.panacode.research.changed") return
      const current = loaded()
      if (
        current &&
        event.data &&
        typeof event.data === "object" &&
        "sessionID" in event.data &&
        event.data.sessionID === input.sessionID
      )
        void refetch()
    }),
  )

  const description = () => {
    if (busy()) return "Updating research…"
    const result = view.latest
    if (!result) return "Loading research…"
    if ("error" in result) return result.error
    const state = result.state
    if (!state) return
    return [state.status + " · " + state.phase, state.detail].filter(Boolean).join(" · ")
  }
  const options = (): DialogSelectOption<Action>[] => {
    const result = loaded()
    if (!result || busy()) return []
    const state = result.state
    const report = { title: state?.report ? "Read report" : "View checkpoint", value: "report" } as const
    if (!state) return [{ title: "Start research", value: "start" }]
    if (state.status === "running")
      return [report, { title: "Pause research", value: "pause" }, { title: "Cancel research", value: "cancel" }]
    if (!state.report)
      return [report, { title: "Resume research", value: "resume" }, { title: "Start new research", value: "start" }]
    return [report, { title: "Start new research", value: "start" }]
  }

  const submit = (mutation: Mutation) => {
    const current = loaded()
    if (!current || busy()) return
    setBusy(true)
    const request =
      mutation.action === "start"
        ? rpc().start({ ...input, objective: mutation.objective, sources: mutation.sources }, current.request)
        : rpc()[mutation.action](input, current.request)
    void request
      .then((state) => {
        if (controller.signal.aborted) return
        mutate({ ...current, state })
        setStarting(false)
        setObjective(undefined)
        list?.setFilter("")
        return refetch()
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) toast.error(error)
      })
      .finally(() => setBusy(false))
  }

  const select = (action: Action) => {
    if (action === "start") {
      setStarting(true)
      return
    }
    if (action === "report") {
      const state = loaded()?.state
      if (state) dialog.replace(() => <ResearchReport state={state} />)
      return
    }
    submit({ action })
  }

  return (
    <Show
      when={starting()}
      fallback={
        <DialogSelect
          ref={(ref) => {
            list = ref
          }}
          title="Deep research"
          footer={
            <Show when={description()}>
              {(status) => (
                <text fg={theme.text.muted} wrapMode="word">
                  {status()}
                </text>
              )}
            </Show>
          }
          options={options()}
          onSelect={(item) => select(item.value)}
        />
      }
    >
      <Show
        when={objective()}
        keyed
        fallback={
          <DialogPrompt
            title="Research objective"
            placeholder="What should the research establish?"
            onConfirm={(value) => {
              const text = value.trim()
              if (text) setObjective(text)
            }}
            onCancel={() => setStarting(false)}
          />
        }
      >
        {(text) => (
          <DialogPrompt
            title="Research sources"
            placeholder="Paste up to eight URLs, or leave empty to search"
            busy={busy()}
            onConfirm={(value) =>
              submit({ action: "start", objective: text, sources: value.trim().split(/\s+/).filter(Boolean) })
            }
            onCancel={() => setObjective(undefined)}
          />
        )}
      </Show>
    </Show>
  )
}

function ResearchReport(props: { state: PanacodeResearch.State }) {
  const theme = useTheme().surface("dialog")
  const terminal = useTerminalDimensions()
  const state = props.state
  const checkpoint = PanacodeResearch.Phase.literals
    .map((phase) => {
      const job = state.jobs.findLast((item) => item.phase === phase)
      return phase + " · " + (job?.status ?? "pending")
    })
    .join("\n")
  const documents = state.sources.map((source) => source.id + " · " + source.status + " · " + source.url).join("\n")
  return (
    <DialogLayout header={<DialogHeader title={state.report ? "Research report" : "Research checkpoint"} />}>
      <scrollbox height={Math.max(6, Math.floor(terminal().height * 0.52))} focusable>
        <box flexDirection="column" gap={1}>
          <text fg={theme.text.base} wrapMode="word">
            {state.objective}
          </text>
          <text fg={theme.text.muted} wrapMode="word">
            {checkpoint}
          </text>
          <Show when={documents}>
            <text fg={theme.text.muted} wrapMode="word">
              {documents}
            </text>
          </Show>
          <Show when={state.report ?? state.detail}>
            {(summary) => (
              <text fg={theme.text.base} wrapMode="word">
                {summary()}
              </text>
            )}
          </Show>
        </box>
      </scrollbox>
    </DialogLayout>
  )
}
