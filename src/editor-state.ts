// editor-state.ts — the state machine of the agent-profiles TUI profile editor: three screens, focus, modals, the effects queue.
// Pure functions: no I/O, JSX or rendering (that is editor.tsx/tui.tsx). The reducer decides and orders side effects
// as effects in state.pending; editor.tsx executes them and drains them with actions save.done / save.failed / effects.drained.
// Behavior is defined by the state machine in this file; test/editor-state.test.mjs is its reference. Visuals and texts follow
// the original mock-up, which is not shipped. Profile data goes through profiles.mjs. Only erasable typing — the file is loaded by Node itself, which strips the types, like contracts.ts.

import { errorMessage } from "./contracts.ts"
import {
  agentFields,
  describe,
  draftFromProfile,
  draftNew,
  fieldOptions,
  serializeProfiles,
  setBaseVariant,
  setModel,
  setProvider,
  splitRef,
  toggleAgent,
  toggleEscalation,
  toProfile,
  validateDraft,
  variantsOf,
} from "./profiles.mjs"

// ---- profiles.mjs data (JS without type declarations — the forms are described here structurally) ----
export type Row = { model: string; variant?: string; escalate?: string[] } // a profiles.json row after parseProfiles
export type Profile = { name: string; agents: Record<string, Row> }
export type Profiles = Record<string, Profile>
export type DraftRow = { model: string; variant: string; escalate: string[] } // in the draft variant and escalate are always present
export type Draft = { key: string; name: string; isNew: boolean; agents: Record<string, DraftRow> }
export type FieldId = "provider" | "model" | "reasoning" | "escalation"
// The catalog — as it comes from model.list; variants are an array (objects or strings) or a dictionary.
export type CatalogModel = {
  providerID: string
  id: string
  name: string
  enabled?: boolean
  variants?: ReadonlyArray<unknown> | Record<string, unknown>
}
export type Catalog = CatalogModel[]

// ---- server references ----
export type Loaded<T> = { status: "loading" } | { status: "ready"; value: T } | { status: "error"; message: string }

// ---- screens, focus, modals ----
export type Screen =
  | { kind: "profiles"; cursor: number }
  | { kind: "agents"; draft: Draft; original: string; cursor: number }
  | { kind: "agent"; draft: Draft; original: string; agent: string; field: number }
type DraftScreen = Exclude<Screen, { kind: "profiles" }> // the draft lives only inside agents/agent
type ProfilesScreen = Extract<Screen, { kind: "profiles" }>
type AgentsScreen = Extract<Screen, { kind: "agents" }>
type AgentScreen = Extract<Screen, { kind: "agent" }>

export type ProfilesFocus = "list" | "btn:new" | "btn:delete" | "btn:activate"
export type AgentsFocus = "key" | "name" | "agents" | "btn:save" // key — only for a new profile
export type AgentFocus = "fields" | "options" | "btn:done" // options — only when the field has variants
export type Focus = ProfilesFocus | AgentsFocus | AgentFocus

export type LeaveChoice = "save" | "discard" | "cancel"
export type DeleteChoice = "delete" | "cancel"
export type Modal =
  | null
  | { kind: "confirm-leave"; pick: LeaveChoice }
  | { kind: "confirm-delete"; key: string; pick: DeleteChoice }
export const LEAVE_CHOICES: readonly LeaveChoice[] = ["save", "discard", "cancel"]
export const DELETE_CHOICES: readonly DeleteChoice[] = ["delete", "cancel"]
/** The modal opens with the first choice selected (ask → pick 0 in the mock-up): "Save" in the leave modal, "Delete" in the delete modal. */
const FIRST_CHOICE = 0

// ---- effects: ordered by the reducer, executed by editor.tsx ----
export type Effect =
  | { kind: "save"; profiles: Profiles; expected: string } // expected — the text of the file the editor read: the freshness check
  | { kind: "writeMarker"; key: string | null } // null — unset the active profile
  | { kind: "toast"; message: string }
  | { kind: "exit" } // close the editor window

