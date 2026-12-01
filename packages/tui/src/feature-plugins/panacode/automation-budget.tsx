import type { ExperimentalPanacodeAutomationBudgetOutput } from "@opencode/client"
import { createResource, createSignal, onCleanup, Show } from "solid-js"
import { useClient } from "../../context/client"
import { Keymap } from "../../context/keymap"
import { useTheme } from "../../context/theme"
import { DialogHeader, DialogLayout, useDialog, type DialogFooterAction } from "../../ui/dialog"
import { DialogPrompt } from "../../ui/dialog-prompt"
import { DialogSelect } from "../../ui/dialog-select"
import { errorMessage } from "../../util/error"

type Budget = ExperimentalPanacodeAutomationBudgetOutput
type Attempt = Budget["attempts"][number]

const currency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 9,
})
const count = new Intl.NumberFormat("en-US")
const labels = {
  subagent: "Subagent",
  title: "Title generation",
  compaction: "Compaction",
  generation: "Session generation",
}

export function DialogAutomationBudget(props: { sessionID: string }) {
  const client = useClient()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const [result, { refetch }] = createResource(() =>
    client.api.experimental.panacode
      .automationBudget({ sessionID: props.sessionID }, { signal: controller.signal })
      .then((data) => ({ data }))
      .catch((error: unknown) => ({ error: errorMessage(error) })),
  )
  const budget = () => {
    const loaded = result.latest
    return loaded && "data" in loaded ? loaded.data : undefined
  }
  const failed = () => {
    const loaded = result.latest
    return loaded && "error" in loaded ? loaded.error : undefined
  }
  const showLedger = () => dialog.replace(() => <BudgetLedger sessionID={props.sessionID} offset={0} />)
  const edit = () => {
    const current = budget()
    if (current && current.ownerSessionID === props.sessionID)
      dialog.replace(() => <BudgetLimits sessionID={props.sessionID} limits={current.limits} />)
  }
  const openOwner = () => {
    const owner = budget()?.ownerSessionID
    if (owner !== undefined) dialog.replace(() => <DialogAutomationBudget sessionID={owner} />)
  }
  const actions = (): DialogFooterAction[] => [
    { title: "Refresh", key: "r", onTrigger: () => void refetch(), disabled: result.loading },
    { title: "Attempts", key: "a", onTrigger: showLedger, disabled: budget() === undefined },
    budget()?.ownerSessionID === props.sessionID
      ? { title: "Edit limits", key: "e", onTrigger: edit }
      : { title: "Owner budget", key: "o", onTrigger: openOwner, disabled: budget() === undefined },
  ]
  Keymap.createLayer(() => ({
    mode: "modal",
    commands: actions().map((action) => ({
      bind: action.key,
      title: action.title,
      group: "Dialog",
      enabled: !action.disabled,
      run: action.onTrigger!,
    })),
  }))

  return (
    <DialogLayout header={<DialogHeader title="Automation budget" />} footer={{ actions: { secondary: actions() } }}>
      <Show when={failed()}>
        {(message) => (
          <text fg={theme.text.feedback.error.base} wrapMode="word">
            {message()}
          </text>
        )}
      </Show>
      <Show
        when={budget()}
        fallback={
          <Show when={result.loading}>
            <text fg={theme.text.muted}>Loading budget…</text>
          </Show>
        }
      >
        {(data) => (
          <box flexDirection="column" gap={1}>
            <text fg={theme.text.muted} wrapMode="char">
              Owner session {data().ownerSessionID}
            </text>
            <box flexDirection="column">
              <text fg={theme.text.base} wrapMode="word">
                Limits {formatLimits(data().limits)}
              </text>
              <text fg={theme.text.base} wrapMode="word">
                Used {formatUsage(data().spent)}
              </text>
              <text fg={theme.text.base} wrapMode="word">
                Held {formatUsage(data().held)}
              </text>
            </box>
            <Show when={data().unknownTokens > 0 || data().unknownUSD > 0}>
              <text fg={theme.text.feedback.warning.base} wrapMode="word">
                Missing usage · {data().unknownTokens} token totals · {data().unknownUSD} prices
              </text>
            </Show>
          </box>
        )}
      </Show>
    </DialogLayout>
  )
}

function BudgetLimits(props: { sessionID: string; limits: Budget["limits"] }) {
  const client = useClient()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const back = () => dialog.replace(() => <DialogAutomationBudget sessionID={props.sessionID} />)

  function save(input: string) {
    const fields = input.trim().split(/\s+/)
    const [calls, tokens, usd] = fields.map((value) => (value === "-" ? undefined : Number(value)))
    if (
      fields.length !== 3 ||
      fields.some((field) => field !== "-" && !/^\d+(?:\.\d+)?$/.test(field)) ||
      [calls, tokens].some((value) => value !== undefined && !Number.isSafeInteger(value)) ||
      (usd !== undefined && (!Number.isFinite(usd) || Number(usd.toFixed(9)) !== usd))
    ) {
      setError("Enter whole numbers for calls and tokens, and up to nine decimal places for USD.")
      return
    }
    setError(undefined)
    setBusy(true)
    void client.api.experimental.panacode
      .setAutomationBudget(
        { sessionID: props.sessionID, limits: { calls, tokens, usd } },
        { signal: controller.signal },
      )
      .then(back)
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return
        setError(errorMessage(failure))
        setBusy(false)
      })
  }

  return (
    <DialogPrompt
      title="Edit automation limits"
      value={[props.limits.calls, props.limits.tokens, props.limits.usd]
        .map((value) =>
          value === undefined ? "-" : value.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 9 }),
        )
        .join(" ")}
      description={() => (
        <box flexDirection="column">
          <text fg={theme.text.muted} wrapMode="word">
            Calls, tokens, and USD, in that order. Use - for an open limit. Use - - - to disable automation.
          </text>
          <Show when={error()}>
            {(message) => (
              <text fg={theme.text.feedback.error.base} wrapMode="word">
                {message()}
              </text>
            )}
          </Show>
        </box>
      )}
      busy={busy()}
      onConfirm={save}
      onCancel={back}
    />
  )
}

