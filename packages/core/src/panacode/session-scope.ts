export * as PanacodeSessionScope from "./session-scope.js"

import type { Location } from "@opencode/schema/location"
import { Effect, Option } from "effect"
import type { Session } from "../session.js"

export const locate = (sessions: Session.Interface, location: Location.Ref, sessionID: Session.ID) =>
  sessions.get(sessionID).pipe(
    Effect.option,
    Effect.map((result) => {
      const session = Option.getOrUndefined(result)
      if (session?.location.directory === location.directory && session.location.workspaceID === location.workspaceID)
        return session
    }),
  )
