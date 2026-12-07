// Profile logic without OpenCode. Does not depend on OpenCode updates — protects the logic, not the API.
import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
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

// Catalog as from model.list: variants in both forms (objects and strings), a disabled model
const CATALOG = [
  { providerID: "provider-a", id: "model-large", name: "Model Large", enabled: true, variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
  { providerID: "provider-a", id: "model-mid", name: "Model Mid", enabled: true, variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
  { providerID: "provider-a", id: "model-small", name: "Model Small", enabled: true, variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
  { providerID: "provider-b", id: "nested/model-small", name: "Model Small", enabled: true, variants: ["low", "medium", "high"] },
  { providerID: "provider-d", id: "model-12b", name: "Model 12B", enabled: false, variants: [] },
]

const { profiles } = P.parseProfiles(JSON.stringify(SEED))
const KEYS = Object.keys(profiles)
const g = profiles["alpha-beta"].agents.general
const draftAlphaOnly = P.draftFromProfile("alpha-only", profiles["alpha-only"])
const draftBetaOnly = P.draftFromProfile("beta-only", profiles["beta-only"])
const draftAlphaBeta = P.draftFromProfile("alpha-beta", profiles["alpha-beta"])
const nw = P.draftNew("alpha-beta", profiles)

// A temporary directory, removed after the test
const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-profiles-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// parseProfiles

test("parseProfiles: seed of three profiles is parsed without warnings", () => {
  const { profiles: parsed, warnings } = P.parseProfiles(JSON.stringify(SEED))
  assert.deepEqual(Object.keys(parsed), ["alpha-only", "alpha-beta", "beta-only"])
  assert.deepEqual(warnings, [])
})

test("parseProfiles: broken JSON gives an empty list and one warning", () => {
  const { profiles: parsed, warnings } = P.parseProfiles("{broken")
  assert.deepEqual(parsed, {})
  assert.equal(warnings.length, 1)
})

test("parseProfiles: document not an object (null, array, number) — empty list and one warning", () => {
  for (const text of ["null", "[]", "42"]) {
    const { profiles: parsed, warnings } = P.parseProfiles(text)
    assert.deepEqual(parsed, {}, text)
    assert.equal(warnings.length, 1, text)
    assert.ok(warnings[0].includes("expected an object"), text)
  }
})

test("parseProfiles: a profile without a name is skipped with a warning, the neighbor is intact", () => {
  const { profiles: parsed, warnings } = P.parseProfiles(JSON.stringify({ broken: { agents: { a: { model: "p/m" } } }, ok: { name: "OK", agents: {} } }))
  assert.deepEqual(Object.keys(parsed), ["ok"])
  assert.ok(warnings.some((w) => w.includes("name is required")))
})

test("parseProfiles: a profile without agents (or agents not an object) is skipped with a warning, the neighbor is intact", () => {
  const { profiles: parsed, warnings } = P.parseProfiles(JSON.stringify({
    noAgents: { name: "N" },
    badAgents: { name: "B", agents: "plan" },
    ok: { name: "OK", agents: { a: { model: "p/m" } } },
  }))
  assert.deepEqual(Object.keys(parsed), ["ok"])
  assert.equal(warnings.length, 2)
  assert.ok(warnings.every((w) => w.includes("agents is required")))
})

test("parseProfiles: an agent without \"provider/model\" is skipped, the neighbor is intact, empty escalate is dropped", () => {
  const { profiles: parsed, warnings } = P.parseProfiles(JSON.stringify({
    p: { name: "P", agents: { bad: { model: "no-slash" }, good: { model: "p/m", escalate: [] } } },
  }))
  assert.deepEqual(Object.keys(parsed.p.agents), ["good"])
  assert.deepEqual(parsed.p.agents.good, { model: "p/m" })
  assert.equal(warnings.length, 1)
})

test("parseProfiles: junk in escalate is dropped, non-array — as without escalation", () => {
  const { profiles: parsed } = P.parseProfiles(JSON.stringify({
    p: { name: "P", agents: {
      junk: { model: "p/m", escalate: ["high", "", 3, null] },
      str: { model: "p/m", escalate: "high" },
      obj: { model: "p/m", escalate: { high: 1 } },
    } },
  }))
  assert.deepEqual(parsed.p.agents, { junk: { model: "p/m", escalate: ["high"] }, str: { model: "p/m" }, obj: { model: "p/m" } })
})

test("parseProfiles: broken escalate is noticed — non-array disables escalation, non-strings are skipped", () => {
  const parse = (escalate) => P.parseProfiles(JSON.stringify({ p: { name: "P", agents: { a: { model: "p/m", escalate } } } }))
  const str = parse("high")
  assert.deepEqual(str.profiles.p.agents.a, { model: "p/m" })
  assert.ok(str.warnings.some((w) => w.includes("must be an array")))
  const junk = parse(["low", 5, null])
  assert.deepEqual(junk.profiles.p.agents.a, { model: "p/m", escalate: ["low"] })
  assert.ok(junk.warnings.some((w) => w.includes("non-strings")))
  for (const escalate of [null, []]) assert.deepEqual(parse(escalate).warnings, [], JSON.stringify(escalate)) // intact escalation — without warnings
})

test("parseProfiles: profile key __proto__ is skipped with a warning, the result prototype is not replaced", () => {
  const { profiles: parsed, warnings } = P.parseProfiles('{"__proto__": {"name":"X","agents":{}},"ok":{"name":"OK","agents":{"general":{"model":"p/m"}}}}')
  assert.deepEqual(Object.keys(parsed), ["ok"])
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0].includes("invalid key"))
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype)
})

