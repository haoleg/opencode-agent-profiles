// The state machine of the profile editor. Does not depend on OpenCode; rendering is not covered here.
import test from "node:test"
import assert from "node:assert/strict"
import * as E from "../src/editor-state.ts"
import * as P from "../src/profiles.mjs"

// fixtures

// Profiles for the tests, self-contained (test/fixtures/profiles.json holds a slightly different set)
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
// Profiles in the form sent by file.changed; TEXT — the original text of the file (freshness check)
const PROFILES = P.parseProfiles(JSON.stringify(SEED)).profiles
const KEYS = Object.keys(PROFILES)
const TEXT = P.serializeProfiles(PROFILES)

// Catalog as from model.list: variants as objects and strings, a disabled model, a model without variants
const CATALOG = [
  { providerID: "provider-a", id: "model-large", name: "Model Large", enabled: true, variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
  { providerID: "provider-a", id: "model-mid", name: "Model Mid", enabled: true, variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
  { providerID: "provider-a", id: "model-small", name: "Model Small", enabled: true, variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
  { providerID: "provider-b", id: "nested/model-small", name: "Model Small", enabled: true, variants: ["low", "medium", "high"] },
  { providerID: "provider-b", id: "nested/model-small-noreasoning", name: "Model Small no reasoning", enabled: true, variants: [] },
  { providerID: "provider-d", id: "model-12b", name: "Model 12B", enabled: false, variants: [] },
]
// Agents as from agent.list: the visible ones in server order, the hidden ones do not enter the editor
const AGENTS = [
  { id: "build", hidden: false },
  { id: "general", hidden: false },
  { id: "explore", hidden: false },
  { id: "plan", hidden: false },
  { id: "compaction", hidden: true },
  { id: "title", hidden: true },
  { id: "summary", hidden: true },
]

// Helpers: a chain of actions (a string — an action without fields) and a start with the loaded references and file

const step = (state, action) =>
  (typeof action === "function" ? action(state) : [action]).reduce((s, one) => E.reduce(s, typeof one === "string" ? { type: one } : one), state)
const stepAll = (state, actions) => actions.reduce(step, state)
const file = (profiles = PROFILES, activeKey = "alpha-beta", extra = {}) => ({
  type: "file.changed",
  profiles,
  activeKey,
  fileText: P.serializeProfiles(profiles),
  warnings: [],
  ...extra,
})
const start = (...actions) =>
  stepAll(E.initialState(), [{ type: "catalog.loaded", catalog: CATALOG }, { type: "agents.loaded", agents: AGENTS }, file(), ...actions])

const down = { type: "cursor", delta: 1 }
const up = { type: "cursor", delta: -1 }
const tab = { type: "focus", delta: 1 }
const shiftTab = { type: "focus", delta: -1 }
const right = { type: "side", dir: 1 }
const left = { type: "side", dir: -1 }
const key = (value) => ({ type: "key.input", value })
const name = (value) => ({ type: "name.input", value })
const confirm = (pick) => ({ type: "modal.confirm", pick })
const move = (delta = 1) => ({ type: "modal.move", delta })
/** The "Save" button: Tab to it and Enter — there is no more Ctrl+S, you can save only by the button. */
const pressSave = (state) => {
  const tabs = []
  for (let at = state; at.focus !== "btn:save" && tabs.length < 4; at = step(at, tab)) tabs.push(tab)
  return [...tabs, "enter"]
}
const saveEffects = (state) => state.pending.filter((effect) => effect.kind === "save")

const SP = (count) => " ".repeat(count)
const PAD = (text, width) => (text.length >= width ? text.slice(0, width) : text + " ".repeat(width - text.length)) // pad of the mock-up
const NAME = (name) => PAD(name, 28) // the name in the profile list row — up to 28, as in the mock-up
// Focus after each action of the chain
const trail = (...actions) => {
  let state = start()
  return actions.map((action) => (state = step(state, action)).focus)
}
// The choice in the modal after each ←/→
const picks = (asked, ...deltas) => deltas.map((delta) => (asked = step(asked, move(delta))).modal.pick)
// The agent screen general of the profile alpha-beta (steps 1–5 of the mock-up): ↓ Enter ↓ Enter
const openGeneral = (...actions) => start(down, "enter", down, "enter", ...actions)
// general after steps 6–10 of the mock-up: Model Small, base low, focus on the fields, Reasoning highlighted
const generalFlashLow = (...actions) =>
  openGeneral(right, up, "enter", down, right, down, down, "enter", down, "enter", down, "enter", ...actions)
const draftOf = (keyValue) => P.draftFromProfile(keyValue, PROFILES[keyValue])

// start and references

test("start: the \"Profiles\" screen, cursor 0, focus in the list, the modal closed, the references load", () => {
  const s = E.initialState()
  assert.deepEqual(s.screen, { kind: "profiles", cursor: 0 })
  assert.deepEqual([s.focus, s.modal, s.optionCursor, s.activeKey, s.fileText, s.error, s.leaveAfterSave, s.inFlight], ["list", null, null, null, "", "", false, null])
  assert.deepEqual(s.catalog, { status: "loading" })
  assert.deepEqual(s.serverAgents, { status: "loading" })
  assert.deepEqual([s.profiles, s.pending], [{}, []])
  assert.deepEqual(E.statusLine(s), { state: "saved", text: "saved" })
})

test("catalog.loaded and agents.loaded give ready; hidden agents do not get into the list", () => {
  const s = stepAll(E.initialState(), [{ type: "catalog.loaded", catalog: CATALOG }, { type: "agents.loaded", agents: AGENTS }])
  assert.deepEqual(s.catalog, { status: "ready", value: CATALOG })
  assert.deepEqual(s.serverAgents, { status: "ready", value: ["build", "general", "explore", "plan"] })
})

test("catalog.failed: the catalog in error, the message — into the status line; agents.failed — the same for agents", () => {
  const s = step(E.initialState(), { type: "catalog.failed", error: new Error("model.list: timed out") })
  assert.deepEqual(s.catalog, { status: "error", message: "model.list: timed out" })
  assert.equal(s.error, "model.list: timed out")
  assert.deepEqual(E.statusLine(s), { state: "error", text: "model.list: timed out" })
  const agents = step(E.initialState(), { type: "agents.failed", error: { message: "agent.list unavailable" } })
  assert.deepEqual(agents.serverAgents, { status: "error", message: "agent.list unavailable" })
  assert.equal(agents.error, "agent.list unavailable")
})

test("references: broken elements of the response are dropped, the intact ones reach; not an array — an empty reference", () => {
  const garbage = [null, 5, "x", { providerID: "p" }, { id: "m" }, { providerID: "p", id: "m", name: 7, variants: "low" }]
  const s = step(E.initialState(), { type: "catalog.loaded", catalog: [...garbage, ...CATALOG] })
  assert.deepEqual(s.catalog.value[0], { providerID: "p", id: "m", name: "m", enabled: true, variants: [] })
  assert.deepEqual(s.catalog.value.slice(1), CATALOG)
  assert.deepEqual(step(E.initialState(), { type: "catalog.loaded", catalog: { data: CATALOG } }).catalog, { status: "ready", value: [] })
  const agents = step(E.initialState(), {
    type: "agents.loaded",
    agents: [null, { id: "" }, { id: "compaction", hidden: true }, { id: "b" }, { name: "no id" }, "build"],
  })
  assert.deepEqual(agents.serverAgents, { status: "ready", value: ["b"] })
  assert.deepEqual(step(E.initialState(), { type: "agents.loaded", agents: null }).serverAgents, { status: "ready", value: [] })
})

// the "Profiles" screen

test("opening a profile (steps 1–3 of the mock-up): ↓ — the cursor on alpha-beta, Enter — the agents screen with a clean draft", () => {
  const listed = start(down)
  assert.deepEqual(listed.screen, { kind: "profiles", cursor: 1 })
  assert.deepEqual(E.profileRows(listed), [
    { key: "alpha-only", text: NAME("Provider A only") + "4 agents  ·  model-large + model-small", active: false, cursor: false },
    { key: "alpha-beta", text: NAME("Mixed") + "4 agents  ·  model-large + model-small", active: true, cursor: true },
    { key: "beta-only", text: NAME("Provider B only") + "4 agents  ·  model-small", active: false, cursor: false },
  ])
  assert.deepEqual(E.agentRows(listed), []) // there is no agent list on this screen
  const s = step(listed, "enter")
  assert.deepEqual(s.screen, { kind: "agents", draft: draftOf("alpha-beta"), original: JSON.stringify(PROFILES["alpha-beta"]), cursor: 0 })
  assert.deepEqual([s.focus, s.optionCursor, E.dirty(s)], ["agents", null, false])
  assert.deepEqual(E.focusStops(s), ["name", "agents", "btn:save"])
  assert.deepEqual(E.agentRows(s), [
    { id: "build", inProfile: true, text: "✓ build" + SP(5) + "Model Large#low → high → max", cursor: true },
    { id: "general", inProfile: true, text: "✓ general" + SP(3) + "Model Small#low → medium → high", cursor: false },
    { id: "explore", inProfile: true, text: "✓ explore" + SP(3) + "Model Small#low → medium → high", cursor: false },
    { id: "plan", inProfile: true, text: "✓ plan" + SP(6) + "Model Large#high", cursor: false },
  ])
})

test("the cursor of the profile list: ↓↓↓ from the last wraps to the first, ↑ from the first — to the last", () => {
  assert.equal(start(down, down).screen.cursor, 2)
  assert.equal(start(down, down, down).screen.cursor, 0)
  assert.equal(start(up).screen.cursor, 2)
})

test("the cursor on buttons does not move the list; without profiles the cursor stands at 0", () => {
  assert.equal(start(down, tab, down, down).screen.cursor, 1)
  const empty = start(file({}, null), down, up)
  assert.deepEqual(empty.screen, { kind: "profiles", cursor: 0 })
  assert.deepEqual(E.profileRows(empty), [])
})

test("← → on the profiles screen: list → \"+ New\", buttons — to the neighbor, nothing past the extreme", () => {
  assert.deepEqual(trail(right, right, right, right, left, left, left, left), [
    "btn:new", "btn:delete", "btn:activate", "btn:activate", "btn:delete", "btn:new", "list", "list",
  ])
})

test("Tab goes around the four stops of the profiles screen in a circle, Shift+Tab — back", () => {
  assert.deepEqual(E.focusStops(start()), ["list", "btn:new", "btn:delete", "btn:activate"])
  assert.deepEqual(trail(tab, tab, tab, tab), ["btn:new", "btn:delete", "btn:activate", "list"])
  assert.deepEqual(trail(shiftTab, shiftTab), ["btn:activate", "btn:delete"])
})

test("\"Set active\": orders writeMarker with the key under the cursor and the mock-up's toast; activeKey changes only from file.changed", () => {
  const s = start(tab, right, right, "enter") // cursor on alpha-only, active alpha-beta
  assert.deepEqual(s.pending, [
    { kind: "writeMarker", key: "alpha-only" },
    { kind: "toast", message: 'Profile "Provider A only" is active' },
  ])
  assert.equal(s.activeKey, "alpha-beta")
  assert.equal(E.profileRows(s)[0].active, false)
  const updated = step(s, file(PROFILES, "alpha-only"))
  assert.equal(updated.activeKey, "alpha-only")
  assert.deepEqual(E.profileRows(updated).map((row) => row.active), [true, false, false])
  assert.deepEqual(step(updated, { type: "effects.drained" }).pending, [])
})

test("\"Set active\" and \"Delete\" without profiles do nothing", () => {
  const s = start(file({}, null), tab, right, "enter", right, "enter") // "Delete", "Set active"
  assert.deepEqual([s.pending, s.modal, s.focus, s.screen], [[], null, "btn:activate", { kind: "profiles", cursor: 0 }])
  assert.equal(start(file({}, null), "enter").screen.kind, "profiles")
})

test("Space on a button — like Enter: \"+ New\" opens a new profile", () => {
  assert.equal(start(tab, "space").screen.kind, "agents")
})

// deletion

test("\"Delete\": the modal opens on the first button \"Delete\" (ask → pick 0); Esc closes the modal, changing nothing", () => {
  const asked = start(down, tab, right, "enter")
  assert.deepEqual(asked.modal, { kind: "confirm-delete", key: "alpha-beta", pick: "delete" })
  const s = step(asked, "back")
  assert.equal(s.modal, null)
  assert.deepEqual([s.screen, s.focus, s.profiles, s.pending], [asked.screen, "btn:delete", PROFILES, []])
})

test("← → in the modal go around the buttons in a circle; in the delete modal it is \"Delete / Cancel\", in the leave modal — \"Save / Don't save / Cancel\"", () => {
  assert.deepEqual(picks(start(down, tab, right, "enter"), 1, 1, -1, 1), ["cancel", "delete", "cancel", "delete"]) // start — "Delete"
  assert.deepEqual(picks(start(down, "enter", name("X"), "back"), 1, 1, 1, -1), ["discard", "cancel", "save", "cancel"])
})

test("confirming deletion: the profile is removed; the file save, the removal of the active marker and the mock-up's toast are ordered; the cursor — on the first profile", () => {
  const s = start(down, tab, right, "enter", confirm("delete")) // alpha-beta — active, the middle of three
  assert.equal(s.modal, null)
  assert.deepEqual(s.screen, { kind: "profiles", cursor: 0 }) // cur.list = undefined in the mock-up — the cursor on the first
  assert.deepEqual(E.profileRows(s).map((row) => [row.key, row.cursor]), [["alpha-only", true], ["beta-only", false]])
  const rest = { "alpha-only": PROFILES["alpha-only"], "beta-only": PROFILES["beta-only"] }
  assert.deepEqual(s.profiles, rest)
  assert.deepEqual(s.pending, [
    { kind: "save", profiles: rest, expected: TEXT },
    { kind: "writeMarker", key: null },
    { kind: "toast", message: "Profile deleted" },
  ])
  assert.deepEqual(s.inFlight, { profiles: rest, key: null })
  assert.equal(s.activeKey, "alpha-beta") // before file.changed
  const done = step(s, "save.done")
  assert.deepEqual([done.profiles, done.inFlight, done.fileText, done.screen], [rest, null, P.serializeProfiles(rest), { kind: "profiles", cursor: 0 }])
  assert.deepEqual(done.pending.map((effect) => effect.kind), ["save", "writeMarker", "toast"]) // the deletion has its own toast — "saved" does not appear
})

test("deleting the last profile: the cursor on the first; an inactive profile does not touch the marker", () => {
  const s = start(down, down, tab, right, "enter", confirm("delete")) // beta-only — the last, not active
  assert.deepEqual(s.screen, { kind: "profiles", cursor: 0 })
  assert.deepEqual(s.pending, [
    { kind: "save", profiles: { "alpha-only": PROFILES["alpha-only"], "alpha-beta": PROFILES["alpha-beta"] }, expected: TEXT },
    { kind: "toast", message: "Profile deleted" },
  ])
})

test("deleting the only profile: the list is empty, the cursor 0", () => {
  const only = { only: { name: "The only one", agents: {} } }
  const s = start(file(only, "only"), tab, right, "enter", confirm("delete"))
  assert.deepEqual([s.profiles, s.screen, s.activeKey], [{}, { kind: "profiles", cursor: 0 }, "only"])
  assert.deepEqual(s.pending.map((effect) => effect.kind), ["save", "writeMarker", "toast"])
})

test("in the delete modal a foreign choice (\"save\", \"yes\", non-string) does nothing", () => {
  const asked = start(tab, right, "enter")
  for (const pick of ["save", "yes", undefined, null, 1]) assert.equal(step(asked, confirm(pick)), asked, String(pick))
  assert.deepEqual([asked.modal.pick, Object.keys(asked.profiles), asked.pending], ["delete", KEYS, []])
})

// the "Profile agents" screen

test("Space on a profile agent removes it, Space on an agent outside the profile adds it with an empty model", () => {
  const removed = start(down, "enter", "space")
  assert.equal(Object.hasOwn(removed.screen.draft.agents, "build"), false)
  assert.deepEqual(E.agentRows(removed)[0], { id: "build", inProfile: false, text: "☐ build" + SP(5) + "— not in profile", cursor: true })
  assert.deepEqual(removed.screen.draft.agents.plan, draftOf("alpha-beta").agents.plan) // the others are in place
  const added = start(down, "enter", "space", "space")
  assert.deepEqual(added.screen.draft.agents.build, { model: "", variant: "", escalate: [] })
  assert.equal(E.agentRows(added)[0].text, "✓ build" + SP(5) + "— no model selected")
  assert.deepEqual([E.dirty(removed), E.dirty(added)], [true, true])
})

test("agents outside the profile are marked ☐ (dim); Enter on such an agent adds it to the draft and opens the agent screen", () => {
  const mini = { mini: { name: "Mini", agents: { plan: { model: "provider-a/model-large", variant: "high" } } } }
  const s = start(file(mini, null), "enter") // cursor 0 — the only profile
  assert.deepEqual(E.agentRows(s).map((row) => [row.id, row.inProfile, row.text]), [
    ["build", false, "☐ build" + SP(5) + "— not in profile"],
    ["general", false, "☐ general" + SP(3) + "— not in profile"],
    ["explore", false, "☐ explore" + SP(3) + "— not in profile"],
    ["plan", true, "✓ plan" + SP(6) + "Model Large#high"],
  ])
  const opened = step(s, "enter") // build outside the profile
  assert.deepEqual(opened.screen, {
    kind: "agent", draft: P.toggleAgent(s.screen.draft, "build"), original: s.screen.original, agent: "build", field: 0,
  })
  assert.deepEqual([opened.focus, opened.optionCursor, E.dirty(opened)], ["fields", 0, true]) // the options' cursor — on the current value
})

test("the cursor of the agents list wraps; in input fields and on a button the lists do not move", () => {
  assert.equal(start(down, "enter", up).screen.cursor, 3)
  assert.equal(start(down, "enter", down, down, down, down).screen.cursor, 0)
  assert.deepEqual(E.focusStops(start(down, "enter")), ["name", "agents", "btn:save"])
  const save = start(down, "enter", tab) // "Save"
  assert.equal(step(save, down), save)
  const inputs = start(down, "enter", tab, tab) // Tab went further around the circle — to "Name"
  assert.equal(inputs.focus, "name")
  for (const action of [down, up, right, left, "enter", "space"]) assert.equal(step(inputs, action), inputs, JSON.stringify(action))
})

test("while the server's agents list is not loaded, the cursor in it does not move and Enter does not open anything", () => {
  const s = stepAll(E.initialState(), [file(), "enter"])
  assert.deepEqual(E.agentRows(s), [])
  for (const action of [down, up, "enter", "space"]) assert.equal(step(s, action), s, JSON.stringify(action))
})

test("an agent with an invalid name (__proto__, constructor): marked \"not in profile\", Enter and Space do not add it", () => {
  const odd = { type: "agents.loaded", agents: [{ id: "__proto__" }, { id: "constructor" }, ...AGENTS] }
  const s = start(odd, down, "enter")
  assert.deepEqual(E.agentRows(s).slice(0, 2).map((row) => [row.id, row.inProfile, row.text]), [
    ["__proto__", false, "☐ __proto__" + SP(1) + "— not in profile"], // id up to 10 characters
    ["constructor", false, "☐ constructo" + "— not in profile"], // the id is longer than the column — cut to 10, like pad in the mock-up
  ])
  for (const action of ["enter", "space"]) assert.equal(step(s, action), s, action)
  assert.equal(Object.getPrototypeOf(s.screen.draft.agents), Object.prototype)
  assert.deepEqual(Object.keys(s.screen.draft.agents).sort(), ["build", "explore", "general", "plan"])
})

// the "Agent" screen

test("provider (steps 5–7 of the mock-up): → to the options, the cursor on the current; ↑ on provider-a, Enter — the model is reset to the first", () => {
  const s = openGeneral()
  assert.deepEqual(s.screen, { kind: "agent", draft: draftOf("alpha-beta"), original: JSON.stringify(PROFILES["alpha-beta"]), agent: "general", field: 0 })
  assert.deepEqual(E.fieldRows(s), [
    { id: "provider", label: "Provider", value: "provider-b", cursor: true },
    { id: "model", label: "Model", value: "Model Small  (nested/model-small)", cursor: false },
    { id: "reasoning", label: "Reasoning", value: "low", cursor: false },
    { id: "escalation", label: "Escalation", value: "low → medium → high", cursor: false },
  ])
  assert.deepEqual(E.optionRows(s).map((row) => row.cursor), [false, true]) // ▸ is visible in the options even without the panel's focus
  const options = openGeneral(right)
  assert.deepEqual([options.focus, options.optionCursor], ["options", 1])
  assert.deepEqual(E.optionRows(options), [
    { text: "provider-a", committed: false, base: false, cursor: false },
    { text: "provider-b", committed: true, base: false, cursor: true },
  ])
  assert.equal(openGeneral(right, up).optionCursor, 0)
  const applied = openGeneral(right, up, "enter")
  assert.deepEqual(applied.screen.draft.agents.general, { model: "provider-a/model-large", variant: "", escalate: [] })
  assert.deepEqual(applied.screen.draft.agents.build, draftOf("alpha-beta").agents.build) // the other agents are not touched
  assert.deepEqual([applied.focus, applied.optionCursor, E.dirty(applied)], ["fields", 0, true]) // a single value was applied — focus on the fields, the options' cursor again on the current
  assert.deepEqual(E.statusLine(applied), { state: "dirty", text: "* unsaved" })
})

test("model (steps 8–9 of the mock-up): ↓ to \"Model\", →, ↓↓ — Model Small, Enter — applied, focus returned to the fields", () => {
  const s = openGeneral(right, up, "enter", down, right)
  assert.equal(s.screen.field, 1)
  assert.deepEqual(E.fieldRows(s).map((row) => row.cursor), [false, true, false, false])
  assert.deepEqual(E.optionRows(s).map((row) => [row.text, row.committed, row.cursor]), [
    ["Model Large  (model-large)", true, true],
    ["Model Mid  (model-mid)", false, false],
    ["Model Small  (model-small)", false, false],
  ])
  const chosen = openGeneral(right, up, "enter", down, right, down, down, "enter")
  assert.deepEqual(chosen.screen.draft.agents.general, { model: "provider-a/model-small", variant: "", escalate: [] })
  assert.deepEqual([chosen.focus, chosen.optionCursor, chosen.screen.field], ["fields", 2, 1]) // the applied value is the current one
})

test("reasoning (step 10 of the mock-up): Enter from the fields opens the options on the current value; ↓ — low, Enter — base low", () => {
  const s = openGeneral(right, up, "enter", down, right, down, down, "enter", down, "enter")
  assert.deepEqual([s.screen.field, s.focus, s.optionCursor], [2, "options", 0])
  assert.deepEqual(E.optionRows(s).map((row) => [row.text, row.committed, row.cursor]), [
    ["default", true, true],
    ["low", false, false],
    ["high", false, false],
    ["max", false, false],
  ])
  assert.deepEqual(generalFlashLow().screen.draft.agents.general, { model: "provider-a/model-small", variant: "low", escalate: [] })
  assert.deepEqual([generalFlashLow().focus, generalFlashLow().screen.field, generalFlashLow().optionCursor], ["fields", 2, 1])
})

test("the fields' cursor: four in a circle; when the field changes the options' cursor is reset, when entering the panel it stands on the current value", () => {
  const highlighted = (s) => E.fieldRows(s).findIndex((row) => row.cursor)
  assert.equal(highlighted(openGeneral(down, down, down, down)), 0)
  assert.equal(highlighted(openGeneral(down, down, up)), 1)
  assert.equal(highlighted(openGeneral(up)), 3)
  // left the option and came back, without changing the field — the cursor stays (cur.options lives its own life)
  const away = openGeneral(down, down, "enter", down, down, left) // Reasoning: low → ↓↓ high
  assert.deepEqual([away.focus, away.optionCursor], ["fields", 3])
  const same = openGeneral(down, down, "enter", down, down, left, right)
  assert.deepEqual([same.focus, same.optionCursor], ["options", 3])
  // changed the field, came back — the cursor on the current value, not on high
  const back = openGeneral(down, "enter", down, down, left, up, right)
  assert.deepEqual([back.screen.field, back.optionCursor], [0, 1]) // provider: the current provider-b — second in the list
})

test("the options' cursor wraps; Enter on an empty place of the options does nothing", () => {
  assert.deepEqual([1, 0, 1].map((_, i, all) => openGeneral(right, ...all.slice(0, i + 1).map(() => down)).optionCursor), [0, 1, 0])
  assert.equal(step(openGeneral(), { type: "enter" }).focus, "options") // Enter from the fields = →
  const fields = openGeneral()
  assert.equal(fields.optionCursor, 1) // provider: the current provider-b — second in the list
})

test("escalation (steps 11–13 of the mock-up): → — the cursor on the first level above the base; Enter — high, ↓ Enter — max: low → high → max", () => {
  const options = generalFlashLow(down, right)
  assert.deepEqual([options.screen.field, options.focus, options.optionCursor], [3, "options", 1])
  assert.deepEqual(E.optionRows(options), [
    { text: "low", committed: true, base: true, cursor: false },
    { text: "[ ] high", committed: false, base: false, cursor: true },
    { text: "[ ] max", committed: false, base: false, cursor: false },
  ])
  const high = generalFlashLow(down, right, "enter")
  assert.deepEqual([high.screen.draft.agents.general.escalate, high.focus, high.optionCursor], [["high"], "options", 1])
  assert.deepEqual(E.optionRows(high).map((row) => row.text), ["low", "[x] high", "[ ] max"])
  const max = generalFlashLow(down, right, "enter", down, "enter")
  assert.deepEqual([max.screen.draft.agents.general.escalate, max.optionCursor, E.fieldRows(max)[3].value], [["high", "max"], 2, "low → high → max"])
  // row 0 — the base: Enter does nothing; a repeated Enter on max removes the level
  const base = generalFlashLow(down, right, "enter", down, "enter", up, up)
  assert.equal(base.optionCursor, 0)
  assert.equal(step(base, "enter"), base)
  const off = generalFlashLow(down, right, "enter", down, "enter", "enter")
  assert.deepEqual([off.screen.draft.agents.general.escalate, off.screen.draft.agents.general.variant], [["high"], "low"])
})

test("reasoning → the base changes and removes from the escalation the levels below the new base", () => {
  // low → high → max; base → high: in the escalation only max stays; base → max: the escalation is empty
  const high = generalFlashLow(down, right, "enter", down, "enter", left, up, right, down, "enter")
  assert.deepEqual(high.screen.draft.agents.general, { model: "provider-a/model-small", variant: "high", escalate: ["max"] })
  assert.deepEqual([high.focus, E.fieldRows(high)[3].value], ["fields", "high → max"])
  const top = generalFlashLow(down, right, "enter", down, "enter", left, up, right, down, down, "enter")
  assert.deepEqual(top.screen.draft.agents.general, { model: "provider-a/model-small", variant: "max", escalate: [] })
})

test("model → the variant is kept if the new model has it", () => {
  // build of the profile alpha-only: Model Large#low → high → max; model → Model Mid
  const s = start("enter", "enter", down, right, down, "enter")
  assert.deepEqual(s.screen.draft.agents.build, { model: "provider-a/model-mid", variant: "low", escalate: ["high", "max"] })
  assert.deepEqual(E.fieldRows(s).map((row) => row.value), ["provider-a", "Model Mid  (model-mid)", "low", "low → high → max"])
})

test("a model without variants: the variant and escalation are reset, Reasoning and \"Escalation\" have no options panel", () => {
  const s = openGeneral(down, right, down, "enter")
  assert.deepEqual(s.screen.draft.agents.general, { model: "provider-b/nested/model-small-noreasoning", variant: "", escalate: [] })
  assert.deepEqual(E.fieldRows(s).map((row) => row.value), [
    "provider-b", "Model Small no reasoning  (nested/model-small-noreasoning)", "—", "—",
  ])
  const reasoning = openGeneral(down, right, down, "enter", down)
  assert.deepEqual([E.optionRows(reasoning), E.focusStops(reasoning)], [[], ["fields", "btn:done"]])
  for (const action of [right, "enter"]) assert.equal(step(reasoning, action), reasoning, JSON.stringify(action))
  const escalation = openGeneral(down, right, down, "enter", down, down)
  assert.deepEqual(E.optionRows(escalation), [])
})

test("\"Done\" returns to the profile's agents with the cursor and focus on this agent", () => {
  assert.equal(openGeneral(tab, tab).focus, "btn:done")
  const s = openGeneral(tab, tab, "enter")
  assert.deepEqual(s.screen, { kind: "agents", draft: draftOf("alpha-beta"), original: JSON.stringify(PROFILES["alpha-beta"]), cursor: 1 })
  assert.deepEqual([s.focus, s.optionCursor, E.dirty(s)], ["agents", null, false])
  assert.deepEqual(E.agentRows(s).map((row) => row.cursor), [false, true, false, false])
})

// ← →

test("← →: fields → options and back; from the options to the right and from the fields to the left — nothing", () => {
  const options = openGeneral(right)
  assert.equal(step(options, left).focus, "fields")
  assert.equal(step(options, right), options)
  const fields = openGeneral()
  assert.equal(step(fields, left), fields)
})

test("← → on the \"Done\" button: ← — to the options, and if there are none — to the fields; → — nothing", () => {
  const done = openGeneral(tab, tab)
  assert.equal(step(done, left).focus, "options")
  assert.equal(step(done, right), done)
  const noOptions = openGeneral(down, right, down, "enter", down, tab) // Reasoning without variants has no panel
  assert.deepEqual([noOptions.focus, E.focusStops(noOptions)], ["btn:done", ["fields", "btn:done"]])
  assert.equal(step(noOptions, left).focus, "fields")
})

test("← → on the agents screen: \"Save\" ← — to the list, → — nothing; in input fields the arrows — nothing", () => {
  const save = start(down, "enter", tab)
  assert.deepEqual([save.focus, step(save, left).focus], ["btn:save", "agents"])
  assert.equal(step(save, right), save)
  const agents = start(down, "enter")
  assert.equal(step(agents, left), agents)
  const inputs = start(down, "enter", tab, tab)
  assert.equal(inputs.focus, "name")
  assert.equal(step(inputs, right), inputs)
  const newKey = start(tab, "enter")
  assert.deepEqual([newKey.focus, step(newKey, left), step(newKey, right)], ["key", newKey, newKey])
})

// Esc

test("Esc: options → fields → agents → profiles; without changes the cursor — on the draft's key; from the profiles — exit", () => {
  const options = openGeneral(right, down)
  const fields = step(options, "back")
  assert.deepEqual([fields.focus, fields.optionCursor, fields.screen], ["fields", 0, options.screen]) // ↑ from provider-b wrapped to provider-a — and stayed there
  const agents = step(fields, "back")
  assert.deepEqual(agents.screen, { kind: "agents", draft: draftOf("alpha-beta"), original: JSON.stringify(PROFILES["alpha-beta"]), cursor: 1 })
  assert.deepEqual([agents.focus, agents.optionCursor], ["agents", null])
  const profiles = step(agents, "back")
  assert.deepEqual([profiles.screen, profiles.focus, profiles.pending], [{ kind: "profiles", cursor: 1 }, "list", []])
  assert.deepEqual(step(profiles, "back").pending, [{ kind: "exit" }])
})

test("Esc with unsaved changes (step 14 of the mock-up): the modal with the choice \"Save\"; Esc and \"Cancel\" keep the draft", () => {
  const asked = start(down, "enter", name("Renamed"), "back")
  assert.deepEqual(asked.modal, { kind: "confirm-leave", pick: "save" })
  assert.deepEqual([asked.screen.kind, asked.pending, asked.leaveAfterSave], ["agents", [], false])
  const stayed = step(asked, "back")
  assert.deepEqual([stayed.modal, stayed.screen.draft.name, E.dirty(stayed)], [null, "Renamed", true])
  const cancelled = stepAll(asked, [move(1), move(1), confirm("cancel")]) // → → — "Cancel", Enter
  assert.deepEqual([cancelled.modal, cancelled.screen.kind, E.dirty(cancelled)], [null, "agents", true])
})

test("\"Don't save\" discards the draft: the file is not touched, the profiles screen, the cursor on the key", () => {
  const s = stepAll(start(down, "enter", name("Renamed"), "back"), [move(1), confirm("discard")]) // → — "Don't save", Enter
  assert.deepEqual([s.modal, s.screen, s.focus, s.profiles, s.pending, s.inFlight], [null, { kind: "profiles", cursor: 1 }, "list", PROFILES, [], null])
})

test("\"Save\" (step 15 of the mock-up): orders the save with leaveAfterSave; after save.done — the profiles screen with the cursor on the saved key", () => {
  const ordered = start(down, "enter", name("Renamed"), "back", confirm("save"))
  assert.deepEqual([ordered.modal, ordered.screen.kind, ordered.leaveAfterSave, ordered.error], [null, "agents", true, ""])
  const saved = { ...PROFILES, "alpha-beta": { ...PROFILES["alpha-beta"], name: "Renamed" } }
  assert.deepEqual(ordered.pending, [{ kind: "save", profiles: saved, expected: TEXT }])
  assert.deepEqual(ordered.inFlight, { profiles: saved, key: "alpha-beta" })
  const done = step(ordered, "save.done")
  assert.deepEqual([done.leaveAfterSave, done.screen, done.focus, done.inFlight], [false, { kind: "profiles", cursor: 1 }, "list", null])
  assert.deepEqual([done.profiles, done.fileText], [saved, P.serializeProfiles(saved)])
  assert.deepEqual(E.statusLine(done), { state: "saved", text: "saved" })
})

test("\"Save\" with an invalid draft: the modal closes, the error in the status line, stay in the profile, nothing ordered", () => {
  // build was unchecked and checked again — without a model
  const s = start(down, "enter", "space", "space", "back", confirm("save"))
  assert.deepEqual([s.modal, s.screen.kind, E.dirty(s), s.pending, s.inFlight, s.leaveAfterSave], [null, "agents", true, [], null, false])
  assert.deepEqual(E.statusLine(s), { state: "error", text: "build: choose a model" })
})

test("in the leave modal a foreign choice (\"delete\", \"yes\", non-string) does nothing", () => {
  const asked = start(down, "enter", name("X"), "back")
  for (const pick of ["delete", "yes", undefined, 0]) assert.equal(step(asked, confirm(pick)), asked, String(pick))
  assert.deepEqual(asked.modal, { kind: "confirm-leave", pick: "save" })
})

test("an open modal does not delay environment events: file.changed during the modal is applied, the modal stays", () => {
  const asked = start(down, "enter", name("X"), "back")
  const changed = step(asked, file(PROFILES, "alpha-only"))
  assert.deepEqual([changed.modal, changed.activeKey, changed.screen.draft.name], [asked.modal, "alpha-only", "X"])
})

// a new profile

test("a new profile (step 16 of the mock-up): \"+ New\" copies the agents of the profile under the cursor, focus on the key, the draft immediately \"unsaved\"", () => {
  const s = start(tab, "enter")
  assert.deepEqual(s.screen, { kind: "agents", draft: P.draftNew("alpha-only", PROFILES), original: "", cursor: 0 })
  assert.deepEqual([s.focus, s.optionCursor, E.dirty(s)], ["key", null, true])
  assert.deepEqual(E.focusStops(s), ["key", "name", "agents", "btn:save"])
  assert.deepEqual(E.agentRows(s)[0], { id: "build", inProfile: true, text: "✓ build" + SP(5) + "Model Large#low → high → max", cursor: true })
})

test("a new profile without profiles in the file — empty; \"Don't save\" returns the cursor to 0", () => {
  const s = start(file({}, null), tab, "enter")
  assert.deepEqual(s.screen.draft.agents, {})
  assert.deepEqual(E.agentRows(s).map((row) => row.inProfile), [false, false, false, false])
  const discarded = stepAll(step(s, "back"), [move(1), confirm("discard")])
  assert.deepEqual(discarded.screen, { kind: "profiles", cursor: 0 })
})

test("saving without a key — a validation error without an effect", () => {
  const s = start(tab, "enter", pressSave)
  assert.deepEqual([s.error, s.pending, s.inFlight, s.leaveAfterSave], ["Key: letters, digits and hyphens, starting with a letter or digit", [], null, false])
  assert.deepEqual(E.statusLine(s), { state: "error", text: s.error })
})

test("a taken key and an empty name — validation errors; several errors — through \"; \"", () => {
  assert.equal(start(tab, "enter", key("alpha-beta"), pressSave).error, 'Key "alpha-beta" is already taken')
  assert.equal(start(tab, "enter", key("test"), name("  "), pressSave).error, "Name cannot be empty")
  assert.equal(
    start(tab, "enter", name(""), pressSave).error,
    "Key: letters, digits and hyphens, starting with a letter or digit; Name cannot be empty",
  )
  assert.equal(start(tab, "enter", key("test"), name("  "), pressSave).pending.length, 0)
})

test("a name of only control characters — as empty: validation rejects, the save effect is not ordered; a name with them inside is saved cleaned", () => {
  const ghost = start(down, "enter", name("\u001b\u0007"), pressSave)
  assert.deepEqual([ghost.error, ghost.pending, ghost.inFlight, E.statusLine(ghost)], [
    "Name cannot be empty",
    [],
    null,
    { state: "error", text: "Name cannot be empty" },
  ])
  const viaModal = start(down, "enter", name("\u001b\u0007"), "back", confirm("save")) // "Save" in the leave modal
  assert.deepEqual([viaModal.modal, viaModal.screen.kind, viaModal.pending, viaModal.inFlight], [null, "agents", [], null])
  const pasted = start(down, "enter", name(" \u001b[2JName\u0007 "), pressSave)
  const cleaned = { ...PROFILES, "alpha-beta": { ...PROFILES["alpha-beta"], name: "[2JName" } }
  assert.deepEqual(pasted.pending, [{ kind: "save", profiles: cleaned, expected: TEXT }])
  assert.deepEqual([step(pasted, "save.done").profiles, E.dirty(step(pasted, "save.done"))], [cleaned, false]) // "unsaved" does not stick
})

test("a new profile (steps 17–19 of the mock-up): the key and the name → order the save; save.done adds the profile, the draft is clean and no longer new", () => {
  const ordered = start(tab, "enter", key("test"), name("My profile"), pressSave)
  assert.equal(ordered.error, "")
  const saved = { name: "My profile", agents: PROFILES["alpha-only"].agents }
  assert.deepEqual(ordered.pending, [{ kind: "save", profiles: { ...PROFILES, test: saved }, expected: TEXT }])
  const done = step(ordered, "save.done")
  assert.deepEqual(Object.keys(done.profiles), ["alpha-only", "alpha-beta", "beta-only", "test"])
  assert.deepEqual(done.profiles.test, saved)
  assert.deepEqual([done.screen.draft.isNew, done.screen.draft.key, E.dirty(done), done.focus, done.inFlight], [false, "test", false, "btn:save", null]) // the "Key" stop disappeared, the focus stayed on the button
  assert.deepEqual(E.focusStops(done), ["name", "agents", "btn:save"])
  assert.deepEqual(E.statusLine(done), { state: "saved", text: "saved" })
  assert.equal(done.fileText, P.serializeProfiles({ ...PROFILES, test: saved }))
  const back = step(done, "back") // without changes — straight to the profiles
  assert.deepEqual([back.screen, back.modal], [{ kind: "profiles", cursor: 3 }, null])
  assert.deepEqual(E.profileRows(back)[3], {
    key: "test", text: NAME("My profile") + "4 agents  ·  model-large + model-small", active: false, cursor: true,
  })
})

test("a new profile with the same key after saving: the key is no longer checked for uniqueness", () => {
  const done = step(start(tab, "enter", key("test"), pressSave), "save.done")
  assert.deepEqual(stepAll(done, [{ type: "effects.drained" }, name("Renamed"), pressSave]).pending.map((effect) => effect.kind), ["save"])
})

// saving

test("saving by the button: a valid draft orders the effect with profiles and expected, clears the error; after save.done — \"saved\"", () => {
  const s = start(down, "enter", name("X"), tab, "enter")
  assert.deepEqual([s.error, s.leaveAfterSave, s.screen.kind], ["", false, "agents"])
  assert.deepEqual(s.pending, [{ kind: "save", profiles: { ...PROFILES, "alpha-beta": { ...PROFILES["alpha-beta"], name: "X" } }, expected: TEXT }])
  const done = step(s, "save.done")
  assert.deepEqual([done.screen.draft.name, done.screen.draft.isNew, E.dirty(done), done.focus], ["X", false, false, "btn:save"])
})

test("save.failed (the file was changed externally): the error in the status line, the draft in place, leaveAfterSave reset", () => {
  const message = "profiles.json was changed externally since the editor opened — reload and redo the edit"
  const s = start(down, "enter", name("X"), "back", confirm("save"), { type: "save.failed", message })
  assert.deepEqual([s.error, E.statusLine(s)], [message, { state: "error", text: message }])
  assert.deepEqual(s.screen, {
    kind: "agents", draft: { ...draftOf("alpha-beta"), name: "X" }, original: JSON.stringify(PROFILES["alpha-beta"]), cursor: 0,
  })
  assert.deepEqual([E.dirty(s), s.leaveAfterSave, s.inFlight, s.profiles, s.fileText], [true, false, null, PROFILES, TEXT])
  const byButton = start(down, "enter", name("X"), tab, "enter", { type: "save.failed", message })
  assert.deepEqual([byButton.error, byButton.inFlight, E.dirty(byButton)], [message, null, true])
})

test("save.done without an ordered save does not change the state", () => {
  const s = start(down, "enter")
  assert.equal(step(s, "save.done"), s)
})

test("save.done updates fileText: a repeated save goes with a new expected and does not trip the freshness check", () => {
  const first = step(start(down, "enter", name("X"), tab, "enter"), "save.done")
  const savedX = { ...PROFILES, "alpha-beta": { ...PROFILES["alpha-beta"], name: "X" } }
  assert.equal(first.fileText, P.serializeProfiles(savedX))
  assert.deepEqual(stepAll(first, [{ type: "effects.drained" }, name("Y"), pressSave]).pending, [
    { kind: "save", profiles: { ...PROFILES, "alpha-beta": { ...PROFILES["alpha-beta"], name: "Y" } }, expected: P.serializeProfiles(savedX) },
  ])
})

test("edits made while the save was going stay \"unsaved\"; save.done of a deletion does not touch the open draft", () => {
  const edited = stepAll(start(down, "enter", name("X"), pressSave), [name("Y"), "save.done"])
  assert.deepEqual([edited.profiles["alpha-beta"].name, edited.screen.draft.name, E.dirty(edited)], ["X", "Y", true])
  // after deletion the focus stays on "Delete": ← ← — back to the list, Enter — open alpha-beta
  const during = start(down, down, tab, right, "enter", confirm("delete"), left, left, "enter", name("X"), "save.done")
  assert.deepEqual([Object.keys(during.profiles), during.screen.kind, during.screen.draft.name, E.dirty(during), during.inFlight], [
    ["alpha-only", "alpha-beta"], "agents", "X", true, null,
  ])
})

test("effects.drained clears the effects queue; a repeated one — the same state", () => {
  const s = start("back", { type: "effects.drained" })
  assert.deepEqual(s.pending, [])
  assert.equal(step(s, { type: "effects.drained" }), s)
})

// file.changed

test("file.changed during editing: profiles, activeKey and fileText updated, the draft not touched; the save goes with a new expected", () => {
  const changed = { tiny: { name: "Tiny", agents: { plan: { model: "provider-d/model-12b" } } } }
  const text = '{\n  "tiny": { "name": "Tiny" }\n}\n' // a non-canonical write — the freshness check compares byte for byte
  const s = start(down, "enter", name("X"), file(changed, "tiny", { fileText: text }))
  assert.deepEqual([s.profiles, s.activeKey, s.fileText, s.error], [changed, "tiny", text, ""])
  assert.deepEqual(s.screen, { kind: "agents", draft: { ...draftOf("alpha-beta"), name: "X" }, original: JSON.stringify(PROFILES["alpha-beta"]), cursor: 0 })
  assert.equal(E.dirty(s), true)
  assert.deepEqual(step(s, pressSave).pending, [
    { kind: "save", profiles: { ...changed, "alpha-beta": { ...PROFILES["alpha-beta"], name: "X" } }, expected: text },
  ])
})

test("file.changed with warnings shows them in the status line — a broken file does not look like \"no profiles\"", () => {
  const s = start(file({}, null, { warnings: ["profiles.json is not JSON: Unexpected token", 'profile "broken": name is required'] }))
  assert.equal(s.error, 'profiles.json is not JSON: Unexpected token; profile "broken": name is required')
  assert.deepEqual(E.statusLine(s), { state: "error", text: s.error })
})

// the modal blocks the screen

test("while the modal is open, the user's actions do not close it and do not change the state; Esc = cancel", () => {
  const asked = start(down, tab, right, "enter")
  const blocked = [down, up, tab, shiftTab, right, left, "enter", "space", name("X"), key("k")]
  for (const action of blocked) {
    assert.equal(step(asked, action), asked, JSON.stringify(action))
    assert.equal(step(start(down, "enter", name("X"), "back"), action).modal.kind, "confirm-leave", JSON.stringify(action))
  }
  const cancelled = step(asked, "back")
  assert.deepEqual(
    [cancelled.modal, cancelled.screen, cancelled.focus, cancelled.profiles, cancelled.pending, cancelled.optionCursor],
    [null, asked.screen, asked.focus, PROFILES, [], null],
  )
})

// the status line

test("statusLine: error on an error, dirty on unsaved changes, saved after save.done; error wins over dirty", () => {
  assert.deepEqual(E.statusLine(start()), { state: "saved", text: "saved" })
  assert.deepEqual(E.statusLine(start(down, "enter", name("X"))), { state: "dirty", text: "* unsaved" })
  assert.deepEqual(E.statusLine(start(tab, "enter")), { state: "dirty", text: "* unsaved" }) // a new profile is always "unsaved"
  const invalid = start(down, "enter", "space", "space", tab, "enter")
  assert.deepEqual([E.dirty(invalid), E.statusLine(invalid)], [true, { state: "error", text: "build: choose a model" }])
  const saved = start(down, "enter", name("X"), tab, "enter", "save.done")
  assert.deepEqual(E.statusLine(saved), { state: "saved", text: "saved" })
  const back = step(saved, "back")
  assert.deepEqual([back.screen.kind, E.statusLine(back)], ["profiles", { state: "saved", text: "saved" }])
})

// an agent without a model and the catalog in error

test("an agent without a model: the fields show \"—\", saving gives \"choose a model\"; choosing a provider assigns its first model", () => {
  const s = start(down, "enter", "space", "space", "enter") // build outside the profile → Enter added it and opened
  assert.deepEqual(E.fieldRows(s).map((row) => [row.id, row.value]), [["provider", "—"], ["model", "—"], ["reasoning", "—"], ["escalation", "—"]])
  assert.deepEqual(E.optionRows(s).map((row) => [row.text, row.committed]), [["provider-a", true], ["provider-b", false]])
  const saving = start(down, "enter", "space", "space", "enter", tab, tab, "enter", tab, "enter") // "Done", "Save"
  assert.deepEqual([saving.error, saving.pending, saving.focus], ["build: choose a model", [], "btn:save"])
  const chosen = start(down, "enter", "space", "space", "enter", "enter", "enter") // Enter from the fields → options → Enter
  assert.deepEqual(chosen.screen.draft.agents.build, { model: "provider-a/model-large", variant: "", escalate: [] })
  assert.deepEqual(stepAll(chosen, [tab, tab, "enter", tab, "enter"]).pending.map((effect) => effect.kind), ["save"]) // now valid
})

test("the catalog in error: the agent screen is drawn by agentFields with an empty catalog, the options panel is empty, saving is not blocked", () => {
  const s = stepAll(E.initialState(), [
    { type: "catalog.failed", error: new Error("model.list: timed out") },
    { type: "agents.loaded", agents: AGENTS },
    file(),
    down,
    down,
    "enter", // beta-only
    "enter", // build: Model Small#medium → high
  ])
  assert.deepEqual(s.catalog, { status: "error", message: "model.list: timed out" })
  // the model name — the id without the path, Reasoning and "Escalation" — "—": in an empty catalog the model has no variants
  assert.deepEqual(E.fieldRows(s).map((row) => row.value), ["provider-b", "model-small  (nested/model-small)", "—", "—"])
  assert.deepEqual(E.fieldRows(s).map((row) => row.id), ["provider", "model", "reasoning", "escalation"])
  assert.deepEqual([E.optionRows(s), E.focusStops(s)], [[], ["fields", "btn:done"]])
  for (const action of [right, "enter"]) assert.equal(step(s, action), s, JSON.stringify(action))
  const saved = stepAll(s, [tab, "enter", tab, "enter"]) // "Done", "Save": the variants medium/high are not checked — there is no catalog
  assert.deepEqual([saved.error, saved.pending], ["", [{ kind: "save", profiles: PROFILES, expected: TEXT }]])
})

test("a model without variants in the whole catalog: saving is not blocked, Reasoning and \"Escalation\" have no variants", () => {
  const noVariants = { "no-variants": { name: "No variants", agents: { build: { model: "provider-b/nested/model-small-noreasoning" } } } }
  const s = start(file(noVariants, null), "enter", "enter")
  assert.deepEqual(E.fieldRows(s).map((row) => row.value), [
    "provider-b", "Model Small no reasoning  (nested/model-small-noreasoning)", "—", "—",
  ])
  const saved = stepAll(s, [tab, tab, "enter", pressSave]) // Tab Tab — "Done" (to the agents), there Tab — "Save", Enter
  assert.deepEqual([saved.error, saved.pending, saved.focus], ["", [{ kind: "save", profiles: noVariants, expected: P.serializeProfiles(noVariants) }], "btn:save"])
})

// the mock-up's behavior as reproduced by the state machine

test("a cursor shift clears the error (moveCursor of the mock-up) — in any list; Tab, buttons and an empty list do not touch the error", () => {
  const invalid = start(down, "enter", "space", "space", tab, "enter") // build without a model, "Save": "build: choose a model"
  assert.equal(E.statusLine(invalid).state, "error")
  assert.equal(E.statusLine(step(invalid, tab)).state, "error") // Tab — not the cursor
  assert.equal(E.statusLine(step(invalid, tab, "down")).state, "error") // focus in the "Name" field — there is no list
  assert.equal(stepAll(invalid, [tab, tab, down]).error, "") // the agents' cursor ↓
  assert.equal(step(start(down, "enter", name("X"), { type: "save.failed", message: "failed" }), down).error, "")
  const onAgent = openGeneral({ type: "catalog.failed", error: new Error("catalog lost") })
  assert.deepEqual([onAgent.error, step(onAgent, down).error], ["catalog lost", ""]) // fields ↓
  const single = start(file({ only: { name: "The only one", agents: {} } }, null, { warnings: ["broken"] }), down)
  assert.deepEqual([single.screen.cursor, single.error], [0, ""]) // a list of one row: the cursor in the same place, the error is still cleared
  // the agents are not loaded — we do not move the list, the error is in place
  const failedAgents = start(down, "enter", { type: "agents.failed", error: "agents lost" }, down)
  assert.deepEqual([failedAgents.error, E.statusLine(failedAgents).state], ["agents lost", "error"])
})

test("returning to the profiles clears the error (back of the mock-up): Esc without edits and \"Don't save\"", () => {
  const failed = start(down, "enter", name("X"), { type: "save.failed", message: "failed" })
  const discarded = stepAll(failed, ["back", move(1), confirm("discard")])
  assert.deepEqual([discarded.screen.kind, discarded.error, E.statusLine(discarded)], ["profiles", "", { state: "saved", text: "saved" }])
  const clean = start(down, "enter", { type: "agents.failed", error: "agents lost" })
  assert.deepEqual([step(clean, "back").screen.kind, step(clean, "back").error], ["profiles", ""])
})

test("input in a field does not clear the error (input of the mock-up only edits the draft): it stays until a cursor move, a choice or a save", () => {
  const invalid = start(tab, "enter", name("  "), pressSave) // "Name cannot be empty"
  const typed = stepAll(invalid, [key("test"), name("Name")])
  assert.deepEqual([E.statusLine(typed).state, typed.screen.draft.key, typed.screen.draft.name, E.dirty(typed)], ["error", "test", "Name", true])
  assert.equal(stepAll(typed, [tab, tab, tab, down]).error, "") // from the button around: "Key", "Name", agents — the cursor ↓
})

test("the mock-up's toasts: saving — \"Profile \"…\" saved\" after writing the file; activation — \"… is active\"; deletion — \"Profile deleted\"", () => {
  const ordered = start(down, "enter", name("Renamed"), pressSave, { type: "effects.drained" }) // the executor has already written the file
  assert.deepEqual(ordered.pending, [])
  const done = step(ordered, "save.done")
  assert.deepEqual(done.pending, [{ kind: "toast", message: 'Profile "Renamed" saved' }])
  assert.deepEqual(step(done, { type: "effects.drained" }).pending, [])
  // the name in the toast — as in the file: with the spaces trimmed
  assert.equal(step(start(down, "enter", name("  Name  "), pressSave, { type: "effects.drained" }), "save.done").pending[0].message, 'Profile "Name" saved')
})

// random chains

const deepFreeze = (value) => {
  if (value && typeof value === "object") {
    Object.freeze(value)
    Object.values(value).forEach(deepFreeze)
  }
  return value
}

test("random chains of actions (a deterministic generator): the past state does not mutate, the focus stays a stop of the screen, the modals and the exit — on their screens", () => {
  let seed = 20261128
  const next = (size) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % size
  }
  const pool = [
    down, up, tab, shiftTab, right, left, "enter", "space", "back", pressSave, "save.done", { type: "save.failed", message: "failed" },
    { type: "effects.drained" }, name("Random name"), name(""), key("random-key"), key(""), confirm("save"), confirm("discard"), confirm("cancel"),
    confirm("delete"), confirm("yes"), move(1), move(-1), file(), file({}, null), { type: "catalog.loaded", catalog: CATALOG },
    { type: "catalog.loaded", catalog: [] }, { type: "catalog.failed", error: new Error("catalog lost") },
    { type: "agents.loaded", agents: AGENTS }, { type: "agents.failed", error: "agents unavailable" },
    { type: "agents.loaded", agents: [{ id: "__proto__" }, { id: "constructor" }, ...AGENTS] },
  ]
  let steps = 0
  for (let run = 0; run < 80; run++) {
    let s = start()
    for (let i = 0; i < 200; i++) {
      // the frozen past state: a mutation inside the reducer throws a TypeError
      s = step(deepFreeze(s), pool[next(pool.length)])
      steps++
      const where = `step ${steps}: screen ${s.screen.kind}, focus ${s.focus}, modal ${s.modal?.kind ?? null}`
      assert.ok(E.focusStops(s).includes(s.focus), `focus outside the screen's stops — ${where}`)
      const options = E.optionRows(s).length
      if (s.screen.kind === "agent" && options) assert.ok(s.optionCursor >= 0 && s.optionCursor < options, `the options' cursor outside the panel — ${where}`)
      else assert.equal(s.optionCursor, null, `the options' cursor without options — ${where}`)
      if (s.focus === "options") assert.ok(options > 0, `the panel in focus without options — ${where}`)
      if (s.modal?.kind === "confirm-leave") assert.notEqual(s.screen.kind, "profiles", `the leave modal without a draft — ${where}`)
      if (s.modal?.kind === "confirm-delete") assert.equal(s.screen.kind, "profiles", `the delete modal outside the profile list — ${where}`)
      // wait for save.done after "Save" in the leave modal: the draft is still open, the modal closed, the save in flight
      if (s.leaveAfterSave) assert.ok(s.screen.kind !== "profiles" && s.modal === null && s.inFlight !== null, `the exit is ordered, but there is no save — ${where}`)
      assert.equal(E.statusLine(s).state, s.error ? "error" : E.dirty(s) ? "dirty" : "saved")
      assert.equal(E.dirty(s), s.screen.kind !== "profiles" && JSON.stringify(P.toProfile(s.screen.draft)) !== s.screen.original)
      for (const rows of [E.profileRows(s), E.agentRows(s), E.fieldRows(s), E.optionRows(s)]) assert.ok(rows.filter((row) => row.cursor).length <= 1, `two cursors in a list — ${where}`)
    }
  }
})

test("while waiting for save.done after \"Save\" in the leave modal: Esc does not ask again and does not discard the draft, a repeated \"Save\" does not cancel the exit", () => {
  const waiting = start(down, "enter", name("X"), "back", confirm("save"))
  assert.deepEqual([step(waiting, "back"), step(waiting, { type: "back" })], [waiting, waiting])
  const again = step(waiting, pressSave) // Tab — "Save", Enter: a second order of the same draft
  assert.deepEqual([again.leaveAfterSave, again.screen.kind, again.inFlight.key], [true, "agents", "alpha-beta"])
  assert.equal(again.pending.filter((effect) => effect.kind === "save").length, 2)
  assert.deepEqual(step(again, "save.done").screen, { kind: "profiles", cursor: 1 })
})

test("the catalog went to error while the options panel is open: the focus returns to the first stop of the screen", () => {
  const s = step(openGeneral(right, down), { type: "catalog.failed", error: new Error("catalog lost") })
  assert.deepEqual([s.focus, s.optionCursor, E.focusStops(s)], ["fields", null, ["fields", "btn:done"]])
  assert.equal(E.statusLine(s).state, "error")
})