// ---- actions ----
export type Action =
  | { type: "catalog.loaded"; catalog: unknown } // the model.list response as-is — the reducer parses it
  | { type: "catalog.failed"; error: unknown }
  | { type: "agents.loaded"; agents: unknown } // the agent.list response as-is
  | { type: "agents.failed"; error: unknown }
  | { type: "file.changed"; profiles: Profiles; activeKey: string | null; fileText: string; warnings: string[] } // the file and the marker were re-read
  | { type: "cursor"; delta: 1 | -1 }
  | { type: "focus"; delta: 1 | -1 }
  | { type: "side"; dir: 1 | -1 }
  | { type: "enter" }
  | { type: "space" }
  | { type: "back" }
  | { type: "modal.move"; delta: 1 | -1 }
  | { type: "modal.confirm"; pick: unknown } // the modal's choice comes from the UI — checked by its shape
  | { type: "name.input"; value: string }
  | { type: "key.input"; value: string }
  | { type: "save.done" }
  | { type: "save.failed"; message: string }
  | { type: "effects.drained" }

export type State = {
  screen: Screen
  modal: Modal
  focus: Focus
  catalog: Loaded<Catalog>
  serverAgents: Loaded<string[]> // the server's visible agents in server order
  profiles: Profiles // the saved state of the file
  activeKey: string | null
  fileText: string // the text of profiles.json the editor read last
  optionCursor: number | null // the right panel's cursor: the row ▸ is visible without focus (as in the mock-up); null — the field has no variants
  error: string
  pending: Effect[]
  leaveAfterSave: boolean
  inFlight: { profiles: Profiles; key: string | null } | null // the ordered save: key — the draft it refers to; null — a profile deletion
}

export function initialState(): State {
  return {
    screen: { kind: "profiles", cursor: 0 },
    modal: null,
    focus: "list",
    catalog: { status: "loading" },
    serverAgents: { status: "loading" },
    profiles: {},
    activeKey: null,
    fileText: "",
    optionCursor: null,
    error: "",
    pending: [],
    leaveAfterSave: false,
    inFlight: null,
  }
}

// ---- derived rows: the TSX only draws them ----
export type ProfileRow = { key: string; text: string; active: boolean; cursor: boolean }
export type AgentRow = { id: string; inProfile: boolean; text: string; cursor: boolean }
export type FieldRow = { id: FieldId; label: string; value: string; cursor: boolean }
export type OptionRow = { text: string; committed: boolean; base: boolean; cursor: boolean }
export type StatusLine = { state: "error" | "dirty" | "saved"; text: string }

const SAVED = "saved"
const ID_COLUMN = 10 // the width of the agent id column, as in the mock-up
const NAME_COLUMN = 28 // the profile name in the list, as in the mock-up
const FIELD_IDS = ["provider", "model", "reasoning", "escalation"] as const satisfies readonly FieldId[]
const NOT_IN_PROFILE = "— not in profile"
const NO_MODELS = "—"

/** Like pad in the mock-up: pads with spaces up to width, longer — cut without an ellipsis. */
const pad = (text: string, width: number): string => (text.length >= width ? text.slice(0, width) : text + " ".repeat(width - text.length))

export function profileRows(state: State): ProfileRow[] {
  return Object.entries(state.profiles).map(([key, profile], i) => ({
    key,
    text: profileText(profile),
    active: key === state.activeKey,
    cursor: state.screen.kind === "profiles" && i === state.screen.cursor,
  }))
}

/** A profile list row (profileText of the mock-up): name up to 28, number of agents, unique models via " + " or "—". */
function profileText(profile: Profile): string {
  const rows = Object.values(profile.agents)
  const models = [...new Set(rows.map((row) => splitRef(row.model)[1].split("/").pop()))].join(" + ")
  return `${pad(profile.name, NAME_COLUMN)}${rows.length} agents  ·  ${models || NO_MODELS}`
}

export function agentRows(state: State): AgentRow[] {
  const screen = state.screen
  if (screen.kind !== "agents") return []
  return visibleAgents(state).map((id, i) => {
    // hasOwn: the agent name comes from the server — "__proto__" must not be read as a profile agent
    const inProfile = Object.hasOwn(screen.draft.agents, id)
    return {
      id,
      inProfile,
      text: `${inProfile ? "✓" : "☐"} ${pad(id, ID_COLUMN)}${inProfile ? describe(screen.draft.agents[id], catalogOf(state)) : NOT_IN_PROFILE}`,
      cursor: i === screen.cursor,
    }
  })
}

export function fieldRows(state: State): FieldRow[] {
  const screen = state.screen
  if (screen.kind !== "agent") return []
  const fields: { id: FieldId; label: string; value: string }[] = agentFields(rowOf(screen), catalogOf(state))
  return fields.map((field, i) => ({ ...field, cursor: i === screen.field }))
}

