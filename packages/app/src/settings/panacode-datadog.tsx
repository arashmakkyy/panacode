import { Button } from "@opencode/ui/button"
import { Show, For, createResource, createSignal, onCleanup } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"

export function DatadogSite(props: { location: { directory?: string; workspaceID?: string } }) {
  const sdk = useServerSDK()
  const { t } = useLanguage()
  const [saving, setSaving] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const [site, { refetch, mutate }] = createResource(
    () => props.location,
    (location) =>
      sdk.api.experimental.panacode.datadogSetup({ location }, { signal: lifetime.signal }).then((result) => result.data),
  )

  const save = async (choice: string) => {
    if (saving()) return
    const option = site.latest?.sites.find((item) => item.value === choice)
    if (!option) return
    const location = props.location
    const current = () =>
      !lifetime.signal.aborted &&
      props.location.directory === location.directory &&
      props.location.workspaceID === location.workspaceID
    setSaving(true)
    setFailed(false)
    try {
      const { data } = await sdk.api.experimental.panacode.setDatadogSite({
        location, site: option.value,
      }, { signal: lifetime.signal })
      if (current()) mutate(data)
    } catch {
      if (current()) setFailed(true)
    } finally {
      if (!lifetime.signal.aborted) setSaving(false)
    }
  }

  return (
    <div class="settings-section" aria-busy={site.loading || saving()}>
      <Show when={site.state === "pending"}>
        <p role="status" class="text-13-regular">{t("common.loading")}</p>
      </Show>
      <Show when={site.state === "ready" && site.latest}>
        {(setup) => (
          <label class="flex items-center justify-between gap-3 text-13-regular">
            {t("panacode.mcp.datadogSite")}
            <select
              class="rounded-md border border-v2-border-border-base bg-surface-base px-2 py-1.5"
              value={setup().site ?? ""}
              disabled={saving()}
              onChange={(event) => {
                void save(event.currentTarget.value)
                // Keep the committed site visible until the server confirms the change.
                event.currentTarget.value = setup().site ?? ""
              }}
            >
              <option value="" disabled>{t("panacode.mcp.chooseSite")}</option>
              <For each={setup().sites}>{(option) => <option value={option.value}>{option.label}</option>}</For>
            </select>
          </label>
        )}
      </Show>
      <Show when={site.state === "errored" || failed()}>
        <div class="flex items-center justify-between gap-3">
          <p role="alert" class="text-13-regular">{t("common.requestFailed")}</p>
          <Button size="small" variant="ghost" onClick={() => { setFailed(false); void refetch() }}>
            {t("common.retry")}
          </Button>
        </div>
      </Show>
    </div>
  )
}
