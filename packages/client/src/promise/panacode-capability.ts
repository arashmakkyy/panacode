import type { OpenCodeClient } from "./index.js"

type DescribeInput = Parameters<OpenCodeClient["experimental"]["panacode"]["describe"]>[0]

export async function readPanacodeCapability(client: OpenCodeClient, input: DescribeInput, signal?: AbortSignal) {
  const result = await client.experimental.panacode.describe(input, { signal })
  const entry = result.data
  const servers =
    entry.enabled && entry.plugin?.servers.length
      ? (await client.mcp.list({ location: result.location }, { signal })).data
      : []
  return {
    entry,
    connections:
      entry.plugin?.servers.map((server) => ({
        ...server,
        connection: servers.find((item) => item.name === server.id),
      })) ?? [],
  }
}

export async function invokePanacodeCapability(
  client: OpenCodeClient,
  input: { id: string; sessionID: string; command?: string; text?: string; resume?: boolean },
  signal?: AbortSignal,
) {
  const session = await client.session.get({ sessionID: input.sessionID }, { signal })
  const result = await client.experimental.panacode.describe({ id: input.id, location: session.location }, { signal })
  const entry = result.data
  if (!entry.enabled) throw new Error("Prepare and enable the capability before running it")
  if (entry.kind === "skill") {
    if (input.command || input.text) throw new Error("A skill takes its context from the Session")
    return client.experimental.session.skill({ sessionID: session.id, id: entry.id, resume: input.resume }, { signal })
  }
  if (input.resume === false) throw new Error("Admit-only execution is available for skills")
  const commands = entry.plugin?.commands ?? []
  const command = input.command
    ? commands.find((item) => item.name === input.command)
    : commands.length === 1
      ? commands[0]
      : undefined
  if (!command)
    throw new Error(
      commands.length
        ? "Choose an exact command name from the capability details"
        : "This plugin exposes its tools through the Session",
    )
  const available = async (signal?: AbortSignal) => {
    const result = await client.command.list({ location: session.location }, { signal })
    return result.data.some((item) => item.name === command.name)
  }
  const launch = () =>
    client.session.command({ sessionID: session.id, name: command.name, text: input.text ?? "" }, { signal })
  if (await available(signal)) return launch()
  const timeout = AbortSignal.timeout(5_000)
  const readiness = signal ? AbortSignal.any([signal, timeout]) : timeout
  for await (const _ of client.event.subscribe({ types: ["command.updated"], signal: readiness })) {
    if (await available(readiness)) return launch()
  }
  signal?.throwIfAborted()
  throw new Error("The command is still loading. Try again when it is available")
}

export async function* watchPanacodeCapability(client: OpenCodeClient, input: DescribeInput, signal?: AbortSignal) {
  const events = client.event.subscribe({ types: ["panacode.capability.updated"], signal })
  // The connected event also arrives when a shared connection is already open.
  for await (const _ of events) {
    signal?.throwIfAborted()
    yield (await client.experimental.panacode.describe(input, { signal })).data
  }
}
