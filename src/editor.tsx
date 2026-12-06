/** @jsxImportSource @opentui/solid */
// editor.tsx — the profile editor window: renders the state machine's state (editor-state.ts), translates keys and mouse clicks
// into its actions and executes the effects it orders (the profile file, the marker, toasts, closing the window). The behavior
// is defined by the state machine in editor-state.ts (reference: test/editor-state.test.mjs); the visuals and texts follow the
// original mock-up, which is not shipped. No decisions about profile data are made here.
// The TUI context — the structural types from tui-contracts.ts.

import { watch } from "node:fs"
import { basename, dirname } from "node:path"
import { Index, Match, Show, Switch, createContext, createEffect, createMemo, createSignal, onCleanup, useContext } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { RGBA, TextAttributes } from "@opentui/core"
import { usePlugin } from "@opencode/plugin/tui"
import { errorMessage } from "./contracts.ts"
import {
  DELETE_CHOICES,
  LEAVE_CHOICES,
  agentRows,
  fieldRows,
  optionRows,
  profileRows,
  reduce,
  statusLine,
  type Action,
  type Effect,
  type Focus,
  type Loaded,
  type OptionRow,
  type State,
} from "./editor-state.ts"
import { EDITOR_KEYS, KEY_BINDS, KEY_TITLES, focusDirection, keyToAction, type KeyName } from "./editor-keys.ts"
import { CONTROL, loadProfiles, readActiveKey, saveProfiles } from "./profiles.mjs"
import { readProfiles, readTuiContext, withDeadline, type Color, type Focusable, type Theme } from "./tui-contracts.ts"

const LOAD_TIMEOUT_MS = 10_000
// Panel heights in rows — as in the mock-up (150 / 186 px at 20 px per row); the agents' panel grows with the number of server agents,
// but no higher than the terminal. The fields and options panels have the same height — the columns are equal
const PANEL_ROWS = { profiles: 6, options: 8 } as const
const AGENTS_ROWS_LOADING = 5 // 130 px in the mock-up: the height of the agents' panel until the list arrives
const AGENTS_SCREEN_ROWS = 13 // rows of the agents screen around the list: window frame 2, fields 3, panel frame 2, button 3, gap 1, status 1, reserve 1
const FIELD_ROWS = 4
const KEY_FIELD_WIDTH = 36 // the "Key" field with the frame — as flex: 0 0 36ch in the mock-up
const FIELD_PANEL_WIDTH = 52 // "Agent settings" with the frame — as flex: 0 0 52ch
const MODAL_MIN_WIDTH = 56 // min-width: 56ch in the mock-up: a long question expands the modal instead of being cut
const GROUP = "Profiles"

const HINTS: Record<State["screen"]["kind"], string> = {
  profiles: "↑↓ — select · Enter — open · Tab/←→ — buttons · Esc — exit",
  agents: "Enter — configure agent · Space — on/off · ↑↓ — select · Esc — back",
  agent: "↑↓ — field · → or Enter — options · ← — back to settings · Esc — back",
}
const MODAL_HINT = "←→ — choose · Enter — confirm · Esc — cancel"
const LEAVE_LABELS: Record<(typeof LEAVE_CHOICES)[number], string> = { save: "Save", discard: "Don't save", cancel: "Cancel" }
const DELETE_LABELS: Record<(typeof DELETE_CHOICES)[number], string> = { delete: "Delete", cancel: "Cancel" }
const EMPTY_PROFILES = "No profiles yet — press \"+ New\" to create one."
const NO_OPTIONS = "This model has no reasoning variants."

const ThemeContext = createContext<Theme>()
const useTheme = (): Theme => {
  const theme = useContext(ThemeContext)
  if (!theme) throw new Error("no theme: the editor is rendered outside ProfileEditor")
  return theme
}

type RowView = { text: string; dim?: boolean }

/** External text (profile names, agents, models) without control characters: they would break the frames and the columns. */
const clean = (text: string): string => text.replace(CONTROL, "")

