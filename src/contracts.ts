// contracts.ts — the contract of the OpenCode V2.4.1 API surface that agent-profiles uses: structural types
// of what the plugin calls, and parsing events from `unknown`. These are not the full OpenCode types (the SDK @opencode/plugin
// is not installed): a mismatch with the real API is caught by test/contracts.test.mjs and the fixture
// test/fixtures/execute-after.json. Only erasable typing — the file is loaded by Node itself, which strips the types.

// ---- model references ----
export type ModelRef = { providerID: string; id: string; variant?: string }
// The part of Session.Info the plugin reads.
export type SessionInfo = { id: string; parentID?: string; agent?: string | null; model?: ModelRef | null }

// ---- editors (the arguments of ctx.agent.transform / ctx.command.transform) ----
export type AgentPatch = { model?: ModelRef } // the agent's fields the plugin assigns
export type AgentEditor = {
  get(id: string): AgentPatch | undefined
  update(id: string, patch: (agent: AgentPatch) => void): void
}
export type CommandInput = { sessionID: string }
export type CommandSpec = { name: string; description: string; execute(input: CommandInput): Promise<void> }
export type CommandEditor = { add(command: CommandSpec): void }

// ---- ctx.model.transform ----
export type ModelListed = { providerID: string; id: string }
export type ModelEditor = {
  list(providerID?: string): readonly ModelListed[]
  get(providerID: string, id: string): ModelListed | undefined
  readonly default: { set(providerID: string, id: string): void }
}

// ---- hooks ----
export const MODEL_RESOLVE_KINDS = ["primary", "compaction", "generate", "title"] as const
export type ModelResolveKind = (typeof MODEL_RESOLVE_KINDS)[number]
// experimental.model.resolve: the plugin mutates the model on the same event object — the turn's model changes without a provider change.
export type ModelResolveEvent = { sessionID: string; agent?: string; kind: ModelResolveKind; model: ModelRef }

// ---- server events (ctx.event.subscribe) ----
// "The turn is over": the terminal event of an execution; session.idle is declared in the V2.4.1 schema but never published.
export const SERVER_EVENT_TYPES = [
  "session.execution.failed",
  "session.execution.interrupted",
  "session.execution.succeeded",
  "session.deleted",
  "session.model.selected",
] as const
export type ServerEventType = (typeof SERVER_EVENT_TYPES)[number]
export type ServerEvent = { type: ServerEventType; sessionID: string }

// ---- execute.after ----
export const SHELL_TOOL = "shell"
export type ToolAfterEvent = { tool: typeof SHELL_TOOL; sessionID: string; failed: boolean }

// ---- the plugin's context: only the methods that agent-profiles calls ----
export type PluginContext = {
  agent: { reload(): Promise<void>; transform(edit: (editor: AgentEditor) => void): Promise<unknown> }
  command: { reload(): Promise<void>; transform(edit: (editor: CommandEditor) => void): Promise<unknown> }
  model: {
    reload(): Promise<void>
    transform(edit: (editor: ModelEditor) => void): Promise<unknown>
    default(): Promise<unknown> // the catalog default: the model itself or a { data } envelope; null — none
  }
  session: {
    get(input: { sessionID: string }): Promise<SessionInfo>
    synthetic(input: { sessionID: string; text: string; resume: boolean }): Promise<unknown>
    switchModel(input: { sessionID: string; model: ModelRef }): Promise<void>
    hook(
      name: "prompt" | "experimental.model.resolve",
      handler: (event: unknown) => void | Promise<void>,
    ): Promise<unknown>
  }
  tool: { hook(name: "execute.after", handler: (event: unknown) => void): Promise<unknown> }
  event: { subscribe(input: { signal: AbortSignal; types: readonly string[] }): AsyncIterable<unknown> }
}

// ---- narrowing unknown: by a check, not by a cast ----
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const isID = (value: unknown): value is string => typeof value === "string" && value.length > 0
const oneOf = <T extends string>(value: unknown, known: readonly T[]): value is T =>
  typeof value === "string" && known.some((candidate) => candidate === value)

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return isRecord(error) && typeof error.message === "string" ? error.message : String(error)
}

/** The execute.after event of the shell tool; null — another tool, not an execute.after event, or no sessionID. */
export function parseShellAfter(value: unknown): ToolAfterEvent | null {
  if (!isRecord(value) || value.tool !== SHELL_TOOL) return null
  const { sessionID, status } = value
  if (!isID(sessionID) || (status !== "completed" && status !== "error")) return null
  const result = isRecord(value.result) ? value.result : undefined
  const exit = result && isRecord(result.output) ? result.output.exitCode : undefined
  // A non-zero exit code is not a tool error (the status is "completed"), so the exit code is checked explicitly.
  return { tool: SHELL_TOOL, sessionID, failed: status === "error" || (typeof exit === "number" && exit !== 0) }
}

/** An event of a type the plugin subscribes to; null — a foreign type (for example, the initial server.connected) or no data.sessionID. */
export function parseServerEvent(value: unknown): ServerEvent | null {
  if (!isRecord(value)) return null
  const { type, data } = value
  if (!oneOf(type, SERVER_EVENT_TYPES) || !isRecord(data) || !isID(data.sessionID)) return null
  return { type, sessionID: data.sessionID }
}

/** experimental.model.resolve: narrows the same object (the plugin mutates event.model in place). */
export function isModelResolveEvent(value: unknown): value is ModelResolveEvent {
  if (!isRecord(value) || !isID(value.sessionID) || !oneOf(value.kind, MODEL_RESOLVE_KINDS)) return false
  if (value.agent !== undefined && typeof value.agent !== "string") return false
  const { model } = value
  return (
    isRecord(model) &&
    typeof model.providerID === "string" &&
    typeof model.id === "string" &&
    (model.variant === undefined || typeof model.variant === "string")
  )
}

/** The prompt admission event; only the sessionID is read — the prompt draft itself is not touched. */
export function isPromptEvent(value: unknown): value is { sessionID: string } {
  return isRecord(value) && isID(value.sessionID)
}

/** A model reference out of what the server reports for a model: the object itself or its { data } envelope;
 *  null — not a model (no default, an empty answer). */
export function toModelRef(value: unknown): ModelRef | null {
  const info = isRecord(value) && isRecord(value.data) ? value.data : value
  if (!isRecord(info) || !isID(info.providerID) || !isID(info.id)) return null
  return { providerID: info.providerID, id: info.id, ...(typeof info.variant === "string" ? { variant: info.variant } : {}) }
}