export function optionRows(state: State): OptionRow[] {
  const screen = state.screen
  if (screen.kind !== "agent") return []
  return fieldOptionsOf(screen, catalogOf(state)).map((option, i) => ({
    text: option.text,
    committed: option.base === true || option.committed === true, // the escalation's base counts as the field's current value
    base: option.base === true,
    cursor: i === state.optionCursor,
  }))
}

/** The Tab stops of the current screen in visit order. */
export function focusStops(state: State): Focus[] {
  const screen = state.screen
  switch (screen.kind) {
    case "profiles":
      return ["list", "btn:new", "btn:delete", "btn:activate"]
    case "agents":
      return screen.draft.isNew ? ["key", "name", "agents", "btn:save"] : ["name", "agents", "btn:save"]
    case "agent":
      return fieldOptionsOf(screen, catalogOf(state)).length ? ["fields", "options", "btn:done"] : ["fields", "btn:done"]
  }
}

/** "Unsaved": the draft's profile differs from what was in the file when it was opened (for a new profile — always). */
export function dirty(state: State): boolean {
  const screen = state.screen
  return screen.kind !== "profiles" && JSON.stringify(toProfile(screen.draft)) !== screen.original
}

export function statusLine(state: State): StatusLine {
  if (state.error) return { state: "error", text: state.error }
  return dirty(state) ? { state: "dirty", text: "* unsaved" } : { state: "saved", text: SAVED }
}

// ---- reducer ----

const ENVIRONMENT = ["catalog.loaded", "catalog.failed", "agents.loaded", "agents.failed", "file.changed", "save.done", "save.failed", "effects.drained"] as const
type EnvironmentAction = Extract<Action, { type: (typeof ENVIRONMENT)[number] }>
const isEnvironment = (action: Action): action is EnvironmentAction => ENVIRONMENT.some((type) => type === action.type)

export function reduce(state: State, action: Action): State {
  // Environment events are handled even with an open modal: losing file.changed or save.done would desynchronize the state with the file.
  if (isEnvironment(action)) return environment(state, action)
  if (state.modal) return behindModal(state, action)
  const screen = state.screen
  switch (action.type) {
    case "modal.move":
    case "modal.confirm":
      return state // no modal — nothing to confirm
    case "back":
      return back(state)
    case "cursor":
      return moveCursor(state, action.delta)
    case "focus": {
      const stops = focusStops(state)
      return withFocus(state, cycled(stops, stops.indexOf(state.focus), action.delta))
    }
    case "side":
      return side(state, action.dir)
    case "enter":
      return press(state)
    case "space":
      return screen.kind === "agents" && state.focus === "agents" ? toggleAgentAt(state, screen) : isButton(state.focus) ? press(state) : state
    case "name.input":
      return screen.kind === "profiles" ? state : editDraft(state, { name: action.value })
    case "key.input":
      return screen.kind === "profiles" ? state : editDraft(state, { key: action.value })
  }
}

/** A modal is open: nothing reaches the screen except ← → Tab Enter Esc (everything else is swallowed); Esc = cancel. */
function behindModal(state: State, action: Exclude<Action, EnvironmentAction>): State {
  switch (action.type) {
    case "modal.move":
      return movePick(state, action.delta)
    case "modal.confirm":
      return confirmPick(state, action.pick)
    case "back":
      return { ...state, modal: null }
    case "cursor":
    case "focus":
    case "side":
    case "enter":
    case "space":
    case "name.input":
    case "key.input":
      return state
  }
}

function movePick(state: State, delta: 1 | -1): State {
  const modal = state.modal
  if (modal?.kind === "confirm-leave") return { ...state, modal: { ...modal, pick: cycled(LEAVE_CHOICES, LEAVE_CHOICES.indexOf(modal.pick), delta) } }
  if (modal?.kind === "confirm-delete") return { ...state, modal: { ...modal, pick: cycled(DELETE_CHOICES, DELETE_CHOICES.indexOf(modal.pick), delta) } }
  return state
}