test("parseProfiles: agent name __proto__ is skipped with a warning, the neighbor is intact", () => {
  const { profiles: parsed, warnings } = P.parseProfiles('{"ok":{"name":"OK","agents":{"general":{"model":"p/m"},"__proto__":{"model":"p/m"}}}}')
  assert.deepEqual(Object.keys(parsed.ok.agents), ["general"])
  assert.deepEqual(parsed.ok.agents.general, { model: "p/m" })
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0].includes("invalid agent name"))
})

test("parseProfiles: control characters in a name are stripped — Esc, BEL, DEL and C1 do not reach the terminal and the palette", () => {
  const { profiles: parsed, warnings } = P.parseProfiles('{"p":{"name":"\\u001b[2JWorking\\u0007","agents":{}},"ok":{"name":"OK","agents":{}}}')
  assert.equal(parsed.p.name, "[2JWorking")
  assert.deepEqual(Object.keys(parsed), ["p", "ok"])
  assert.deepEqual(warnings, [])
  // raw DEL and C1 in the file text — JSON allows them — they go away the same way
  assert.equal(P.parseProfiles('{"p":{"name":"A\u007fB\u0085C\u009f","agents":{}}}').profiles.p.name, "ABC")
  // everything that is not a control character stays: spaces, NBSP, typography, emoji
  assert.equal(P.parseProfiles('{"p":{"name":" ·\u00a0→ 😀 A ","agents":{}}}').profiles.p.name, " ·\u00a0→ 😀 A ")
})

test("parseProfiles: a name of only control characters — as empty: the profile is skipped with \"name is required\", the neighbor is intact", () => {
  const { profiles: parsed, warnings } = P.parseProfiles('{"ghost":{"name":"\\u001b\\u0007\\u009f","agents":{}},"ok":{"name":"OK","agents":{}}}')
  assert.deepEqual(Object.keys(parsed), ["ok"]) // like a profile with "name": ""
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0].includes('profile "ghost": name is required'))
  assert.deepEqual(P.parseProfiles('{"ghost":{"name":"\\u001b[2J\\u0007","agents":{}}}').profiles.ghost.name, "[2J") // sequence parameters are ordinary text, they stay
})

test("parseProfiles: two keys with control characters in a row — both skipped, a warning each, the neighbors are intact", () => {
  const { profiles: parsed, warnings } = P.parseProfiles('{"\\u001b]0;pwn\\u0007x":{"name":"X","agents":{}},"ok":{"name":"OK","agents":{}},"y\\u007f\\u009f":{"name":"Y","agents":{}},"ok2":{"name":"OK2","agents":{}}}')
  assert.deepEqual(Object.keys(parsed), ["ok", "ok2"])
  // CONTROL.test on the second key would say "clean": the g-flag regex has lastIndex
  assert.equal(warnings.length, 2)
  assert.ok(warnings.every((w) => w.includes("invalid key")), warnings.join(" | "))
  assert.ok(warnings[0].includes('profile "]0;pwnx"') && warnings[1].includes('profile "y"'), warnings.join(" | ")) // in the warning the key is cleaned
  assert.ok(warnings.every((w) => !/[\u0000-\u001f\u007f-\u009f]/.test(w))) // the warnings themselves do not break the terminal
})

test("parseProfiles: two agents in a row with control characters in the name — both skipped, a warning each with the cleaned name, the neighbors are intact", () => {
  const text = JSON.stringify({
    p: {
      name: "P",
      agents: {
        plan: { model: "provider-a/model-large", variant: "high" },
        "bad\u001b[2Jname": { model: "provider-a/model-large" }, // with a model: before it silently got into the profile as an invisible string
        "wo\u0007rk\u009f": { model: "" }, // without a model: before the raw name went to the warning
        build: { model: "provider-a/model-large", variant: "low", escalate: ["high"] },
      },
    },
  })
  const { profiles: parsed, warnings } = P.parseProfiles(text)
  assert.deepEqual(parsed.p.agents, { plan: { model: "provider-a/model-large", variant: "high" }, build: { model: "provider-a/model-large", variant: "low", escalate: ["high"] } })
  assert.deepEqual(warnings, [
    "p.bad[2Jname: invalid agent name (control characters) — skipped", // Esc went away, "[2J" is ordinary text
    "p.work: invalid agent name (control characters) — skipped",
  ])
  assert.ok(warnings.every((w) => !/[\u0000-\u001f\u007f-\u009f]/.test(w)), warnings.join(" | ")) // the warnings themselves do not break the terminal
  assert.equal(P.CONTROL.lastIndex, 0) // replace, unlike CONTROL.test, leaves no state on the regex: the second agent is checked just like the first
})

test("parseProfiles: a key without control characters but not per KEY_RE (my_profile) — accepted, as before", () => {
  const { profiles: parsed, warnings } = P.parseProfiles('{"my_profile":{"name":"My","agents":{}}}')
  assert.deepEqual(Object.keys(parsed), ["my_profile"])
  assert.deepEqual(warnings, [])
  assert.equal(P.KEY_RE.test("my_profile"), false) // the key format is checked only by the editor for a new profile
})

