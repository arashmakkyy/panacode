import { usePlatform } from "@/runtime/platform/platform"
import { createEffect, createMemo, on, Show } from "solid-js"
import type { SessionMessageAssistantTool } from "@opencode/client/promise"
import { isInternalSkillTool } from "@opencode/util/panacode-capability"
import {
  ContextGroup,
  NativeToolPart,
  setTimelineOverrides,
  type ActivityGroupPart,
  type ContextGroupProps,
  type ToolPartProps,
} from "@opencode/session-ui/timeline-next"
import { useData } from "@opencode/session-ui/context"
import { ToolCall, ToolCallGroup, type ToolCallData, type ToolCallLabels } from "@panacode/ui/features/tool-call"
import { ToolMark } from "@panacode/ui/features/tool-call/marks"
import { fromOpenCodeTool, toolKind, type ToolCallCopy } from "@panacode/ui/adapters/tool-call"
import { useLanguage } from "@/runtime/i18n/language"
import { PanacodeCodeSuggestions, toolFileChanges } from "./panacode-code-suggestion"
import { toolWaitingApproval } from "./panacode-tool-state"

const isTool = (part: ActivityGroupPart): part is SessionMessageAssistantTool => part.type === "tool"

const showPart = (part: ActivityGroupPart) =>
  !isTool(part) || toolWaitingApproval(part.id) ||
  !isInternalSkillTool(part.name, part.state.input, "metadata" in part.state ? part.state.metadata : undefined)

const nativeTools = new Set(["shell", "subagent", "question", "execute"])

const needsNativeTool = (tool: SessionMessageAssistantTool) =>
  nativeTools.has(toolKind(tool.name)) ||
  ("content" in tool.state && tool.state.content?.some((item) => item.type !== "text"))

const displayTool = (tool: SessionMessageAssistantTool, root: string, copy: ToolCallCopy) =>
  fromOpenCodeTool(tool, {
    root,
    copy,
    approval: toolWaitingApproval(tool.id) && (tool.state.status === "running" || tool.state.status === "streaming"),
    mark: (name) => () => <ToolMark name={name} />,
  })

const changesFiles = (kind: string) => kind === "edit" || kind === "write" || kind === "patch"

/**
 * Activity groups ("Used 3 tools") render as the Arc Tool Call group, fed by the real tool parts. Thoughts, notices and
 * background events in the same stretch keep the upstream rows; file changes show their diff inside the Output well.
 */
function useToolCopy() {
  const language = useLanguage()
  const t = language.t

  const copy: ToolCallCopy = {
    name: (kind, raw) => t(`panacode.tool.${kind}.name`, { name: raw }),
    title: (kind, status, subject, raw) => {
      const base = t(`panacode.tool.${kind}.${status}`, { name: raw })

      return subject ? `${base} ${subject}` : base
    },
    exitCode: (code) => t("panacode.tool.exit", { code }),
    timedOut: t("panacode.tool.timedOut"),
    stopped: t("panacode.tool.stopped"),
  }

  const labels = (): Partial<ToolCallLabels> => ({
    input: t("panacode.tool.input"),
    output: t("panacode.tool.output"),
    copy: t("panacode.tool.copy"),
    copied: t("panacode.tool.copied"),
    manualCopy: t("panacode.clipboard.manual"),
    close: t("common.close"),
    copyFailed: t("panacode.tool.copyFailed"),
    allow: t("panacode.tool.allow"),
    deny: t("panacode.tool.deny"),
    retry: t("panacode.tool.retry"),
    notRun: t("panacode.tool.notRun"),
    showLess: t("panacode.tool.showLess"),
    showMore: (count, unit) => t(`panacode.tool.showMore.${unit}`, { count }),
    filterJson: t("panacode.tool.filterJson"),
    noJsonResults: t("panacode.tool.noJsonResults"),
    empty: {
      running: t("panacode.tool.empty.running"),
      success: t("panacode.tool.empty.success"),
      error: t("panacode.tool.empty.success"),
      approval: t("panacode.tool.empty.approval"),
      denied: t("panacode.tool.empty.denied"),
    },
    status: (status, summary, duration, message) => {
      if (status === "success") return [t("panacode.tool.status.done"), summary, duration].filter(Boolean).join(", ")

      if (status === "error") return [t("panacode.tool.status.failed"), message].filter(Boolean).join(". ")

      if (status === "approval") return [t("panacode.tool.status.approval"), message].filter(Boolean).join(". ")

      return t(`panacode.tool.status.${status}`)
    },
    used: (count, working) => language.plural(working ? "panacode.tool.using" : "panacode.tool.used", count),
    count: (count, unit) => t(`panacode.tool.count.${unit}`, { count }),
  })

  return { copy, labels }
}

