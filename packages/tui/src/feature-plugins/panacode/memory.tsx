import { PanacodeMemory } from "@opencode/schema/panacode-memory"
import { createResource, createSignal } from "solid-js"
import { useClient } from "../../context/client"
import { useTheme } from "../../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../../ui/dialog"
import { DialogConfirm } from "../../ui/dialog-confirm"
import { DialogSelect, type DialogSelectOption, type DialogSelectRef } from "../../ui/dialog-select"
import { useToast } from "../../ui/toast"
import { errorMessage } from "../../util/error"

const titles = {
  flush: "Capture full memory",
  "delta-flush": "Capture new exchanges",
  dream: "Consolidate legacy memory",
  "v2-capture": "Capture observations",
  "v2-dream": "Consolidate observations",
  "batch-dream": "Consolidate a batch",
} satisfies Record<PanacodeMemory.Mode, string>

const presets = [
  { automatic: "manual", title: "Enable manual memory" },
  { automatic: "legacy", title: "Capture before compaction" },
  { automatic: "v2", title: "Capture and consolidate observations automatically" },
  { automatic: "v2-batch", title: "Capture and consolidate batches automatically" },
] as const

type Choice =
  | { action: "configure"; enabled: boolean; automatic?: PanacodeMemory.Automatic }
  | { action: "run"; mode: PanacodeMemory.Mode }
  | { action: "read"; entry: PanacodeMemory.Entry }
  | { action: "clear" }

export function DialogPanacodeMemory(props: { sessionID: string }) {
  const client = useClient()
  const toast = useToast()
  const dialog = useDialog()
  const [busy, setBusy] = createSignal(false)
  let list: DialogSelectRef<Choice> | undefined
  const input = { sessionID: props.sessionID }
  const rpc = () => client.api.rpc(PanacodeMemory.Definition)
  const [view, { refetch }] = createResource(() =>
    client.api.session
      .get(input)
      .then(async (session) => {
        const location = session.location
        return { location, value: await rpc().state(input, { location }) }
      })
      .catch((error: unknown) => ({ error: errorMessage(error) })),
  )
  const current = () => {
    const result = view.latest
    return result && "value" in result ? result.value : undefined
  }
  const description = () => {
    const result = view.latest
    if (result && "error" in result) return result.error
    if (!current()) return "Loading memory…"
    return current()?.enabled ? "Project memory · " + current()?.automatic : "Project memory is off"
  }
  const options = (): DialogSelectOption<Choice>[] => {
    const scope = current()
    if (!scope) return []
    return [
      ...presets.map((item) => ({
        title: item.title,
        category: "Settings",
        value: { action: "configure", enabled: true, automatic: item.automatic } as const,
      })),
      ...(scope.enabled
        ? [
            { title: "Turn off memory", category: "Settings", value: { action: "configure", enabled: false } as const },
            ...PanacodeMemory.Mode.literals.map((mode) => ({
              title: titles[mode],
              category: "Run",
              value: { action: "run", mode } as const,
            })),
            ...scope.entries.map((entry) => ({
              title: entry.text.replace(/\s+/g, " ").slice(0, 95),
              category: "History",
              description: entry.status + " · " + entry.mode,
              value: { action: "read", entry } as const,
            })),
            { title: "Clear project memory", category: "Settings", value: { action: "clear" } as const },
          ]
        : []),
    ]
  }

  const select = (choice: Choice) => {
    const loaded = view.latest
    if (!loaded || !("location" in loaded) || busy()) return
    const request = { location: loaded.location }
    if (choice.action === "read") {
      dialog.replace(() => <MemoryEntry entry={choice.entry} />)
      return
    }
    if (choice.action === "clear") {
      dialog.replace(() => (
        <DialogConfirm
          title="Clear project memory"
          message="Delete the saved notes and capture positions for this project?"
          onConfirm={() =>
            void rpc()
              .clear(input, request)
              .then(() => toast.show({ message: "Project memory cleared", variant: "success" }))
              .catch(toast.error)
          }
        />
      ))
      return
    }
    setBusy(true)
    const action =
      choice.action === "configure"
        ? rpc().configure({ ...input, enabled: choice.enabled, automatic: choice.automatic }, request)
        : rpc()
            .run({ ...input, mode: choice.mode }, request)
            .then((result) => {
              toast.show({ message: result.reason, variant: result.status === "rejected" ? "warning" : "info" })
            })
    void action
      .then(() => {
        list?.setFilter("")
        return refetch()
      })
      .catch(toast.error)
      .finally(() => setBusy(false))
  }

  return (
    <DialogSelect
      ref={(ref) => {
        list = ref
      }}
      title="Project memory"
      description={description()}
      options={options()}
      onSelect={(item) => select(item.value)}
    />
  )
}

function MemoryEntry(props: { entry: PanacodeMemory.Entry }) {
  const theme = useTheme().surface("dialog")
  return (
    <DialogLayout header={<DialogHeader title="Memory note" />}>
      <box gap={1}>
        <text fg={theme.text.muted}>
          {props.entry.status} · {props.entry.mode}
        </text>
        <text fg={theme.text.base} wrapMode="word">
          {props.entry.text}
        </text>
      </box>
    </DialogLayout>
  )
}
