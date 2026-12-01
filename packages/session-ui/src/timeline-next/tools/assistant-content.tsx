import { timelineOverride } from "../overrides"
import { Dynamic } from "solid-js/web"
import type { SessionMessageAssistant } from "@opencode/client/promise"
import { Match, Switch } from "solid-js"
import { AssistantTextContent } from "../../message/message-content"
import type { TurnSources } from "../../sources/sources"
import { ThoughtRow } from "./thought"
import { TimelineToolPart } from "./tool-part"

/** One part of an assistant message on its own row: the agent's words, a thought, or a call. */
export function AssistantContent(props: {
  message: SessionMessageAssistant
  content: SessionMessageAssistant["content"][number]
  contentID: string
  showAssistantCopyPartID?: string | null
  turnDurationMs?: number | null
  turnTokensPerSecond?: number
  sources?: TurnSources
  onOpenSources?: () => void
  onRetry?: () => Promise<void> | void
  defaultOpen?: boolean
  reasoningDefaultOpen?: boolean
  toolOpen?: boolean
  onToolOpenChange?: (open: boolean) => void
  onContentRendered?: () => void
}) {
  return (
    <Switch>
      <Match when={props.content.type === "text" ? props.content : undefined}>
        {(content) => (
          <AssistantTextContent
            id={props.contentID}
            text={content().text}
            message={props.message}
            showCopy={props.showAssistantCopyPartID === props.contentID}
            turnDurationMs={props.turnDurationMs}
            turnTokensPerSecond={props.turnTokensPerSecond}
            sources={props.sources}
            onOpenSources={props.onOpenSources}
            onRetry={props.onRetry}
          />
        )}
      </Match>
      <Match when={props.content.type === "reasoning" ? props.content : undefined}>
        {(content) => (
          <Dynamic
            component={timelineOverride("ThoughtRow") ?? ThoughtRow}
            id={props.contentID}
            content={content()}
            streaming={false}
            defaultOpen={props.reasoningDefaultOpen}
            open={props.toolOpen}
            onOpenChange={props.onToolOpenChange}
            onContentRendered={props.onContentRendered}
          />
        )}
      </Match>
      <Match when={props.content.type === "tool" ? props.content : undefined}>
        {(tool) => (
          <TimelineToolPart
            id={props.contentID}
            part={tool()}
            defaultOpen={props.defaultOpen}
            open={props.toolOpen}
            onOpenChange={props.onToolOpenChange}
            onContentRendered={props.onContentRendered}
          />
        )}
      </Match>
    </Switch>
  )
}