/** The choice comes from the UI (a click on a button, Enter) — checked by shape: a foreign value does not close the modal. */
function confirmPick(state: State, pick: unknown): State {
  const modal = state.modal
  if (modal?.kind === "confirm-leave") return isOneOf(pick, LEAVE_CHOICES) ? confirmLeave(state, pick) : state
  if (modal?.kind === "confirm-delete") return isOneOf(pick, DELETE_CHOICES) ? confirmDelete(state, modal, pick) : state
  return state
}

function confirmLeave(state: State, pick: LeaveChoice): State {
  const screen = state.screen
  const closed = { ...state, modal: null }
  switch (pick) {
    case "cancel":
      return closed
    case "discard":
      return { ...closed, error: "", ...toProfiles(state, screen.kind === "profiles" ? "" : screen.draft.key) }
    case "save":
      return screen.kind === "profiles" ? closed : orderSave(closed, screen, true)
  }
}

function confirmDelete(state: State, modal: { kind: "confirm-delete"; key: string; pick: DeleteChoice }, pick: DeleteChoice): State {
  if (pick === "cancel") return { ...state, modal: null }
  const keys = Object.keys(state.profiles)
  const rest: Profiles = { ...state.profiles }
  delete rest[modal.key]
  const wasActive = state.activeKey === modal.key
  // activeKey is updated by file.changed: the marker is written by the effect's executor
  const marker: Effect[] = wasActive ? [{ kind: "writeMarker", key: null }] : []
  return {
    ...state,
    modal: null,
    profiles: rest,
    inFlight: { profiles: rest, key: null },
    screen: { kind: "profiles", cursor: 0 }, // the list's cursor — on the first profile (cur.list = undefined in the mock-up)
    pending: [
      ...state.pending,
      { kind: "save", profiles: rest, expected: state.fileText },
      ...marker,
      { kind: "toast", message: "Profile deleted" },
    ],
  }
}

/** Environment events: the server's responses, a re-read file, the result of an ordered save, the effects queue. */
function environment(state: State, action: EnvironmentAction): State {
  switch (action.type) {
    case "catalog.loaded":
      return refocused({ ...state, catalog: { status: "ready", value: parseCatalog(action.catalog) } })
    case "catalog.failed": {
      const message = errorMessage(action.error)
      return refocused({ ...state, catalog: { status: "error", message }, error: message })
    }
    case "agents.loaded":
      return { ...state, serverAgents: { status: "ready", value: parseAgents(action.agents) } }
    case "agents.failed": {
      const message = errorMessage(action.error)
      return { ...state, serverAgents: { status: "error", message }, error: message }
    }
    case "file.changed":
      // the draft is not discarded: the file changed externally, and the editor holds the user's edits
      return {
        ...state,
        profiles: action.profiles,
        activeKey: action.activeKey,
        fileText: action.fileText,
        // a broken profiles.json must not look like "no profiles"; shortcut: the warning lives in error until the next screen action, there is no separate field — extract it if it should persist longer
        ...(action.warnings.length ? { error: action.warnings.join("; ") } : {}),
      }
    case "save.done":
      return saveDone(state)
    case "save.failed":
      return { ...state, error: action.message, inFlight: null, leaveAfterSave: false }
    case "effects.drained":
      return state.pending.length ? { ...state, pending: [] } : state
  }
}

/** The catalog may have taken the variants away from a highlighted field — the "options" stop disappears, the focus returns to the first stop of the screen; the options' cursor — the default for new options. */
function refocused(state: State): State {
  const stops = focusStops(state)
  const screen = state.screen
  const realigned: State = screen.kind === "agent" ? { ...state, optionCursor: defaultCursorOf(screen, catalogOf(state)) } : state
  return stops.includes(realigned.focus) ? realigned : withFocus(realigned, stops[0])
}

function saveDone(state: State): State {
  const saved = state.inFlight
  if (!saved) return state
  const name = saved.key === null ? undefined : saved.profiles[saved.key]?.name
  const done: State = {
    ...state,
    profiles: saved.profiles,
    fileText: serializeProfiles(saved.profiles),
    inFlight: null,
    error: "",
    pending: [...state.pending, ...(name === undefined ? [] : [{ kind: "toast", message: `Profile "${name}" saved` }])],
  }
  if (state.leaveAfterSave) return { ...done, leaveAfterSave: false, ...toProfiles(done, saved.key ?? "") }
  const screen = state.screen
  if (saved.key === null || screen.kind === "profiles" || screen.draft.key !== saved.key) return done // we deleted a profile — the open draft has nothing to do with it
  // Saved exactly the profile that is in the effect: edits made while the file was being written stay "unsaved".
  // The focus is not touched (save() of the mock-up does not move it): saving is possible only by the "Save" button, so the focus is on it.
  return { ...done, screen: withDraft(screen, { ...screen.draft, isNew: false }, JSON.stringify(saved.profiles[saved.key])) }
}

