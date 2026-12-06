// tui-contracts.ts — the contract of the OpenCode V2.4.1 TUI API surface that tui.tsx and editor.tsx use:
// structural types of exactly the fields that are called (like contracts.ts for the server part), narrowing unknown at the boundary
// (the plugin's context, the profiles) and the deadline of an external call. The facts are taken from the 2.4.1 binary; a mismatch
// with the live TUI is reported by the self-check ("Profiles: check TUI"). Only erasable typing — the file is loaded by Node itself.

import type { Profiles } from "./editor-state.ts"

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const isFunction = (value: unknown): value is (...args: never[]) => unknown => typeof value === "function"

/** The value at the path "a.b.c" (theme tokens, context fields); undefined — the path does not exist. */
export function pathValue(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), value)
}

// ---- theme: only the tokens the editor draws ----
export type Color = object | string // the theme's RGBA — the plugin only passes it to fg/backgroundColor; or "transparent"
export type Theme = {
  text: {
    base: Color
    muted: Color
    action: { primary: { focused: Color } } // the text on the highlighted row
    formfield: { focused: Color }
    feedback: { error: { base: Color }; warning: { base: Color }; success: { base: Color } }
  }
  background: {
    base: Color // the input field's background — darker than the panel, as --field in the mock-up
    raised: { base: Color }
    action: { primary: { focused: Color } } // the background of the highlighted row and a button in focus
    formfield: { focused: Color }
  }
  border: { base: Color }
  hue: { accent: { 200: Color } } // the frame and the title of the focused panel, the frame of a focused button and the modal
}
/** The self-check goes by this list and names the vanished token by name. */
export const THEME_TOKENS = [
  "text.base",
  "text.muted",
  "text.action.primary.focused",
  "text.formfield.focused",
  "text.feedback.error.base",
  "text.feedback.warning.base",
  "text.feedback.success.base",
  "background.base",
  "background.raised.base",
  "background.action.primary.focused",
  "background.formfield.focused",
  "border.base",
  "hue.accent.200",
] as const

// ---- keys, dialog window, context ----
/** The TUI plugin module (default export): setup gets the context and may return a cleanup. */
export type TuiPlugin = { id: string; setup(raw: unknown): unknown }
export type Focusable = { focus(): void } // everything that is needed of a renderable: return to it the input
export type PaletteCommand = { id: string; title: string; group: string; palette: true; run: () => Promise<void> }
export type DialogSize = "medium" | "large" | "xlarge" // the host window's width: 60 / 88 / 116 columns
export type TuiContext = {
  renderer: { currentFocusedRenderable: unknown; requestRender(): void }
  location?: unknown
  data: { location: { default(): unknown } }
  client: {
    model: { list(input: { location: unknown }): Promise<{ data?: unknown }> }
    agent: { list(input: { location: unknown }): Promise<{ data?: unknown }> }
    event: {
      // an iterator with only next()/return() — as the host reads it; for await does not apply to it
      subscribe(options: { types?: string[]; signal: AbortSignal }): { [Symbol.asyncIterator](): AsyncIterator<{ type: string }> }
    } // the server's event stream; the client's subscribers share one connection
  }
  theme: Theme
  // a higher priority — the layer is checked before the host's layers ("Close dialog" on Esc); target — the editor window
  keymap: {
    layer(accessor: () => { mode: "global"; target?: () => Focusable | undefined; priority?: number; commands: unknown[] }): unknown
  }
  ui: {
    toast: {
      show(input: { title?: string; message?: string; variant?: "info" | "success" | "warning" | "error"; duration?: number }): unknown
    }
    dialog: {
      alert(input: { title?: string; message?: string }): Promise<unknown>
      show(render: () => unknown, onClose?: () => void): unknown // the host window with arbitrary content; onClose is called by both the host's Esc and a click on the dimming
      set(options: { size?: DialogSize; centered?: boolean }): unknown
      clear(): unknown
    }
    slot(claim: { append: "prompt.footer" | "home.footer"; render: () => unknown }): unknown
  }
}

export const CONTEXT_FUNCTIONS = [
  "keymap.layer",
  "ui.toast.show",
  "ui.dialog.alert",
  "ui.dialog.show",
  "ui.dialog.set",
  "ui.dialog.clear",
  "ui.slot",
  "client.model.list",
  "client.agent.list",
  "renderer.requestRender",
  "data.location.default",
]

/** The plugin's context from usePlugin(): the called functions are checked; the rest is checked by the self-check point by point. */
export function readTuiContext(value: unknown): TuiContext {
  const missing = CONTEXT_FUNCTIONS.filter((path) => !isFunction(pathValue(value, path)))
  if (!isRecord(value) || !isRecord(value.theme) || missing.length > 0)
    throw new Error(`TUI plugin context is not what agent-profiles expects: missing ${missing.join(", ") || "theme"}`)
  return value as TuiContext
}

/** The result of loadProfiles (JS) → typed profiles. The shape was already checked by parseProfiles; here it is only fixed for TS. */
export function readProfiles(value: unknown): Profiles {
  if (!isRecord(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter(([, profile]) => isRecord(profile) && typeof profile.name === "string" && isRecord(profile.agents)),
  ) as Profiles
}

/** The deadline of an external call: a hung response would leave the screen without a state and without an error. */
export function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no response within ${ms} ms`)), ms)
  })
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
}
