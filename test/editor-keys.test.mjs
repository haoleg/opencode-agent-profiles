// Key → action of the profile editor (editor-keys.ts) and the TUI context contract (tui-contracts.ts).
// Does not depend on OpenCode or rendering; what the screen draws is not covered here.
import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import * as E from "../src/editor-state.ts"
import * as K from "../src/editor-keys.ts"
import * as C from "../src/tui-contracts.ts"
import * as P from "../src/profiles.mjs"

// fixtures — as in editor-state.test.mjs

const SEED = {
  "alpha-only": {
    name: "Provider A only",
    agents: {
      plan: { model: "provider-a/model-large", variant: "high" },
      build: { model: "provider-a/model-large", variant: "low", escalate: ["high", "max"] },
      general: { model: "provider-a/model-small", variant: "low", escalate: ["high", "max"] },
      explore: { model: "provider-a/model-small", variant: "low", escalate: ["high", "max"] },
    },
  },
  "alpha-beta": {
    name: "Mixed",
    agents: {
      plan: { model: "provider-a/model-large", variant: "high" },
      build: { model: "provider-a/model-large", variant: "low", escalate: ["high", "max"] },
      general: { model: "provider-b/nested/model-small", variant: "low", escalate: ["medium", "high"] },
      explore: { model: "provider-b/nested/model-small", variant: "low", escalate: ["medium", "high"] },
    },
  },
  "beta-only": {
    name: "Provider B only",
    agents: {
      plan: { model: "provider-b/nested/model-small", variant: "high" },
      build: { model: "provider-b/nested/model-small", variant: "medium", escalate: ["high"] },
      general: { model: "provider-b/nested/model-small", variant: "low", escalate: ["medium", "high"] },
      explore: { model: "provider-b/nested/model-small", variant: "low", escalate: ["medium", "high"] },
    },
  },
}
const PROFILES = P.parseProfiles(JSON.stringify(SEED)).profiles
const CATALOG = [
  { providerID: "provider-a", id: "model-large", name: "Model Large", enabled: true, variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
  { providerID: "provider-b", id: "nested/model-small", name: "Model Small", enabled: true, variants: ["low", "medium", "high"] },
  { providerID: "provider-b", id: "nested/model-small-noreasoning", name: "Model Small no reasoning", enabled: true, variants: [] },
]
const AGENTS = [
  { id: "build", hidden: false },
  { id: "general", hidden: false },
  { id: "explore", hidden: false },
  { id: "plan", hidden: false },
]

// Helpers: start with loaded references and the file; actions — objects, as in editor-state.test.mjs

const step = (state, action) => E.reduce(state, typeof action === "string" ? { type: action } : action)
const stepAll = (state, actions) => actions.reduce(step, state)
const start = (...actions) =>
  stepAll(E.initialState(), [
    { type: "catalog.loaded", catalog: CATALOG },
    { type: "agents.loaded", agents: AGENTS },
    { type: "file.changed", profiles: PROFILES, activeKey: "alpha-beta", fileText: P.serializeProfiles(PROFILES), warnings: [] },
    ...actions,
  ])
const tab = { type: "focus", delta: 1 }
const backtab = { type: "focus", delta: -1 }
const down = { type: "cursor", delta: 1 }
const up = { type: "cursor", delta: -1 }
const right = { type: "side", dir: 1 }
const left = { type: "side", dir: -1 }
const name = (value) => ({ type: "name.input", value })
// The screens and focuses the editor has
const openAgent = (...actions) => start("enter", "enter", ...actions) // alpha-beta › build
const KEYS = [...K.EDITOR_KEYS]
/** Action types — the closed union Action from editor-state.ts: a typo in the type would pass silently (reduce would return state). */
const ACTION_TYPES = [
  "catalog.loaded",
  "catalog.failed",
  "agents.loaded",
  "agents.failed",
  "file.changed",
  "cursor",
  "focus",
  "side",
  "enter",
  "space",
  "back",
  "modal.move",
  "modal.confirm",
  "name.input",
  "key.input",
  "save.done",
  "save.failed",
  "effects.drained",
]

// binds

test("EDITOR_KEYS and KEY_BINDS — one set of nine keys; the names — as in the TUI keymap, no Ctrl+S (not bound) and no \"?\" (there is no help)", () => {
  assert.deepEqual(KEYS, ["tab", "shift+tab", "up", "down", "left", "right", "escape", "return", "space"])
  assert.deepEqual(Object.keys(K.KEY_BINDS).sort(), [...KEYS].sort())
  assert.deepEqual(Object.keys(K.KEY_TITLES).sort(), [...KEYS].sort()) // every key of the layer has a title for the host's hints
  assert.deepEqual(
    KEYS.map((key) => K.KEY_BINDS[key]),
    ["tab", "shift+tab", "up", "down", "left", "right", "escape", "return", "space"],
  )
  assert.ok(KEYS.every((key) => !K.KEY_BINDS[key].split(",").some((bind) => /ctrl|alt|meta|super/.test(bind))), "the terminal's modifier keys are not bound")
})

// a screen without a modal or an input field

test("Tab / Shift+Tab — the focus forward / back; Esc — one level back; Enter — confirm (steps 1–3 of the mock-up)", () => {
  const s = start()
  assert.deepEqual(K.keyToAction(s, "tab"), tab)
  assert.deepEqual(K.keyToAction(s, "shift+tab"), backtab)
  assert.deepEqual(K.keyToAction(s, "escape"), { type: "back" })
  assert.deepEqual(K.keyToAction(s, "return"), { type: "enter" })
  assert.equal(step(s, K.keyToAction(s, "return")).screen.kind, "agents")
  assert.equal(step(s, K.keyToAction(s, "tab")).focus, "btn:new")
})

test("↑ ↓ — the cursor, ← → — between the list and the buttons; the signs coincide with editor-state", () => {
  const s = start()
  assert.deepEqual(K.keyToAction(s, "up"), up)
  assert.deepEqual(K.keyToAction(s, "down"), down)
  assert.deepEqual(K.keyToAction(s, "left"), left)
  assert.deepEqual(K.keyToAction(s, "right"), right)
  assert.equal(step(s, K.keyToAction(s, "down")).screen.cursor, 1)
  assert.equal(step(s, K.keyToAction(s, "right")).focus, "btn:new")
})

test("Space — an action on a button and on the agents' list; on the other stops not ours", () => {
  const space = { type: "space" }
  assert.equal(step(start(), tab).focus, "btn:new")
  assert.deepEqual(K.keyToAction(start(tab), "space"), space) // "+ New"
  assert.deepEqual(K.keyToAction(start(tab, tab), "space"), space) // "Delete"
  assert.deepEqual(K.keyToAction(start("enter"), "space"), space) // the agents' list (the default focus)
  assert.deepEqual(K.keyToAction(start("enter", tab), "space"), space) // "Save"
  assert.deepEqual(K.keyToAction(openAgent(tab, tab), "space"), space) // "Done"
  for (const [label, state] of [
    ["the profile list", start()],
    ["Name", start("enter", tab, tab)],
    ["the agent's fields", openAgent()],
    ["options", openAgent(right)],
  ])
    assert.equal(K.keyToAction(state, "space"), null, label)
  // Shift+Tab from "+ New" — back to the list, where Space already does nothing
  assert.equal(K.keyToAction(step(start(tab), backtab), "space"), null)
})

test("Esc from the profile list orders an exit (the exit effect), from a profile without edits — back to the list", () => {
  const back = K.keyToAction(start(), "escape")
  assert.deepEqual(step(start(), back).pending, [{ kind: "exit" }])
  assert.equal(stepAll(start("enter"), [K.keyToAction(start("enter"), "escape")]).screen.kind, "profiles")
})

// an input field

test("in an input field Tab / Shift+Tab go around the stops, Esc — back, Enter — does nothing (onKey of the mock-up: in the field you type as usual)", () => {
  const keyField = start(tab, "enter") // a new profile: the focus "Key"
  const nameField = start(tab, "enter", tab)
  const existingName = start("enter", tab, tab) // "Name" of an existing profile
  assert.deepEqual([keyField.focus, nameField.focus, existingName.focus], ["key", "name", "name"])
  for (const at of [keyField, nameField, existingName]) {
    assert.deepEqual(K.keyToAction(at, "tab"), tab, at.focus)
    assert.deepEqual(K.keyToAction(at, "shift+tab"), backtab, at.focus)
    assert.deepEqual(K.keyToAction(at, "escape"), { type: "back" }, at.focus)
    assert.equal(K.keyToAction(at, "return"), null, at.focus)
  }
  assert.equal(step(keyField, K.keyToAction(keyField, "tab")).focus, "name")
  assert.equal(step(existingName, K.keyToAction(existingName, "tab")).focus, "agents")
  assert.equal(step(nameField, K.keyToAction(nameField, "shift+tab")).focus, "key")
})

test("in an input field Enter, space and the arrows — not ours: the text field owns the character keys", () => {
  for (const at of [start(tab, "enter"), start(tab, "enter", tab), start("enter", tab, tab)])
    for (const key of ["return", "space", "up", "down", "left", "right"]) assert.equal(K.keyToAction(at, key), null, `${at.focus}: ${key}`)
})

// a modal

test("the leave modal: Tab/→ and Shift+Tab/← move the pick around the ring, Enter confirms the current pick, Esc closes; ↑↓ Space — swallowed", () => {
  const asked = start("enter", name("X"), "back") // confirm-leave, the pick "Save"
  assert.deepEqual(asked.modal, { kind: "confirm-leave", pick: "save" })
  assert.deepEqual(K.keyToAction(asked, "tab"), { type: "modal.move", delta: 1 })
  assert.deepEqual(K.keyToAction(asked, "right"), { type: "modal.move", delta: 1 })
  assert.deepEqual(K.keyToAction(asked, "shift+tab"), { type: "modal.move", delta: -1 })
  assert.deepEqual(K.keyToAction(asked, "left"), { type: "modal.move", delta: -1 })
  assert.deepEqual(K.keyToAction(asked, "return"), { type: "modal.confirm", pick: "save" })
  assert.deepEqual(K.keyToAction(asked, "escape"), { type: "back" })
  for (const key of ["up", "down", "space"]) assert.equal(K.keyToAction(asked, key), null, key)
  const cancel = step(asked, K.keyToAction(asked, "left")) // around the ring back — "Cancel"
  assert.equal(cancel.modal.pick, "cancel")
  assert.deepEqual(K.keyToAction(cancel, "return"), { type: "modal.confirm", pick: "cancel" })
  // Enter on "Don't save" closes the modal and discards the draft; Esc closes it, changing nothing
  const discard = step(asked, K.keyToAction(asked, "right"))
  assert.equal(step(discard, K.keyToAction(discard, "return")).screen.kind, "profiles")
  const kept = step(asked, K.keyToAction(asked, "escape"))
  assert.deepEqual([kept.modal, kept.screen.draft.name], [null, "X"])
})

test("the delete modal: the same keys, the initial pick \"Delete\" (ask → pick 0), Enter confirms exactly it", () => {
  const asked = start(tab, tab, "enter") // "Delete" → confirm-delete
  assert.deepEqual(asked.modal, { kind: "confirm-delete", key: "alpha-only", pick: "delete" })
  assert.deepEqual(K.keyToAction(asked, "tab"), { type: "modal.move", delta: 1 })
  assert.deepEqual(K.keyToAction(asked, "left"), { type: "modal.move", delta: -1 })
  assert.deepEqual(K.keyToAction(asked, "return"), { type: "modal.confirm", pick: "delete" })
  assert.deepEqual(K.keyToAction(asked, "escape"), { type: "back" })
  for (const key of ["up", "down", "space"]) assert.equal(K.keyToAction(asked, key), null, key)
  assert.equal(step(asked, K.keyToAction(asked, "escape")).modal, null) // Esc closes the modal, deleting nothing
  const onCancel = step(asked, K.keyToAction(asked, "tab"))
  assert.equal(onCancel.modal.pick, "cancel")
  assert.equal(step(onCancel, K.keyToAction(onCancel, "return")).pending.length, 0) // Enter on "Cancel" deletes nothing
  assert.equal(step(asked, K.keyToAction(asked, "return")).pending[0].kind, "save")
})

test("every action from keyToAction — from the closed union Action and is applied by the reducer; the focus stays a stop of the screen", () => {
  const states = {
    list: start(),
    "btn:new": start(tab),
    "btn:activate": start(tab, tab, tab),
    agents: start("enter"),
    name: start("enter", tab, tab),
    "btn:save": start("enter", tab),
    key: start(tab, "enter"),
    fields: openAgent(),
    options: openAgent(right),
    "btn:done": openAgent(tab, tab),
    "confirm-leave": start("enter", name("X"), "back"),
    "confirm-delete": start(tab, tab, "enter"),
  }
  // which keys in each state are not ours (rules: Space — only a button and the agents' list; Enter — only a button, the list
  // and the fields' panel; in an input field — everything except Tab/Shift+Tab/Esc; behind a modal — everything except Tab/Shift+Tab/←/→/Enter/Esc)
  const typed = ["return", "space", "up", "down", "left", "right"]
  const behindModal = ["up", "down", "space"]
  const foreign = { list: ["space"], "btn:new": [], "btn:activate": [], agents: [], name: typed, "btn:save": [], key: typed, fields: ["space"], options: ["space"], "btn:done": [], "confirm-leave": behindModal, "confirm-delete": behindModal }
  let produced = 0
  for (const [where, state] of Object.entries(states)) {
    assert.equal(E.focusStops(state).includes(state.focus), true, `${where}: the stop itself`)
    for (const key of KEYS) {
      const action = K.keyToAction(state, key)
      if (action === null) {
        assert.ok(foreign[where].includes(key), `${where} + ${key}: the key slipped past the state machine`)
        continue
      }
      produced++
      assert.ok(ACTION_TYPES.includes(action.type), `${where} + ${key}: a foreign type ${action.type}`)
      const next = step(state, action)
      assert.ok(E.focusStops(next).includes(next.focus), `${where} + ${key}: the focus outside the stops`)
    }
  }
  assert.equal(produced, KEYS.length * Object.keys(states).length - Object.values(foreign).reduce((sum, keys) => sum + keys.length, 0))
})

// focus by a click

test("focusDirection: 0 — the stop is already in focus or there is no such stop on the screen; otherwise the shortest side of the ring", () => {
  assert.equal(K.focusDirection(start(), "list"), 0)
  assert.equal(K.focusDirection(openAgent(), "options"), 1) // three stops: forward is closer
  assert.equal(K.focusDirection(openAgent(right), "btn:done"), 1)
  assert.equal(K.focusDirection(openAgent(tab, tab), "options"), -1) // back by one, not forward through two
  assert.equal(K.focusDirection(openAgent(tab, tab), "fields"), 1) // through the edge is closer
  assert.equal(K.focusDirection(start(tab, tab, tab), "btn:delete"), -1)
  assert.equal(K.focusDirection(start(tab, tab, tab), "list"), 1)
  assert.equal(K.focusDirection(start(tab), "btn:activate"), 1) // four stops: two forward or two back — forward
  assert.equal(K.focusDirection(start(tab, tab), "btn:new"), -1)
  assert.equal(K.focusDirection(start(tab, tab), "list"), 1)
  assert.equal(K.focusDirection(start(), "btn:save"), 0) // there is no stop of another screen
  assert.equal(K.focusDirection(openAgent(down, "enter", down), "options"), 0) // Reasoning without variants has no panel
  assert.equal(K.focusDirection(start("enter"), "key"), 0) // "Key" exists only for a new profile
  // in this direction the focus reaches the stop in no more than three steps
  for (const state of [start(), start(tab), start(tab, tab), start("enter"), start("enter", tab), start(tab, "enter"), start(tab, "enter", tab), openAgent(), openAgent(right), openAgent(tab)])
    for (const stop of E.focusStops(state)) {
      let s = state
      for (let i = 0; i < 3 && s.focus !== stop; i++) s = step(s, { type: "focus", delta: K.focusDirection(s, stop) })
      assert.equal(s.focus, stop, `${state.screen.kind}/${state.focus} → ${stop}`)
    }
})

// tui-contracts: parsing unknown at the boundary and the deadline

const fn = () => () => {}
const fullTheme = () =>
  C.THEME_TOKENS.reduce((theme, path) => {
    const keys = path.split(".")
    const leaf = keys.pop()
    keys.reduce((node, key) => (node[key] ??= {}), theme)[leaf] = path
    return theme
  }, {})
const fullContext = () => ({
  renderer: { currentFocusedRenderable: null, requestRender: fn() },
  location: undefined,
  data: { location: { default: fn() } },
  client: { model: { list: fn() }, agent: { list: fn() } },
  theme: fullTheme(),
  keymap: { layer: fn() },
  ui: {
    toast: { show: fn() },
    dialog: { alert: fn(), show: fn(), set: fn(), clear: fn() },
    slot: fn(),
  },
})

test("readTuiContext: the full context passes; without a function it names the missing one; without theme — also an error", () => {
  const context = fullContext()
  assert.equal(C.readTuiContext(context), context)
  assert.throws(() => C.readTuiContext({ ...context, ui: { ...context.ui, dialog: { ...context.ui.dialog, show: 3, clear: 3 } } }), /ui\.dialog\.show, ui\.dialog\.clear/)
  assert.throws(() => C.readTuiContext({ ...context, client: {} }), /client\.model\.list, client\.agent\.list/)
  assert.throws(() => C.readTuiContext({ ...context, theme: undefined }), /missing theme/)
  for (const garbage of [null, undefined, "tui", 42, []]) assert.throws(() => C.readTuiContext(garbage), Error, String(garbage))
})

test("THEME_TOKENS: every used token — a leaf of the theme (not a group), the list without duplicates; pathValue reads the path or undefined", () => {
  const theme = fullTheme()
  assert.equal(new Set(C.THEME_TOKENS).size, C.THEME_TOKENS.length)
  for (const path of C.THEME_TOKENS) assert.equal(C.pathValue(theme, path), path, path)
  assert.equal(C.pathValue(theme, "text.accent"), undefined) // the accent group is absent
  assert.equal(C.pathValue(theme, "text.base.more"), undefined)
  assert.equal(C.pathValue(null, "text.base"), undefined)
  assert.equal(C.pathValue({ a: { b: [1, 2] } }, "a.b.1"), 2)
})

test("readProfiles: the profiles after parseProfiles pass in full, the junk is dropped, not an object — empty", () => {
  assert.deepEqual(C.readProfiles(PROFILES), PROFILES)
  assert.deepEqual(
    C.readProfiles({ ok: { name: "Whole", agents: {} }, noName: { agents: {} }, noAgents: { name: "No agents" }, str: "x", nul: null }),
    { ok: { name: "Whole", agents: {} } },
  )
  for (const garbage of [undefined, null, "x", 5, []]) assert.deepEqual(C.readProfiles(garbage), {})
})

test("withDeadline: the response made it — we get it; it did not — an error with the call's name and the deadline; the original error arrives as is", async () => {
  assert.equal(await C.withDeadline(Promise.resolve(42), 1000, "model.list"), 42)
  await assert.rejects(C.withDeadline(Promise.reject(new Error("network")), 1000, "model.list"), /network/)
  await assert.rejects(C.withDeadline(new Promise(() => {}), 20, "model.list"), /model\.list: no response within 20 ms/)
  // the deadline is removed: a timer after the response does not hold the process
  const timers = () => process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length
  const before = timers()
  await C.withDeadline(new Promise((done) => setTimeout(done, 5)), 60_000, "agent.list")
  await new Promise((done) => setTimeout(done, 5))
  assert.equal(timers(), before)
})

test("editor-keys.ts without I/O: imports only the state machine, without any and without dynamic imports", async () => {
  const source = await readFile(new URL("../src/editor-keys.ts", import.meta.url), "utf8")
  const imports = [...source.matchAll(/^import\s+.*?from\s+"([^"]+)"/gm)].map((match) => match[1])
  assert.deepEqual(imports, ["./editor-state.ts"])
  assert.doesNotMatch(source, /\bany\b/)
  assert.doesNotMatch(source, /\bnode:|require\(|import\(/)
})
