import type { SessionMessageAssistantTool } from "@opencode/client/promise"
import { Dynamic } from "solid-js/web"
import {
  currentToolError,
  currentToolInput,
  currentToolMetadata,
  currentToolOutput,
} from "../../message/current-tool-state"
import { timelineOverride } from "../overrides"
import { toolRule, toolStopped } from "../rules"
import { ToolDisplay } from "./tool-display"

export type ToolPartProps = {
  id: string
  part: SessionMessageAssistantTool
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onContentRendered?: () => void
}

export function NativeToolPart(props: ToolPartProps) {
  return (
    <ToolDisplay
      id={props.id}
      tool={toolRule(props.part).name}
      input={currentToolInput(props.part)}
      metadata={currentToolMetadata(props.part)}
      output={currentToolOutput(props.part)}
      status={props.part.state.status}
      error={currentToolError(props.part)}
      stopped={toolStopped(props.part)}
      defaultOpen={props.defaultOpen}
      open={props.open}
      onOpenChange={props.onOpenChange}
      deferContent
      virtualizeDiff={false}
      onContentRendered={props.onContentRendered}
    />
  )
}

export function TimelineToolPart(props: ToolPartProps) {
  return <Dynamic component={timelineOverride("ToolPart") ?? NativeToolPart} {...props} />
}
