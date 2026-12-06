// editor-keys.ts — decisions about the profile editor's keys: who owns the key — an open modal, an input field or the screen —
// and the shortest way to move the focus to a stop. Pure functions without I/O or rendering; the keymap layer over them is built by editor.tsx.
// The keys are those of the mock-up (onKey): Tab/Shift+Tab, ↑↓, ←→, Enter, Space, Esc. The mock-up also binds Ctrl+S; in the TUI it was decided not to bind it.

import { focusStops, type Action, type Focus, type State } from "./editor-state.ts"

export type KeyName = "tab" | "shift+tab" | "up" | "down" | "left" | "right" | "escape" | "return" | "space"

/** Key names in the TUI keymap (checked against the 2.4.1 binary). */
export const KEY_BINDS: Readonly<Record<KeyName, string>> = {
  tab: "tab",
  "shift+tab": "shift+tab",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  escape: "escape",
  return: "return",
  space: "space",
}
export const EDITOR_KEYS: readonly KeyName[] = ["tab", "shift+tab", "up", "down", "left", "right", "escape", "return", "space"]
/** Titles of the layer's commands — the host shows them next to the key in its hints. */
export const KEY_TITLES: Readonly<Record<KeyName, string>> = {
  tab: "Next item",
  "shift+tab": "Previous item",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  escape: "Back",
  return: "Confirm",
  space: "Space",
}

const isButton = (focus: Focus): boolean => focus.startsWith("btn:")
/** In an input field the text field owns the character keys (Space types a space). */
const isTextField = (focus: Focus): boolean => focus === "key" || focus === "name"

/** The state machine's action for a key; null — the key is not ours. Behind a modal null means "swallowed" (the mock-up swallows everything except
 *  its own keys); in an input field — "the character goes into <input>". */
export function keyToAction(state: State, key: KeyName): Action | null {
  if (state.modal) {
    switch (key) {
      case "tab":
      case "right":
        return { type: "modal.move", delta: 1 }
      case "shift+tab":
      case "left":
        return { type: "modal.move", delta: -1 }
      case "return":
        return { type: "modal.confirm", pick: state.modal.pick }
      case "escape":
        return { type: "back" }
      default:
        return null
    }
  }
  if (isTextField(state.focus)) {
    switch (key) {
      case "tab":
        return { type: "focus", delta: 1 }
      case "shift+tab":
        return { type: "focus", delta: -1 }
      case "escape":
        return { type: "back" }
      default:
        return null // Enter does nothing, as in the mock-up: in the field you type as usual
    }
  }
  switch (key) {
    case "tab":
      return { type: "focus", delta: 1 }
    case "shift+tab":
      return { type: "focus", delta: -1 }
    case "escape":
      return { type: "back" }
    case "up":
      return { type: "cursor", delta: -1 }
    case "down":
      return { type: "cursor", delta: 1 }
    case "left":
      return { type: "side", dir: -1 }
    case "right":
      return { type: "side", dir: 1 }
    case "return":
      return { type: "enter" }
    case "space":
      return state.focus === "agents" || isButton(state.focus) ? { type: "space" } : null
  }
}

/** Which way around the ring of stops brings the focus to stop (a click on a panel): 0 — it is already there, or the stop is not on the screen. */
export function focusDirection(state: State, stop: Focus): 1 | -1 | 0 {
  const stops = focusStops(state)
  if (stop === state.focus || !stops.includes(stop)) return 0
  const forward = (stops.indexOf(stop) - stops.indexOf(state.focus) + stops.length) % stops.length
  return forward * 2 <= stops.length ? 1 : -1
}