function PanacodeToolGroup(props: ContextGroupProps) {
  const data = useData()
  const i18n = useToolCopy()
  const platform = usePlatform()
  const parts = createMemo(() => props.parts.filter(showPart))
  const tools = createMemo(() => parts().filter(isTool))

  // The native group preserves interleaved events, child-session links and rich tool results.
  const native = () => parts().some((part) => !isTool(part) || needsNativeTool(part))

  const byId = createMemo(() => new Map(tools().map((tool) => [tool.id, tool])))

  const calls = createMemo(() => (native() ? [] : tools()).map((tool) => displayTool(tool, data.directory, i18n.copy)))

  const renderOutput = (call: ToolCallData) => {
    const tool = byId().get(call.id)

    if (!tool || !changesFiles(toolKind(tool.name))) return undefined

    if (tool.state.status !== "completed") return undefined

    return <PanacodeCodeSuggestions tool={tool} title={call.title} />
  }

  return (
    <Show when={parts().length}>
    <Show when={!native()} fallback={<ContextGroup {...props} parts={parts()} />}>
      <div
        data-component="panacode-activity"
        data-timeline-part-ids={tools()
          .map((tool) => tool.id)
          .join(",")}
      >
        <ToolCallGroup
          nativeCopy={platform.writeClipboardText}
          calls={calls()}
          open={props.open}
          autoCollapse={false}
          onOpenChange={(open) => {
            props.onOpenChange(open)
            props.onSizeChange?.()
          }}
          callOpen={(id) => {
            const tool = byId().get(id)

            return props.toolOpen?.(id) ?? (tool && props.toolDefaultOpen?.(tool))
          }}
          onCallOpenChange={(id, open) => {
            props.onToolOpenChange?.(id, open)
            props.onSizeChange?.()
          }}
          renderOutput={renderOutput}
          hasOutput={(call) => {
            const tool = byId().get(call.id)

            return !!tool && changesFiles(toolKind(tool.name)) && toolFileChanges(tool).length > 0
          }}
          labels={i18n.labels()}
        />
      </div>
    </Show>
    </Show>
  )
}

function PanacodeToolPart(props: ToolPartProps) {
  const data = useData()
  const i18n = useToolCopy()
  const platform = usePlatform()
  const call = createMemo(() => displayTool(props.part, data.directory, i18n.copy))
  createEffect(
    on(
      () => [props.open, props.part.state.status] as const,
      () => props.onContentRendered?.(),
      { defer: true },
    ),
  )

  return (
    <Show when={showPart(props.part)}>
    <Show
      when={props.part.state.status === "error" && !needsNativeTool(props.part)}
      fallback={<NativeToolPart {...props} />}
    >
      <div data-timeline-part-id={props.id}>
        <ToolCall
          {...call()}
          defaultOpen={props.defaultOpen}
          open={props.open}
          onOpenChange={(open) => {
            props.onOpenChange?.(open)
            props.onContentRendered?.()
          }}
          nativeCopy={platform.writeClipboardText}
          labels={i18n.labels()}
        />
      </div>
    </Show>
    </Show>
  )
}

setTimelineOverrides({ ContextGroup: PanacodeToolGroup, ToolPart: PanacodeToolPart })
