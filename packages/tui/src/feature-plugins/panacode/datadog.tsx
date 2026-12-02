import { createResource, createSignal, onCleanup, Show } from "solid-js"
import { useClient } from "../../context/client"
import { DialogSelect } from "../../ui/dialog-select"
import { useToast } from "../../ui/toast"

export function DialogDatadogSite(props: {
  location: { directory?: string; workspaceID?: string }
  back: () => void
}) {
  const client = useClient()
  const toast = useToast()
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const [saving, setSaving] = createSignal(false)
  const [setup, { refetch }] = createResource(async () =>
    (await client.api.experimental.panacode.datadogSetup({ location: props.location }, { signal: controller.signal })).data,
  )

  return (
    <Show
      when={setup.state === "ready" && setup.latest}
      fallback={<DialogSelect
        title="Datadog site"
        options={setup.state === "errored" ? [{ title: "Retry loading sites", value: "retry" }] : []}
        emptyView={<text>Loading sites…</text>}
        onCancel={props.back}
        onSelect={() => void refetch()}
      />}
    >
      {(data) => (
        <DialogSelect
          title="Datadog site"
          options={data().sites.map((site) => ({ title: site.label, value: site.value }))}
          current={data().site}
          focusTarget={data().site ?? data().defaultSite}
          locked={saving()}
          onCancel={props.back}
          onSelect={(option) => {
            if (saving()) return
            setSaving(true)
            void client.api.experimental.panacode.setDatadogSite(
              { location: props.location, site: option.value }, { signal: controller.signal },
            ).then(() => {
              if (!controller.signal.aborted) props.back()
            }).catch((error: unknown) => {
              if (!controller.signal.aborted) toast.error(error)
            }).finally(() => {
              if (!controller.signal.aborted) setSaving(false)
            })
          }}
        />
      )}
    </Show>
  )
}