test("CONTROL: one set of characters everywhere — C0, DEL and C1 are removed in full, the rest is not touched", () => {
  assert.equal(P.CONTROL.global, true) // one replacement removes all occurrences
  for (const char of ["\u0000", "\u0008", "\u001b", "\u001f", "\u007f", "\u0080", "\u009f"]) assert.equal(char.replace(P.CONTROL, ""), "", `U+${char.codePointAt(0).toString(16)}`)
  for (const char of [" ", "\u00a0", "·", "→", "😀", "A", "a"]) assert.equal(char.replace(P.CONTROL, ""), char, `U+${char.codePointAt(0).toString(16)}`)
  assert.equal("a\u001bb\u0007c\u009fd".replace(P.CONTROL, ""), "abcd")
})

// serializeProfiles

test("serializeProfiles: indent 2 and a newline at the end", () => {
  assert.equal(P.serializeProfiles({ a: { name: "A", agents: {} } }), '{\n  "a": {\n    "name": "A",\n    "agents": {}\n  }\n}\n')
})

// chainOf, splitRef

test("chainOf: base + escalation in one chain", () => {
  assert.deepEqual(P.chainOf(profiles["beta-only"].agents.build), ["medium", "high"])
})

test("chainOf: without a variant the base is an empty string (default)", () => {
  assert.deepEqual(P.chainOf({ escalate: ["high"] }), ["", "high"])
  assert.deepEqual(P.chainOf({ model: "p/m" }), [""])
})

test("splitRef: splits on the first slash, the id may contain \"/\"", () => {
  assert.deepEqual(P.splitRef("provider-b/nested/model-small"), ["provider-b", "nested/model-small"])
})

test("splitRef: without a provider — both parts are empty", () => {
  assert.deepEqual(P.splitRef(""), ["", ""])
  assert.deepEqual(P.splitRef("/model"), ["", ""])
})

// sameModel

test("sameModel: the reference equals the row — provider, id and variant", () => {
  assert.equal(P.sameModel({ providerID: "provider-a", id: "model-large", variant: "high" }, profiles["alpha-only"].agents.plan), true)
  // a nested model id is compared as a whole: the id itself may contain "/"
  assert.equal(
    P.sameModel({ providerID: "provider-b", id: "nested/model-small", variant: "medium" }, profiles["beta-only"].agents.build),
    true,
  )
})

test("sameModel: \"default\" and a missing variant are the same thing", () => {
  assert.equal(P.sameModel({ providerID: "provider-a", id: "model-large" }, { model: "provider-a/model-large" }), true)
  assert.equal(
    P.sameModel({ providerID: "provider-a", id: "model-large", variant: "default" }, { model: "provider-a/model-large" }),
    true,
  )
})

test("sameModel: another variant, another model or another provider — false", () => {
  assert.equal(P.sameModel({ providerID: "provider-a", id: "model-large", variant: "low" }, profiles["alpha-only"].agents.plan), false)
  assert.equal(P.sameModel({ providerID: "provider-a", id: "model-small", variant: "high" }, profiles["alpha-only"].agents.plan), false)
  assert.equal(P.sameModel({ providerID: "provider-b", id: "model-large", variant: "high" }, profiles["alpha-only"].agents.plan), false)
  // the id of a nested model under a wrong provider
  assert.equal(
    P.sameModel({ providerID: "provider-a", id: "nested/model-small", variant: "medium" }, profiles["beta-only"].agents.build),
    false,
  )
})

test("sameModel: no reference (null, undefined) — false, whatever the row", () => {
  assert.equal(P.sameModel(null, profiles["alpha-only"].agents.plan), false)
  assert.equal(P.sameModel(undefined, profiles["alpha-only"].agents.plan), false)
})

// isDefaultChoice

test("isDefaultChoice: no model at all is the default choice, whatever the catalog default is", () => {
  assert.equal(P.isDefaultChoice(null, { providerID: "provider-a", id: "model-large" }), true)
  assert.equal(P.isDefaultChoice(undefined, undefined), true)
})

test("isDefaultChoice: the catalog default exactly — \"default\" equals a missing variant", () => {
  const def = { providerID: "provider-a", id: "model-large" }
  assert.equal(P.isDefaultChoice({ providerID: "provider-a", id: "model-large" }, def), true)
  assert.equal(P.isDefaultChoice({ providerID: "provider-a", id: "model-large", variant: "default" }, def), true)
})

test("isDefaultChoice: another model, another provider or a picked variant — an explicit choice", () => {
  const def = { providerID: "provider-a", id: "model-large" }
  assert.equal(P.isDefaultChoice({ providerID: "provider-a", id: "model-small" }, def), false)
  assert.equal(P.isDefaultChoice({ providerID: "provider-b", id: "model-large" }, def), false)
  assert.equal(P.isDefaultChoice({ providerID: "provider-a", id: "model-large", variant: "high" }, def), false)
})

test("isDefaultChoice: the default is not known — a session with a model is an explicit choice", () => {
  assert.equal(P.isDefaultChoice({ providerID: "provider-a", id: "model-large" }, null), false)
  assert.equal(P.isDefaultChoice({ providerID: "provider-a", id: "model-large" }, undefined), false)
})

// catalog: providersOf, modelsOf, variantsOf, shortName, levelsAbove

test("providersOf/modelsOf: disabled ones do not enter, catalog order", () => {
  assert.deepEqual(P.providersOf(CATALOG), ["provider-a", "provider-b"])
  assert.equal(P.modelsOf(CATALOG, "provider-a").length, 3)
})