// ---- user actions ----

/** Esc: one level back; with an unsaved draft — a confirmation modal first; from the profile list — close the editor window. */
function back(state: State): State {
  const screen = state.screen
  switch (screen.kind) {
    case "profiles":
      return { ...state, pending: [...state.pending, { kind: "exit" }] }
    case "agents":
      if (state.leaveAfterSave) return state // the exit is already ordered: wait for save.done — do not discard the draft and do not ask again
      return dirty(state) ? { ...state, modal: { kind: "confirm-leave", pick: LEAVE_CHOICES[FIRST_CHOICE] } } : { ...state, error: "", ...toProfiles(state, screen.draft.key) }
    case "agent":
      return state.focus === "options"
        ? withFocus(state, "fields")
        : { ...state, ...toAgents(screen.draft, screen.original, Math.max(0, visibleAgents(state).indexOf(screen.agent))) }
  }
}

/** ↑↓: the cursor of the focused list; a cursor shift clears the error (moveCursor of the mock-up). */
function moveCursor(state: State, delta: 1 | -1): State {
  const screen = state.screen
  switch (screen.kind) {
    case "profiles": {
      if (state.focus !== "list") return state
      const cursor = moved(screen.cursor, delta, Object.keys(state.profiles).length)
      return cursor === null ? state : { ...state, error: "", screen: { kind: "profiles", cursor } }
    }
    case "agents": {
      if (state.focus !== "agents") return state
      const cursor = moved(screen.cursor, delta, visibleAgents(state).length)
      return cursor === null ? state : { ...state, error: "", screen: { ...screen, cursor } }
    }
    case "agent": {
      if (state.focus === "fields") {
        const shifted: AgentScreen = { ...screen, field: ringIndex(screen.field, delta, FIELD_IDS.length) }
        return { ...state, error: "", screen: shifted, optionCursor: defaultCursorOf(shifted, catalogOf(state)) } // the field's highlight shifted — on the right the variants of another field
      }
      if (state.optionCursor === null) return state
      const cursor = moved(state.optionCursor, delta, optionRows(state).length)
      return cursor === null ? state : { ...state, error: "", optionCursor: cursor }
    }
  }
}

/** ← →: between the list and the buttons, between the fields and the variants. In an input field the arrows move the caret, so they are not handled there. */
function side(state: State, dir: 1 | -1): State {
  const focus = state.focus
  if (focus === "key" || focus === "name") return state
  const stops = focusStops(state)
  const at = stops.indexOf(focus)
  if (dir === 1) {
    if (focus === "list") return withFocus(state, "btn:new")
    if (focus === "fields") return stops.includes("options") ? withFocus(state, "options") : state
    const next = stops[at + 1]
    return isButton(focus) && next !== undefined && isButton(next) ? withFocus(state, next) : state
  }
  if (focus === "btn:new" && state.screen.kind === "profiles") return withFocus(state, "list")
  if (focus === "options") return withFocus(state, "fields")
  return isButton(focus) && at > 0 ? withFocus(state, stops[at - 1]) : state
}