/** A screen row: no wrapping, long text is cut. */
function Line(props: { text: string; fg?: Color; wrap?: boolean }): JSX.Element {
  const theme = useTheme()
  return (
    <text truncate={!props.wrap} wrapMode={props.wrap ? "word" : "none"} flexGrow={1} minWidth={0} fg={props.fg ?? theme.text.base}>
      {clean(props.text)}
    </text>
  )
}

/** A list row (rowHtml of the mock-up): the marker ▸ is always in its place; the selected row is shown by inverted colors. */
function Row(props: { text: string; dim?: boolean; cursor: boolean }): JSX.Element {
  const theme = useTheme()
  const ink = (): Color =>
    props.cursor ? theme.text.action.primary.focused : props.dim ? theme.text.muted : theme.text.base
  return (
    <box flexDirection="row" backgroundColor={props.cursor ? theme.background.action.primary.focused : undefined}>
      <text width={2} selectable={false} fg={ink()}>
        {props.cursor ? "▸ " : "  "}
      </text>
      <Line text={props.text} fg={ink()} />
    </box>
  )
}

/** A list with a fixed capacity in rows: when there are more rows, only a window around the cursor is shown and the last row is replaced by a "from–to/total" counter. */
function List(props: { items: RowView[]; cursor: number | null; capacity: number }): JSX.Element {
  const theme = useTheme()
  const view = createMemo(() => {
    const fits = props.items.length <= props.capacity
    const shown = fits ? props.capacity : props.capacity - 1
    const start = Math.max(0, Math.min((props.cursor ?? 0) - (shown >> 1), props.items.length - shown))
    return { start, items: props.items.slice(start, start + shown), counter: fits ? "" : `${start + 1}–${start + shown}/${props.items.length}` }
  })
  return (
    <>
      <Index each={view().items}>
        {(item, at) => <Row text={item().text} dim={item().dim} cursor={view().start + at === props.cursor} />}
      </Index>
      {/* fallback — an empty box of zero size: <Show> without a fallback leaves a text placeholder after itself, which
          may take a row of the list when the list exactly fits the panel's height */}
      <Show when={view().counter} fallback={<box />}>
        <Line text={view().counter} fg={theme.text.muted} />
      </Show>
    </>
  )
}

/** A panel (box of the mock-up): a frame with a title, a fixed height. In focus the frame and the title use the accent color. */
function Panel(props: {
  title: string
  focused: boolean
  rows: number
  width?: number
  onMouseDown: () => void
  children: JSX.Element
}): JSX.Element {
  const theme = useTheme()
  return (
    <box
      border
      borderStyle="single"
      title={` ${props.title} `}
      borderColor={props.focused ? theme.hue.accent[200] : theme.border.base}
      titleColor={props.focused ? theme.hue.accent[200] : theme.text.muted}
      height={props.rows + 2}
      width={props.width}
      flexGrow={props.width === undefined ? 1 : undefined}
      minWidth={0}
      paddingLeft={1}
      paddingRight={1}
      flexDirection="column"
      onMouseDown={props.onMouseDown}
    >
      {props.children}
    </box>
  )
}

/** A button (btn of the mock-up): a frame; in focus the frame has the accent color and the selection background. */
function Button(props: { label: string; focused: boolean; onMouseDown: () => void; onMouseUp: () => void }): JSX.Element {
  const theme = useTheme()
  return (
    <box
      border
      borderStyle="single"
      flexShrink={0}
      borderColor={props.focused ? theme.hue.accent[200] : theme.border.base}
      backgroundColor={props.focused ? theme.background.action.primary.focused : undefined}
      paddingLeft={1}
      paddingRight={1}
      onMouseDown={props.onMouseDown}
      onMouseUp={props.onMouseUp}
    >
      <text selectable={false} fg={props.focused ? theme.text.action.primary.focused : theme.text.base}>
        {props.label}
      </text>
    </box>
  )
}