test("variantsOf: both forms of catalog variants — objects and strings", () => {
  assert.deepEqual(P.variantsOf(CATALOG, "provider-a/model-large"), ["low", "high", "max"])
  assert.deepEqual(P.variantsOf(CATALOG, "provider-b/nested/model-small"), ["low", "medium", "high"])
})

test("shortName: the name from the catalog, otherwise the last segment of the id", () => {
  assert.equal(P.shortName(CATALOG, "provider-a/model-small"), "Model Small")
  assert.equal(P.shortName(CATALOG, "provider-d/nope/x"), "x")
})

test("levelsAbove: only levels above the base, with an empty base — all", () => {
  const ref = "provider-b/nested/model-small"
  assert.deepEqual(P.levelsAbove(CATALOG, ref, "medium"), ["high"])
  assert.deepEqual(P.levelsAbove(CATALOG, ref, ""), ["low", "medium", "high"])
})

// lists and the "Agent" screen: profileSummary, describe, agentFields, fieldOptions

test("profileSummary: number of agents and unique models", () => {
  assert.equal(P.profileSummary(profiles["alpha-beta"]), "4 agents · model-large + model-small")
})

test("describe: model#variant → escalation steps; without a model — the placeholder", () => {
  assert.equal(P.describe(g, CATALOG), "Model Small#low → medium → high")
  assert.equal(P.describe({ model: "" }, CATALOG), "— no model selected")
})

test("agentFields: four fields in screen order; without variants — \"—\"", () => {
  const fields = P.agentFields(g, CATALOG)
  assert.deepEqual(fields.map((f) => f.id), ["provider", "model", "reasoning", "escalation"])
  assert.equal(fields[1].value, "Model Small  (nested/model-small)")
  assert.equal(fields[3].value, "low → medium → high")
  const noVariants = P.agentFields({ model: "provider-d/model-12b" }, CATALOG)
  assert.equal(noVariants[2].value, "—")
  assert.equal(noVariants[3].value, "—")
})

test("agentFields: the provider; reasoning for an empty variant — default", () => {
  const fields = P.agentFields({ model: "provider-a/model-large", variant: "", escalate: [] }, CATALOG)
  assert.equal(fields[0].value, "provider-a")
  assert.equal(fields[2].value, "default")
})

test("agentFields: with a default base the escalation chain starts with \"default\"", () => {
  const escalation = (escalate) => P.agentFields({ model: "provider-b/nested/model-small", variant: "", escalate }, CATALOG)[3].value
  assert.equal(escalation(["high"]), "default → high")
  assert.equal(escalation([]), "default")
})

test("fieldOptions(provider/model/reasoning): exactly one selected option", () => {
  const cases = [["provider", "value", "provider-b"], ["model", "value", g.model], ["reasoning", "text", "low"]]
  for (const [fieldId, pick, expected] of cases) {
    const chosen = P.fieldOptions(fieldId, g, CATALOG).filter((o) => o.committed === true)
    assert.equal(chosen.length, 1, fieldId)
    assert.equal(chosen[0][pick], expected, fieldId)
  }
})

test("fieldOptions: the current variant is unavailable — the first in the list is selected", () => {
  const chosen = (fieldId, row) => P.fieldOptions(fieldId, row, CATALOG).filter((o) => o.committed === true)
  assert.deepEqual(chosen("provider", { model: "" }).map((o) => o.value), ["provider-a"])
  assert.deepEqual(chosen("model", { model: "provider-b/other" }).map((o) => o.value), ["provider-b/nested/model-small"])
  assert.deepEqual(chosen("reasoning", { model: "provider-a/model-large", variant: "medium" }).map((o) => o.text), ["default"])
})

test("fieldOptions(model/reasoning): the model text with the id, the default value — an empty string", () => {
  assert.deepEqual(P.fieldOptions("model", g, CATALOG).map((o) => o.text), ["Model Small  (nested/model-small)"])
  assert.deepEqual(P.fieldOptions("reasoning", g, CATALOG).map((o) => [o.text, o.value]), [["default", ""], ["low", "low"], ["medium", "medium"], ["high", "high"]])
})

test("fieldOptions(escalation): the base as the first row, then levels with [x]/[ ]", () => {
  assert.deepEqual(P.fieldOptions("escalation", g, CATALOG), [
    { base: true, text: "low" },
    { text: "[x] medium", value: "medium" },
    { text: "[x] high", value: "high" },
  ])
})

test("fieldOptions(escalation): an unchecked level — [ ], without a variant the base is default", () => {
  assert.deepEqual(P.fieldOptions("escalation", { model: "provider-a/model-large", variant: "", escalate: [] }, CATALOG), [
    { base: true, text: "default" },
    { text: "[ ] low", value: "low" },
    { text: "[ ] high", value: "high" },
    { text: "[ ] max", value: "max" },
  ])
})

// draft: sortedAgents, draftFromProfile, draftNew

test("sortedAgents: built-in in order, the rest alphabetically", () => {
  assert.deepEqual(P.sortedAgents({ reviewer: {}, general: {}, plan: {} }), ["plan", "general", "reviewer"])
  assert.deepEqual(P.sortedAgents({ zeta: {}, reviewer: {}, general: {} }), ["general", "reviewer", "zeta"]) // custom ones alphabetically
})