function BudgetLedger(props: { sessionID: string; offset: number }) {
  const client = useClient()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const [result] = createResource(() =>
    client.api.experimental.panacode
      .automationBudget({ sessionID: props.sessionID, offset: props.offset }, { signal: controller.signal })
      .then((data) => ({ data }))
      .catch((error: unknown) => ({ error: errorMessage(error) })),
  )
  const back = () => dialog.replace(() => <DialogAutomationBudget sessionID={props.sessionID} />)
  const page = (offset: number) => dialog.replace(() => <BudgetLedger sessionID={props.sessionID} offset={offset} />)
  const options = () => {
    const current = result()
    if (!current || !("data" in current) || !current.data) return []
    return [
      ...current.data.attempts.map((attempt) => ({
        value: attempt.id,
        title: attempt.task ?? labels[attempt.kind],
        footer: attempt.state,
        searchText: [attempt.task, attempt.model, attempt.sessionID, attempt.jobID].filter(Boolean).join(" "),
        onSelect: () =>
          dialog.replace(() => (
            <BudgetAttempt attempt={attempt} owner={current.data.ownerSessionID} back={() => page(props.offset)} />
          )),
      })),
      ...(current.data.nextOffset === undefined
        ? []
        : [
            {
              value: "older",
              title: "Older attempts",
              onSelect: () => page(current.data.nextOffset!),
            },
          ]),
      ...(props.offset === 0 ? [] : [{ value: "newest", title: "Newest attempts", onSelect: () => page(0) }]),
    ]
  }
  const empty = () => {
    const current = result()
    return current && "error" in current ? current.error : result.loading ? "Loading attempts…" : "No attempts recorded"
  }
  return (
    <DialogSelect
      title="Automation attempts"
      options={options()}
      onCancel={back}
      placeholder="Search attempts on this page"
      emptyView={
        <text fg={theme.text.muted} wrapMode="word">
          {empty()}
        </text>
      }
    />
  )
}

function BudgetAttempt(props: { attempt: Attempt; owner: string; back: () => void }) {
  const theme = useTheme().surface("dialog")
  Keymap.createLayer(() => ({
    mode: "modal",
    priority: 1,
    commands: [{ bind: "escape", title: "Back", group: "Dialog", run: props.back }],
  }))
  return (
    <DialogLayout header={<DialogHeader title={props.attempt.task ?? labels[props.attempt.kind]} />}>
      <box flexDirection="column">
        <text fg={theme.text.base} wrapMode="word">
          {labels[props.attempt.kind]} · {props.attempt.state}
        </text>
        <text fg={theme.text.base} wrapMode="char">
          Model {props.attempt.model}
        </text>
        <text fg={theme.text.base} wrapMode="char">
          Session {props.attempt.sessionID}
        </text>
        <text fg={theme.text.base} wrapMode="char">
          Owner session {props.owner}
        </text>
        <Show when={props.attempt.jobID}>
          {(id) => (
            <text fg={theme.text.base} wrapMode="char">
              Job {id()}
            </text>
          )}
        </Show>
        <text fg={theme.text.base} wrapMode="word">
          {props.attempt.tokens === undefined ? "Tokens unknown" : count.format(props.attempt.tokens) + " tokens"}
          {" · "}
          {props.attempt.usd === undefined ? "Price unknown" : currency.format(props.attempt.usd)}
        </text>
        <Show
          when={
            props.attempt.state !== "cancelled" &&
            ((props.attempt.tokens === undefined && props.attempt.tokensReserved !== undefined) ||
              (props.attempt.usd === undefined && props.attempt.usdReserved !== undefined))
          }
        >
          <text fg={theme.text.muted} wrapMode="word">
            Held{" "}
            {props.attempt.tokens === undefined && props.attempt.tokensReserved !== undefined
              ? count.format(props.attempt.tokensReserved) + " tokens"
              : "0 tokens"}
            {" · "}
            {currency.format(props.attempt.usd === undefined ? (props.attempt.usdReserved ?? 0) : 0)}
          </text>
        </Show>
      </box>
    </DialogLayout>
  )
}

function formatUsage(value: Budget["spent"]) {
  return (
    count.format(value.calls) + " calls · " + count.format(value.tokens) + " tokens · " + currency.format(value.usd)
  )
}

function formatLimits(value: Budget["limits"]) {
  if (value.calls === undefined && value.tokens === undefined && value.usd === undefined)
    return "Unset (automation disabled)"
  return [
    value.calls === undefined ? undefined : count.format(value.calls) + " calls",
    value.tokens === undefined ? undefined : count.format(value.tokens) + " tokens",
    value.usd === undefined ? undefined : currency.format(value.usd),
  ]
    .filter(Boolean)
    .join(" · ")
}