/** An input field in a frame with a title (box inbox of the mock-up); in focus the frame and the title use the accent color. */
function Field(props: {
  title: string
  focused: boolean
  value: string | undefined
  width?: number
  marginRight?: number // the gap to the neighbor: the row has no column gap — otherwise the placeholder of the hidden field would shift "Name"
  setRef: (node: Focusable) => void
  onInput: (value: string) => void
  onMouseDown: () => void
}): JSX.Element {
  const theme = useTheme()
  return (
    <box
      border
      borderStyle="single"
      title={` ${props.title} `}
      borderColor={props.focused ? theme.hue.accent[200] : theme.border.base}
      titleColor={props.focused ? theme.hue.accent[200] : theme.text.muted}
      width={props.width}
      marginRight={props.marginRight}
      flexGrow={props.width === undefined ? 1 : undefined}
      minWidth={0}
      paddingLeft={1}
      paddingRight={1}
      onMouseDown={props.onMouseDown}
    >
      {/* The input switches the field's colors by its own focus: unfocused → focused */}
      <input
        ref={props.setRef}
        flexGrow={1}
        value={props.value}
        onInput={(value: string) => props.onInput(value)}
        textColor={theme.text.base}
        focusedTextColor={theme.text.formfield.focused}
        backgroundColor={theme.background.base}
        focusedBackgroundColor={theme.background.formfield.focused}
        cursorColor={theme.text.formfield.focused}
      />
    </box>
  )
}

/** A server reference: while it loads — the "loading…" row; on an error — a row with the error text that stays; then — the content. */
function Source(props: { status: Loaded<string>; loading: string; failed: string; children: JSX.Element }): JSX.Element {
  const theme = useTheme()
  return (
    <Show
      when={props.status.status === "ready"}
      fallback={
        <Line
          text={props.status.status === "error" ? `${props.failed}${props.status.message}` : props.loading}
          fg={props.status.status === "error" ? theme.text.feedback.error.base : theme.text.muted}
        />
      }
    >
      {props.children}
    </Show>
  )
}

/** A row of the right panel (screenHtml of the mock-up): the escalation's base — a dim "● low  (base)"; the current value — "● …"; the rest — without a marker. */
const optionLine = (row: OptionRow): RowView => ({
  text: row.base ? `● ${row.text}  (base)` : row.committed ? `● ${row.text}` : row.text,
  dim: row.base,
})

/** A question modal on top of the editor (modal-wrap of the mock-up): covers and dims the window, with the question in the center. */
const OVERLAY = { position: "absolute", zIndex: 1, left: 0, top: 0, width: "100%", height: "100%", alignItems: "center", justifyContent: "center" } as const
const DIM = RGBA.fromInts(0, 0, 0, 204) // rgba(14, 16, 20, .8) of the mock-up