test("draftFromProfile: carries over the key and the name; a row without a variant gets variant \"\"", () => {
  const draft = P.draftFromProfile("alpha-beta", profiles["alpha-beta"])
  assert.deepEqual([draft.key, draft.name, draft.isNew], ["alpha-beta", "Mixed", false])
  assert.deepEqual(P.draftFromProfile("k", { name: "N", agents: { a: { model: "p/m" } } }), {
    key: "k", name: "N", isNew: false, agents: { a: { model: "p/m", variant: "", escalate: [] } },
  })
})

test("draftNew: copies the source agents", () => {
  assert.deepEqual(nw, { ...draftAlphaBeta, key: "", name: "New profile", isNew: true })
})

test("draftNew without a source gives an empty profile", () => {
  assert.deepEqual(P.draftNew("no-such-profile", profiles), { key: "", name: "New profile", isNew: true, agents: {} })
})

test("draftNew: a __proto__ source is not taken through the prototype — an empty profile without an exception; an ordinary source is copied", () => {
  const source = { alpha: { name: "Q", agents: { general: { model: "p/m" } } } }
  assert.deepEqual(P.draftNew("__proto__", source), { key: "", name: "New profile", isNew: true, agents: {} })
  assert.deepEqual(P.draftNew("alpha", source), { key: "", name: "New profile", isNew: true, agents: { general: { model: "p/m", variant: "", escalate: [] } } })
})

// draft edits: setProvider, setModel, setBaseVariant, toggleEscalation, toggleAgent

test("setProvider: the same provider — the same object, another one — the variant and escalation are reset", () => {
  assert.equal(P.setProvider(draftAlphaBeta, "general", "provider-b", CATALOG), draftAlphaBeta)
  const switched = P.setProvider(draftAlphaBeta, "general", "provider-a", CATALOG)
  assert.deepEqual(switched.agents.general, { model: "provider-a/model-large", variant: "", escalate: [] })
  assert.deepEqual(draftAlphaBeta, P.draftFromProfile("alpha-beta", SEED["alpha-beta"])) // the original profile is not modified
})

test("setProvider: a provider without models clears the model", () => {
  assert.deepEqual(P.setProvider(draftAlphaBeta, "general", "provider-d", CATALOG).agents.general, { model: "", variant: "", escalate: [] })
})

test("setModel: the variant is kept if the new model has it; the draft is valid", () => {
  const draft = P.setModel(draftAlphaOnly, "general", "provider-a/model-large", CATALOG)
  assert.deepEqual(draft.agents.general, { model: "provider-a/model-large", variant: "low", escalate: ["high", "max"] })
  assert.deepEqual(P.validateDraft(draft, CATALOG, KEYS), [])
})

test("setModel resets the variant and the levels the new model does not have", () => {
  // model-mid has no level medium: the base low stays, medium leaves the escalation
  assert.deepEqual(P.setModel(draftBetaOnly, "general", "provider-a/model-large", CATALOG).agents.general, { model: "provider-a/model-large", variant: "low", escalate: ["high"] })
  // there is no medium base for model-large — the variant is reset to default
  assert.deepEqual(P.setModel(draftBetaOnly, "build", "provider-a/model-large", CATALOG).agents.build, { model: "provider-a/model-large", variant: "", escalate: ["high"] })
})

test("setBaseVariant: levels below the new base leave the escalation", () => {
  const medium = P.setBaseVariant(draftBetaOnly, "general", "medium", CATALOG)
  assert.deepEqual(medium.agents.general, { model: "provider-b/nested/model-small", variant: "medium", escalate: ["high"] })
  assert.deepEqual(P.setBaseVariant(medium, "general", "high", CATALOG).agents.general, { model: "provider-b/nested/model-small", variant: "high", escalate: [] })
})

test("setBaseVariant + toggleEscalation: a level is set and unset, the model is not changed", () => {
  const draft = { key: "x", name: "X", isNew: false, agents: { general: { model: "provider-a/model-large", variant: "", escalate: [] } } }
  const once = P.toggleEscalation(P.setBaseVariant(draft, "general", "high", CATALOG), "general", "max", CATALOG)
  assert.deepEqual(once.agents.general, { model: "provider-a/model-large", variant: "high", escalate: ["max"] })
  assert.deepEqual(P.toggleEscalation(once, "general", "max", CATALOG).agents.general, { model: "provider-a/model-large", variant: "high", escalate: [] })
})

test("toggleEscalation: keeps the catalog order, not the selection order", () => {
  const draft = { key: "x", name: "X", isNew: false, agents: { general: { model: "provider-a/model-large", variant: "low", escalate: [] } } }
  const withMax = P.toggleEscalation(draft, "general", "max", CATALOG)
  assert.deepEqual(P.toggleEscalation(withMax, "general", "high", CATALOG).agents.general.escalate, ["high", "max"])
})

test("toggleEscalation does not let the base into the escalation", () => {
  assert.deepEqual(P.toggleEscalation(draftAlphaBeta, "general", "low", CATALOG).agents.general, { model: "provider-b/nested/model-small", variant: "low", escalate: ["medium", "high"] })
})

test("toggleAgent: adds an empty agent and removes it", () => {
  const withReviewer = P.toggleAgent(nw, "reviewer")
  assert.deepEqual(withReviewer.agents.reviewer, { model: "", variant: "", escalate: [] })
  assert.equal("reviewer" in P.toggleAgent(withReviewer, "reviewer").agents, false)
})

test("toggleAgent: a __proto__ name is not added — the same draft, the agents prototype is not replaced", () => {
  const result = P.toggleAgent(nw, "__proto__")
  assert.equal(result, nw)
  assert.equal(Object.getPrototypeOf(result.agents), Object.prototype)
})