/** Enter (and Space on a button): what was pressed is decided by the screen and the focus; in input fields Enter does nothing. */
function press(state: State): State {
  const screen = state.screen
  const focus = state.focus
  switch (screen.kind) {
    case "profiles": {
      if (focus === "btn:new") return { ...state, error: "", screen: { kind: "agents", draft: draftNew(keyUnderCursor(state.profiles, screen), state.profiles), original: "", cursor: 0 }, focus: "key", optionCursor: null }
      if (focus !== "list" && focus !== "btn:activate" && focus !== "btn:delete") return state
      const key = keyUnderCursor(state.profiles, screen)
      if (key === undefined) return state // no profiles
      if (focus === "list") {
        const draft: Draft = draftFromProfile(key, state.profiles[key])
        return { ...state, error: "", ...toAgents(draft, JSON.stringify(toProfile(draft)), 0) }
      }
      // activeKey is updated by file.changed: the marker is written by the effect's executor; the toast — as in the mock-up, right after the activation
      if (focus === "btn:activate") {
        return { ...state, pending: [...state.pending, { kind: "writeMarker", key }, { kind: "toast", message: `Profile "${state.profiles[key].name}" is active` }] }
      }
      return { ...state, modal: { kind: "confirm-delete", key, pick: DELETE_CHOICES[FIRST_CHOICE] } }
    }
    case "agents": {
      if (focus === "btn:save") return orderSave(state, screen, false)
      const agent = focus === "agents" ? visibleAgents(state)[screen.cursor] : undefined
      if (agent === undefined) return state
      // an agent outside the profile is first added to the draft — otherwise there is nothing to edit; an invalid name ("__proto__") is not added by toggleAgent
      const draft = Object.hasOwn(screen.draft.agents, agent) ? screen.draft : toggleAgent(screen.draft, agent)
      if (!Object.hasOwn(draft.agents, agent)) return state
      const opened: AgentScreen = { kind: "agent", draft, original: screen.original, agent, field: 0 }
      return { ...state, error: "", screen: opened, focus: "fields", optionCursor: defaultCursorOf(opened, catalogOf(state)) }
    }
    case "agent": {
      if (focus === "fields") return fieldOptionsOf(screen, catalogOf(state)).length ? withFocus(state, "options") : state
      if (focus === "options") {
        const option = state.optionCursor === null ? undefined : fieldOptionsOf(screen, catalogOf(state))[state.optionCursor]
        return option ? commitOption(state, screen, option) : state
      }
      return focus === "btn:done" ? { ...state, ...toAgents(screen.draft, screen.original, Math.max(0, visibleAgents(state).indexOf(screen.agent))) } : state
    }
  }
}

function toggleAgentAt(state: State, screen: AgentsScreen): State {
  const agent = visibleAgents(state)[screen.cursor]
  const draft = agent === undefined ? screen.draft : toggleAgent(screen.draft, agent)
  return draft === screen.draft ? state : { ...state, error: "", screen: withDraft(screen, draft) } // the same name "__proto__": nothing to change
}

/** Input in a field: the draft changes, the error in the status line remains (input of the mock-up only edits the draft); a cursor move, a choice or a save clears it. */
function editDraft(state: State, patch: { name: string } | { key: string }): State {
  const screen = state.screen
  if (screen.kind === "profiles") return state
  return { ...state, screen: withDraft(screen, { ...screen.draft, ...patch }) }
}

/** Enter in the options: a single value is applied and returns to the fields; an escalation level is toggled, the focus stays in the options. */
function commitOption(state: State, screen: AgentScreen, option: FieldOption): State {
  if (!("value" in option)) return state // row 0 of the escalation — the base, not toggled
  const { draft, agent } = screen
  const catalog = catalogOf(state)
  const fieldId = FIELD_IDS[screen.field]
  const next =
    fieldId === "provider" ? setProvider(draft, agent, option.value, catalog)
    : fieldId === "model" ? setModel(draft, agent, option.value, catalog)
    : fieldId === "reasoning" ? setBaseVariant(draft, agent, option.value, catalog)
    : toggleEscalation(draft, agent, option.value, catalog)
  if (fieldId === "escalation") return { ...state, error: "", screen: withDraft(screen, next) }
  const committed = withDraft(screen, next)
  return { ...state, error: "", screen: committed, focus: "fields", optionCursor: defaultCursorOf(committed, catalog) } // a single value was applied — back to the settings
}

/** Order the save of the draft; with leave — go to the profiles when save.done comes. An invalid draft is not saved. */
function orderSave(state: State, screen: DraftScreen, leave: boolean): State {
  const errors: string[] = validateDraft(screen.draft, catalogOf(state), Object.keys(state.profiles))
  if (errors.length) return { ...state, error: errors.join("; ") }
  const profiles = { ...state.profiles, [screen.draft.key]: toProfile(screen.draft) }
  return {
    ...state,
    error: "",
    leaveAfterSave: state.leaveAfterSave || leave,
    inFlight: { profiles, key: screen.draft.key },
    pending: [...state.pending, { kind: "save", profiles, expected: state.fileText }],
  }
}

// ---- transitions between screens: the screen + focus + options' cursor always change together ----
type Navigation = Pick<State, "screen" | "focus" | "optionCursor">