export function ProfileEditor(props: {
  file: string
  marker: string
  initial: State // the state machine's state on entry: empty, or saved when the window was last closed
  onState: (state: State) => void // called on every new state: the caller uses it to decide what to do when the host closes the window
  writeMarker: (key: string | null) => void // the caller writes the marker: it is the one that suppresses the extra toast of its own watcher
  close: () => void
  report: (error: unknown) => void
}): JSX.Element {
  const context = readTuiContext(usePlugin())
  const theme = context.theme
  const [state, setState] = createSignal(props.initial)
  const [root, setRoot] = createSignal<Focusable>()
  const [keyInput, setKeyInput] = createSignal<Focusable>()
  const [nameInput, setNameInput] = createSignal<Focusable>()
  let armed: (() => void) | undefined // the button the mouse went down on: releasing on it is a click, releasing elsewhere is not
  let alive = true

  const dispatch = (action: Action): void => {
    setState((s) => reduce(s, action))
    props.onState(state())
    drain()
  }

  // ---- the effects' executor: the queue is cleared in the state before execution; the order is the one the reducer produced ----
  const execute = (effect: Effect): void => {
    switch (effect.kind) {
      case "save":
        try {
          saveProfiles(props.file, effect.profiles, effect.expected)
          dispatch({ type: "save.done" })
        } catch (error) {
          dispatch({ type: "save.failed", message: errorMessage(error) })
          reload() // the file changed externally: the freshness check must compare against the current text
        }
        return
      case "writeMarker":
        props.writeMarker(effect.key)
        reload() // the marker is written — update the state right away instead of waiting for the watcher: otherwise deleting a just-activated profile would leave the marker behind
        return
      case "toast":
        context.ui.toast.show({ message: effect.message })
        return
      case "exit":
        props.close()
    }
  }
  let draining = false
  const take = (): Effect[] => {
    const batch = state().pending
    if (batch.length > 0) dispatch({ type: "effects.drained" })
    return batch
  }
  const drain = (): void => {
    if (draining) return
    draining = true
    try {
      for (let batch = take(); batch.length > 0; batch = take())
        for (const effect of batch) {
          try {
            execute(effect)
          } catch (error) {
            props.report(error) // the effect failed — the rest of the queue is still executed
          }
        }
    } finally {
      draining = false
    }
  }

  /** Re-reads the profile file and the marker: on mounting and on every change in the plugin's data directory. */
  const reload = (): void => {
    if (!alive) return
    const loaded: { profiles: unknown; warnings: string[]; text: string } = loadProfiles(props.file)
    const key: unknown = readActiveKey(props.marker, loaded.profiles)
    dispatch({
      type: "file.changed",
      profiles: readProfiles(loaded.profiles),
      activeKey: typeof key === "string" ? key : null,
      fileText: loaded.text,
      warnings: loaded.warnings,
    })
  }
  const watched = [basename(props.file), basename(props.marker)]
  const watcher = watch(dirname(props.file), (_event, filename) => {
    if (alive && (filename === null || watched.includes(filename))) reload()
  })
  watcher.on("error", props.report)
  reload()
  const location = context.location ?? context.data.location.default()
  withDeadline(context.client.model.list({ location }), LOAD_TIMEOUT_MS, "model.list").then(
    (response) => {
      if (alive) dispatch({ type: "catalog.loaded", catalog: response.data })
    },
    (error: unknown) => {
      if (alive) dispatch({ type: "catalog.failed", error })
    },
  )
  withDeadline(context.client.agent.list({ location }), LOAD_TIMEOUT_MS, "agent.list").then(
    (response) => {
      if (alive) dispatch({ type: "agents.loaded", agents: response.data })
    },
    (error: unknown) => {
      if (alive) dispatch({ type: "agents.failed", error })
    },
  )
  onCleanup(() => {
    alive = false
    watcher.close()
  })

  // ---- focus: exactly one owner of the input (an open modal, an input field or the root). Behind a modal the input field stays blurred:
  // the modal is strictly modal — characters must not reach the field behind it. The memo compares the owners: while the focus stays with its owner,
  // the effect is silent and does not take the focus.
  const owner = createMemo<Focusable | undefined>(() => {
    const focus = state().focus
    return state().modal ? root() : focus === "key" ? keyInput() : focus === "name" ? nameInput() : root()
  })
  createEffect(() => owner()?.focus())

  // ---- keys: the layer is limited by the root, the lists and the buttons do not get them ----
  const focusTo = (stop: Focus): void => {
    for (let step = 0; step < 4; step++) {
      const direction = focusDirection(state(), stop)
      if (direction === 0) return
      dispatch({ type: "focus", delta: direction })
    }
  }
  /** A key of the layer: false — not ours, let it through (to <input>). Behind a modal everything except the modal's own keys is swallowed — as in the mock-up's onKey. */
  const press = (key: KeyName): boolean => {
    const current = state()
    const action = keyToAction(current, key)
    if (action) dispatch(action)
    return action !== null || current.modal !== null
  }
  context.keymap.layer(() => ({
    mode: "global",
    priority: 1, // checked before the host's "Close dialog" layer: Esc in the editor goes one level back instead of closing the window
    target: () => root(),
    commands: EDITOR_KEYS.map((key) => ({ bind: KEY_BINDS[key], title: KEY_TITLES[key], group: GROUP, run: () => press(key) })),
  }))

  // ---- mouse: mouse-down on a panel focuses it; on a button — mouse-down arms it, mouse-up on it moves the focus and presses ----
  const click = (stop: Focus | null, action: Action): { onMouseDown: () => void; onMouseUp: () => void } => {
    const go = (): void => {
      if (stop) focusTo(stop)
      dispatch(action)
    }
    return {
      onMouseDown: () => {
        armed = go
      },
      onMouseUp: () => {
        if (armed !== go) return // released here after a text selection — not a click
        armed = undefined
        go()
      },
    }
  }

  // ---- what the screens draw ----
  const screen = () => state().screen
  const draft = () => {
    const s = screen()
    return s.kind === "profiles" ? undefined : s.draft
  }
  const title = (): string => {
    const s = screen()
    const d = draft()
    if (s.kind === "profiles") return "agent-profiles"
    return s.kind === "agents"
      ? `Profile "${d?.name.trim() || "…"}"${d?.isNew ? " · new" : ` · ${d?.key}`}`
      : `${d?.isNew ? "(new profile)" : d?.key} › ${s.agent}`
  }
  const status = createMemo(() => statusLine(state()))
  const terminal = useTerminalDimensions()
  /** Rows of the agents list: all server agents while the window fits the terminal; otherwise as many as fit (a window around the cursor plus a counter). */
  const agentListRows = (): number => {
    const count = state().serverAgents.status === "ready" ? agentRows(state()).length : AGENTS_ROWS_LOADING
    return Math.max(1, Math.min(count, terminal().height - AGENTS_SCREEN_ROWS))
  }
  const statusColor = (): Color => {
    const kind = status().state
    return kind === "error" ? theme.text.feedback.error.base : kind === "dirty" ? theme.text.feedback.warning.base : theme.text.feedback.success.base
  }
  const profilesScreen = (): JSX.Element => (
    <>
      <Panel title="Profile" focused={state().focus === "list"} rows={PANEL_ROWS.profiles} onMouseDown={() => focusTo("list")}>
        <Show when={profileRows(state()).length > 0} fallback={<Line text={EMPTY_PROFILES} fg={theme.text.muted} />}>
          <List
            items={profileRows(state()).map((row) => ({ text: `${row.active ? "⚡" : " "} ${row.text}` }))}
            cursor={screen().cursor}
            capacity={PANEL_ROWS.profiles}
          />
        </Show>
      </Panel>
      <box flexDirection="row" columnGap={1}>
        <Button label="+ New" focused={state().focus === "btn:new"} {...click("btn:new", { type: "enter" })} />
        <Button label="Delete" focused={state().focus === "btn:delete"} {...click("btn:delete", { type: "enter" })} />
        <Button label="Set active" focused={state().focus === "btn:activate"} {...click("btn:activate", { type: "enter" })} />
      </box>
    </>
  )
  const agentsScreen = (): JSX.Element => (
    <>
      <box flexDirection="row">
        <Show when={draft()?.isNew} fallback={<box />}>
          <Field
            title="Key (letters, digits, hyphen)"
            focused={state().focus === "key"}
            value={draft()?.key}
            width={KEY_FIELD_WIDTH}
            marginRight={2}
            setRef={setKeyInput}
            onInput={(value) => dispatch({ type: "key.input", value })}
            onMouseDown={() => focusTo("key")}
          />
        </Show>
        <Field
          title="Name"
          focused={state().focus === "name"}
          value={draft()?.name}
          setRef={setNameInput}
          onInput={(value) => dispatch({ type: "name.input", value })}
          onMouseDown={() => focusTo("name")}
        />
      </box>
      <Panel title="Server agents" focused={state().focus === "agents"} rows={agentListRows()} onMouseDown={() => focusTo("agents")}>
        <Source status={state().serverAgents} loading="Loading agents…" failed="! Failed to load agents: ">
          <List
            items={agentRows(state()).map((row) => ({ text: row.text, dim: !row.inProfile }))}
            cursor={screen().cursor}
            capacity={agentListRows()}
          />
        </Source>
      </Panel>
      <box flexDirection="row">
        <Button label="Save" focused={state().focus === "btn:save"} {...click("btn:save", { type: "enter" })} />
      </box>
    </>
  )
  const agentScreen = (): JSX.Element => (
    <>
      <box flexDirection="row" columnGap={2}>
        <Panel
          title="Agent settings"
          focused={state().focus === "fields"}
          rows={PANEL_ROWS.options}
          width={FIELD_PANEL_WIDTH}
          onMouseDown={() => focusTo("fields")}
        >
          <List
            items={fieldRows(state()).map((row) => ({ text: row.label.padEnd(12) + row.value }))}
            cursor={screen().field}
            capacity={FIELD_ROWS}
          />
        </Panel>
        <Panel title="Options" focused={state().focus === "options"} rows={PANEL_ROWS.options} onMouseDown={() => focusTo("options")}>
          <Source status={state().catalog} loading="Loading models…" failed="! Failed to load models: ">
            <Show when={optionRows(state()).length > 0} fallback={<Line text={NO_OPTIONS} fg={theme.text.muted} />}>
              <List items={optionRows(state()).map(optionLine)} cursor={state().optionCursor} capacity={PANEL_ROWS.options} />
            </Show>
          </Source>
        </Panel>
      </box>
      <box flexDirection="row">
        <Button label="Done" focused={state().focus === "btn:done"} {...click("btn:done", { type: "enter" })} />
      </box>
    </>
  )
  const modalView = createMemo(() => {
    const modal = state().modal
    if (!modal) return undefined
    return modal.kind === "confirm-leave"
      ? {
          title: "Save changes?",
          message: draft()?.isNew ? "The new profile is not saved yet. Save before leaving?" : "The profile has unsaved changes. Save before leaving?",
          choices: LEAVE_CHOICES,
          labels: LEAVE_LABELS,
        }
      : {
          title: `Delete "${state().profiles[modal.key]?.name ?? modal.key}"?`,
          message: "The profile is removed from profiles.json.",
          choices: DELETE_CHOICES,
          labels: DELETE_LABELS,
        }
  })

  return (
    <ThemeContext.Provider value={theme}>
      <box
        ref={setRoot}
        focusable
        width="100%" // a row in the host window's frame does not stretch: without an explicit width the root would be only as wide as its content
        border
        borderStyle="single"
        title={` ${clean(title())} `}
        borderColor={theme.border.base}
        titleColor={theme.text.muted}
        backgroundColor={theme.background.raised.base}
        flexDirection="column"
        position="relative"
        onMouseUp={() => {
          armed = undefined
        }}
      >
        <Switch>
          <Match when={screen().kind === "profiles"}>{profilesScreen()}</Match>
          <Match when={screen().kind === "agents"}>{agentsScreen()}</Match>
          <Match when={screen().kind === "agent"}>{agentScreen()}</Match>
        </Switch>
        {/* the gap before the status row is an explicit element: in a column with a gap, the placeholder of the question modal
            (it is always last) would leave an empty row above the bottom frame */}
        <box height={1} />
        <box flexDirection="row" columnGap={2}>
          <Line text={status().text} fg={statusColor()} wrap />
          <text flexShrink={0} fg={theme.text.muted}>
            {HINTS[screen().kind]}
          </text>
        </box>
        <Show when={modalView()} keyed fallback={<box />}>
          {(modal) => (
            <box {...OVERLAY} backgroundColor={DIM}>
              <box
                border
                borderStyle="single"
                borderColor={theme.hue.accent[200]}
                backgroundColor={theme.background.raised.base}
                minWidth={MODAL_MIN_WIDTH}
                paddingLeft={2}
                paddingRight={2}
                flexDirection="column"
              >
                <text truncate wrapMode="none" attributes={TextAttributes.BOLD}>
                  {clean(modal.title)}
                </text>
                <text truncate wrapMode="none" fg={theme.text.muted}>
                  {clean(modal.message)}
                </text>
                <box flexDirection="row" columnGap={1}>
                  <Index each={modal.choices}>
                    {(choice) => (
                      <Button
                        label={modal.labels[choice()]}
                        focused={state().modal?.pick === choice()}
                        {...click(null, { type: "modal.confirm", pick: choice() })}
                      />
                    )}
                  </Index>
                </box>
                <text truncate wrapMode="none" fg={theme.text.muted}>
                  {MODAL_HINT}
                </text>
              </box>
            </box>
          )}
        </Show>
      </box>
    </ThemeContext.Provider>
  )
}