test("withRow updates only one agent", () => {
  const edits = [
    ["setProvider", (d) => P.setProvider(d, "general", "provider-a", CATALOG)],
    ["setModel", (d) => P.setModel(d, "general", "provider-a/model-large", CATALOG)],
    ["setBaseVariant", (d) => P.setBaseVariant(d, "general", "high", CATALOG)],
    ["toggleEscalation", (d) => P.toggleEscalation(d, "general", "high", CATALOG)],
  ]
  const { agents: before, ...origin } = draftAlphaBeta
  for (const [name, edit] of edits) {
    const { agents, ...rest } = edit(draftAlphaBeta)
    assert.deepEqual(agents, { ...before, general: agents.general }, name) // the other agents are in place and not touched
    assert.deepEqual(rest, origin, name)
  }
})

// validateDraft

test("validateDraft: a new profile — the key is required and unique, the name is non-empty", () => {
  assert.deepEqual(P.validateDraft(nw, CATALOG, KEYS), ["Key: letters, digits and hyphens, starting with a letter or digit"])
  assert.deepEqual(P.validateDraft({ ...nw, key: "alpha-beta" }, CATALOG, KEYS), ['Key "alpha-beta" is already taken'])
  assert.ok(P.validateDraft({ ...nw, name: "  " }, CATALOG, KEYS).includes("Name cannot be empty"))
})

// validate() of the mock-up (not shipped) — literally its lines 135, 138–140 and 370–383;
// the reference — three models from its lines 87, 90, 92 (variants as strings). So the texts and the order of the messages are checked against the mock-up itself, not a paraphrase.
const demoState = { profiles: { "alpha-only": {}, "alpha-beta": {} }, draft: undefined } // S of the mock-up: profiles and draft
const demoValidate = new Function(
  "CATALOG",
  "KEY_RE",
  "S",
  `const splitRef = (ref) => { const i = ref.indexOf("/"); return [ref.slice(0, i), ref.slice(i + 1)]; };
const modelByRef = (ref) => { const [p, id] = splitRef(ref); return CATALOG.find((m) => m.providerID === p && m.id === id); };
const variantsOf = (ref) => modelByRef(ref)?.variants ?? [];
const shortName = (ref) => modelByRef(ref)?.name ?? splitRef(ref)[1].split("/").pop();
return function validate() {
  const d = S.draft, errors = [];
  if (d.isNew && !KEY_RE.test(d.key)) errors.push("Key: letters, digits and hyphens, starting with a letter or digit");
  if (d.isNew && d.key in S.profiles) errors.push(\`Key "\${d.key}" is already taken\`);
  if (!d.name.trim()) errors.push("Name cannot be empty");
  for (const [a, r] of Object.entries(d.agents)) {
    if (!r.model) { errors.push(\`\${a}: choose a model\`); continue; }
    const vs = variantsOf(r.model);
    if (!vs.length) continue;
    if (r.variant && !vs.includes(r.variant)) errors.push(\`\${a}: variant \${r.variant} does not exist for \${shortName(r.model)}\`);
    for (const v of r.escalate) if (!vs.includes(v)) errors.push(\`\${a}: level \${v} does not exist for \${shortName(r.model)}\`);
  }
  return errors;
};`,
)(
  [
    { providerID: "provider-a", id: "model-large", name: "Model Large", variants: ["low", "high", "max"] },
    { providerID: "provider-b", id: "nested/model-small", name: "Model Small", variants: ["low", "medium", "high"] },
    { providerID: "provider-d", id: "model-4b", name: "Model 4B", variants: [] },
  ],
  P.KEY_RE,
  demoState,
)
const demoErrors = (draft) => {
  demoState.draft = draft
  return demoValidate()
}

test("validateDraft: the messages and their order are literally as in validate() of the mock-up — on drafts with all kinds of errors", () => {
  const row = (model, variant, escalate = []) => ({ model, variant, escalate })
  const drafts = [
    { key: "", name: "", isNew: true, agents: {} },
    { key: "alpha-beta", name: "  ", isNew: true, agents: {} },
    { key: "-bad key", name: "Name", isNew: true, agents: {} },
    { key: "test", name: "New", isNew: true, agents: { plan: row(""), build: row("provider-a/model-large", "ultra", ["ultra", "max", "low"]), general: row("provider-b/nested/model-small", "low", ["high", "high"]) } },
    { key: "nope/model", name: "X", isNew: false, agents: { general: row("provider-d/model-4b", "ultra", ["x"]), other: row("nope/model", "y", ["z"]) } },
    { key: "alpha-beta", name: "Existing", isNew: false, agents: { plan: row("provider-a/model-large", "max"), explore: row("provider-b/nested/model-small", "high", ["medium"]) } },
  ]
  for (const draft of drafts) {
    const catalog = [
      { providerID: "provider-a", id: "model-large", name: "Model Large", enabled: true, variants: [{ id: "low" }, { id: "high" }, { id: "max" }] }, // variants as objects — like model.list
      { providerID: "provider-b", id: "nested/model-small", name: "Model Small", enabled: true, variants: ["low", "medium", "high"] },
      { providerID: "provider-d", id: "model-4b", name: "Model 4B", enabled: true, variants: [] },
    ]
    assert.deepEqual(P.validateDraft(draft, catalog, Object.keys(demoState.profiles)), demoErrors(draft), JSON.stringify(draft))
  }
  // the only intentional discrepancy: a name of only control characters — the mock-up counts it non-empty, the module — empty
  assert.deepEqual(demoErrors({ ...drafts[0], key: "ok", name: "\u001b\u0007" }), [])
  assert.deepEqual(P.validateDraft({ ...drafts[0], key: "ok", name: "\u001b\u0007" }, [], []), ["Name cannot be empty"])
})