const toProfiles = (state: State, key: string): Navigation => ({
  screen: { kind: "profiles", cursor: Math.max(0, Object.keys(state.profiles).indexOf(key)) }, // the cursor — on the draft's key, if it is in the list
  focus: "list",
  optionCursor: null,
})
const toAgents = (draft: Draft, original: string, cursor: number): Navigation => ({
  screen: { kind: "agents", draft, original, cursor },
  focus: "agents",
  optionCursor: null,
})

/** A focus change: only the focus (the options' cursor lives its own life, like cur.options of the mock-up). */
function withFocus(state: State, focus: Focus): State {
  if (state.focus === focus) return state
  return { ...state, focus }
}

/** The same screen with another draft; original — the JSON of the profile that "unsaved" is compared against. */
const withDraft = <S extends DraftScreen>(screen: S, draft: Draft, original: string = screen.original): S => ({ ...screen, draft, original })

// ---- frequent helpers ----
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const isOneOf = <T extends string>(value: unknown, known: readonly T[]): value is T =>
  typeof value === "string" && known.some((candidate) => candidate === value)
const isButton = (focus: Focus): boolean => focus.startsWith("btn:")
/** The position after a step around a ring of length positions. */
const ringIndex = (index: number, delta: number, length: number): number => (Math.max(index, 0) + delta + length) % length
/** The position after a step around a list with wrap-around; null — the list is empty. */
const moved = (index: number, delta: number, length: number): number | null => (length ? ringIndex(index, delta, length) : null)
/** The element of a ring that is never empty (focus stops, modal buttons). */
const cycled = <T>(items: readonly T[], index: number, delta: number): T => items[ringIndex(index, delta, items.length)]

const catalogOf = (state: State): Catalog => (state.catalog.status === "ready" ? state.catalog.value : [])
const visibleAgents = (state: State): string[] => (state.serverAgents.status === "ready" ? state.serverAgents.value : [])
const keyUnderCursor = (profiles: Profiles, screen: ProfilesScreen): string | undefined => Object.keys(profiles)[screen.cursor]

// the screen's agent is always in the draft: the "Agent" screen opens only after the hasOwn check (press)
const rowOf = (screen: AgentScreen): DraftRow => screen.draft.agents[screen.agent]

/** A row of the right panel from fieldOptions: the base of the escalation (not selectable) or the value of the field. */
type FieldOption = { text: string; committed?: boolean } & ({ base: true } | { base?: false; value: string })
/** The variants of the highlighted field. For a model without variants Reasoning and "Escalation" show "—" (agentFields) — there is no panel for them. */
const fieldOptionsOf = (screen: AgentScreen, catalog: Catalog): FieldOption[] => {
  const row = rowOf(screen)
  const fieldId = FIELD_IDS[screen.field]
  if ((fieldId === "reasoning" || fieldId === "escalation") && variantsOf(catalog, row.model).length === 0) return []
  return fieldOptions(fieldId, row, catalog)
}

/** The options' cursor by default (defaultCursor of the mock-up): in the escalation — the first level above the base, in the others — the current value of the field. */
const defaultOptionCursor = (options: readonly FieldOption[]): number => {
  const at = options[0]?.base ? 1 : options.findIndex((option) => option.committed)
  return Math.max(0, Math.min(at, options.length - 1))
}
/** The options' cursor for the screen's field: by default; null — no variants. */
const defaultCursorOf = (screen: AgentScreen, catalog: Catalog): number | null => {
  const options = fieldOptionsOf(screen, catalog)
  return options.length ? defaultOptionCursor(options) : null
}

/** model.list → the catalog: elements without string providerID/id are dropped; name → id; variants — only an array or a dictionary. */
function parseCatalog(value: unknown): Catalog {
  if (!Array.isArray(value)) return []
  return value.filter(isRecord).flatMap((model): CatalogModel[] => {
    if (typeof model.providerID !== "string" || typeof model.id !== "string") return []
    return [{
      providerID: model.providerID,
      id: model.id,
      name: typeof model.name === "string" ? model.name : model.id,
      enabled: model.enabled !== false,
      variants: Array.isArray(model.variants) || isRecord(model.variants) ? model.variants : [],
    }]
  })
}

/** agent.list → the ids of the visible agents in server order. */
function parseAgents(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter(isRecord).flatMap((agent) => (typeof agent.id === "string" && agent.id !== "" && agent.hidden !== true ? [agent.id] : []))
}