test("validateDraft: the key format — lowercase Latin letters, digits and hyphens, not starting with a hyphen", () => {
  for (const key of ["a", "0", "a-b", "alpha-only"]) assert.deepEqual(P.validateDraft({ ...nw, key }, CATALOG, []), [], key)
  for (const key of ["-lead", "UPPER", "under_score", "with space", "Cyrillic"]) {
    assert.ok(P.validateDraft({ ...nw, key }, CATALOG, []).includes("Key: letters, digits and hyphens, starting with a letter or digit"), key)
  }
})

test("validateDraft: the key of an existing profile is not checked — neither the format nor the uniqueness", () => {
  assert.deepEqual(P.validateDraft({ ...draftAlphaOnly, key: "Not a key" }, CATALOG, KEYS), [])
  assert.deepEqual(P.validateDraft({ ...draftAlphaOnly, key: "alpha-only" }, CATALOG, KEYS), [])
})

test("validateDraft: an agent without a model — an error", () => {
  assert.deepEqual(P.validateDraft(P.toggleAgent(draftAlphaBeta, "reviewer"), CATALOG, KEYS), ["reviewer: choose a model"])
})

test("validateDraft: a variant and a level not in the catalog — an error for each", () => {
  const general = { model: "provider-b/nested/model-small", variant: "ultra", escalate: ["ultra"] }
  const errors = P.validateDraft({ ...draftBetaOnly, agents: { ...draftBetaOnly.agents, general } }, CATALOG, KEYS)
  assert.ok(errors.some((e) => e.includes("variant ultra")))
  assert.ok(errors.some((e) => e.includes("level ultra")))
})

test("validateDraft: a model without variants or outside the catalog is not blocked", () => {
  const row = (model) => ({ ...draftAlphaBeta, agents: { ...draftAlphaBeta.agents, general: { model, variant: "low", escalate: ["high"] } } })
  assert.deepEqual(P.validateDraft(row("provider-d/model-12b"), CATALOG, KEYS), [])
  assert.deepEqual(P.validateDraft(row("nope/model"), CATALOG, KEYS), [])
})

test("validateDraft: a name of only control characters — as empty (the same error as toProfile); characters inside the name — not empty", () => {
  assert.deepEqual(P.validateDraft({ ...draftAlphaOnly, name: "\u001b\u0007" }, CATALOG, KEYS), ["Name cannot be empty"])
  assert.equal(P.toProfile({ ...draftAlphaOnly, name: "\u001b\u0007" }).name, "")
  assert.deepEqual(P.validateDraft({ ...draftAlphaOnly, name: " \u001b[2JName\u0007 " }, CATALOG, KEYS), [])
})

// toProfile

test("toProfile: empty variant and escalate do not get into the profile", () => {
  assert.deepEqual(P.toProfile({ key: "x", name: "N", isNew: false, agents: { general: { model: "p/m", variant: "", escalate: [] } } }), { name: "N", agents: { general: { model: "p/m" } } })
})

test("toProfile: the name is trimmed", () => {
  assert.equal(P.toProfile({ ...draftAlphaOnly, name: "  Name  " }).name, "Name")
})

test("toProfile: control characters are stripped from a typed or pasted name; a name of only them — as empty", () => {
  assert.equal(P.toProfile({ ...draftAlphaOnly, name: "\u001b]0;spoofed\u0007Working" }).name, "]0;spoofedWorking")
  assert.equal(P.toProfile({ ...draftAlphaOnly, name: "  \u001b[2J Name\u0007 \n " }).name, "[2J Name")
  assert.equal(P.toProfile({ ...draftAlphaOnly, name: "\u001b\u0007\u009f" }).name, "")
  assert.equal(P.toProfile({ ...draftAlphaOnly, name: "" }).name, "")
  assert.equal(draftAlphaOnly.name, "Provider A only") // the draft is not modified
})

test("toProfile → serializeProfiles → parseProfiles: a name with control characters passes the round without loss and warnings", () => {
  const profile = P.toProfile({ ...draftAlphaOnly, name: "Name\u001b[2J\u0007" })
  assert.equal(profile.name, "Name[2J")
  assert.equal(P.serializeProfiles({ a: profile }).includes("\\u001b"), false) // it does not get into the file either
  assert.deepEqual(P.parseProfiles(P.serializeProfiles({ a: profile })), { profiles: { a: profile }, warnings: [] })
})

test("toProfile → serializeProfiles → parseProfiles: the profile passes the round without loss", () => {
  const profile = P.toProfile(draftAlphaOnly)
  assert.deepEqual(P.parseProfiles(P.serializeProfiles({ a: profile })).profiles.a, profile)
})

// fs: loadProfiles, saveProfiles, readActiveKey, setActiveKey

test("loadProfiles: no file — empty list, no warnings, empty text", () => {
  const { profiles: parsed, warnings, text } = P.loadProfiles("/nonexistent/path")
  assert.deepEqual(parsed, {})
  assert.deepEqual(warnings, [])
  assert.equal(text, "")
})

test("configDir: XDG_CONFIG_HOME wins, else ~/.config; both end with opencode", () => {
  assert.equal(P.configDir({ XDG_CONFIG_HOME: "/xdg" }), join("/xdg", "opencode"))
  assert.equal(P.configDir({}), join(homedir(), ".config", "opencode"))
  assert.equal(P.dataDir({ XDG_CONFIG_HOME: "/xdg" }), join("/xdg", "opencode", "agent-profiles"))
})

test("loadProfiles: missing file is the empty state, not a warning", () => {
  const missing = join(tmpdir(), `ap-missing-${process.pid}`, "profiles.json")
  assert.deepEqual(P.loadProfiles(missing), { profiles: {}, warnings: [], text: "" })
})

test("loadProfiles: unreadable for another reason stays a warning; ensureDataDir is idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "ap-data-"))
  try {
    assert.equal(P.loadProfiles(dir).warnings.length, 1) // a directory: EISDIR, not ENOENT
    P.ensureDataDir(join(dir, "a", "b"))
    P.ensureDataDir(join(dir, "a", "b"))
    assert.ok(existsSync(join(dir, "a", "b")))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("loadProfiles: a real profiles.json — three profiles without warnings", () => {
  const { profiles: real, warnings } = P.loadProfiles(new URL("./fixtures/profiles.json", import.meta.url).pathname)
  assert.equal(Object.keys(real).length, 3)
  assert.deepEqual(warnings, [])
  assert.deepEqual(real["alpha-beta"].agents.general, { model: "provider-b/nested/model-small", variant: "low", escalate: ["medium", "high"] })
})

test("loadProfiles: text — the original content of the file, without re-serialization", (t) => {
  const file = join(tempDir(t), "profiles.json")
  const source = '{ "a": { "name": "A", "agents": {} } }\n' // a non-canonical write — the freshness check compares byte for byte
  writeFileSync(file, source)
  assert.equal(P.loadProfiles(file).text, source)
})

test("saveProfiles + loadProfiles: the same set of profiles", (t) => {
  const file = join(tempDir(t), "profiles.json")
  P.saveProfiles(file, profiles)
  assert.deepEqual(P.loadProfiles(file), { profiles, warnings: [], text: P.serializeProfiles(profiles) })
})

test("saveProfiles: expected equals the current content — writes", (t) => {
  const file = join(tempDir(t), "profiles.json")
  P.saveProfiles(file, { a: { name: "A", agents: {} } })
  const opened = P.loadProfiles(file).text
  P.saveProfiles(file, profiles, opened)
  assert.equal(readFileSync(file, "utf8"), P.serializeProfiles(profiles))
})

test("saveProfiles: the file was changed externally since the read — an error instead of losing the edit, the file is intact, no .tmp left", (t) => {
  const file = join(tempDir(t), "profiles.json")
  P.saveProfiles(file, { a: { name: "A", agents: {} } })
  const opened = P.loadProfiles(file).text
  const external = P.serializeProfiles({ b: { name: "Edit by a second window", agents: {} } })
  writeFileSync(file, external)
  assert.throws(() => P.saveProfiles(file, profiles, opened), /changed externally/)
  assert.equal(readFileSync(file, "utf8"), external)
  assert.equal(existsSync(`${file}.tmp`), false)
})

test("saveProfiles: the file did not exist and expected is empty — creates it", (t) => {
  const file = join(tempDir(t), "profiles.json")
  P.saveProfiles(file, profiles, "")
  assert.equal(readFileSync(file, "utf8"), P.serializeProfiles(profiles))
})

test("readActiveKey: the marker is written, read and removed", (t) => {
  const marker = join(tempDir(t), "profile.json")
  P.setActiveKey(marker, "x")
  assert.equal(P.readActiveKey(marker, { x: {} }), "x")
  assert.equal(P.readActiveKey(marker, { other: {} }), null)
  P.setActiveKey(marker, null)
  assert.equal(existsSync(marker), false)
})

test("readActiveKey: no file or a broken file — null", (t) => {
  const marker = join(tempDir(t), "profile.json")
  assert.equal(P.readActiveKey(marker, { x: {} }), null)
  writeFileSync(marker, "{not json")
  assert.equal(P.readActiveKey(marker, { x: {} }), null)
})

test("readActiveKey: __proto__ and a non-string in the marker — null; an ordinary key is returned", (t) => {
  const marker = join(tempDir(t), "profile.json")
  const read = (content, known) => { writeFileSync(marker, content); return P.readActiveKey(marker, known) }
  assert.equal(read('{"profile":"__proto__"}', {}), null)
  assert.equal(read('{"profile":5}', { 5: {} }), null) // "5" is a valid profile key, but in the marker it is a number
  assert.equal(read('{"profile":"x"}', { x: {} }), "x")
})

test("setActiveKey: the marker is written atomically — no .tmp leftover, the content is valid JSON", (t) => {
  const marker = join(tempDir(t), "profile.json")
  P.setActiveKey(marker, "x")
  assert.equal(existsSync(`${marker}.tmp`), false)
  assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), { profile: "x" })
})

test("setActiveKey: an interrupted write does not touch the old marker — the active profile is not lost", (t) => {
  const marker = join(tempDir(t), "profile.json")
  P.setActiveKey(marker, "x")
  mkdirSync(`${marker}.tmp`) // the temp file's path is occupied — the write must fail
  assert.throws(() => P.setActiveKey(marker, "y"))
  assert.equal(P.readActiveKey(marker, { x: {}, y: {} }), "x")
})
