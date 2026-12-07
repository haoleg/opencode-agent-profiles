// profiles.mjs — profile format and logic without UI and without OpenCode: parsing/validation of profiles.json,
// operations on the editor's draft, fields and options of the "Agent" screen, and the plugin data directory.
// Used by index.ts, tui.tsx/editor.tsx and node:test.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const KEY_RE = /^[a-z0-9][a-z0-9-]*$/
export const DEFAULT_AGENT_ORDER = ["plan", "build", "general", "explore"]
// Control characters (C0, DEL, C1) in a profile name would be interpreted by the terminal: the name goes to the screen, the palette,
// the toasts and the chat markers. From the file and from the input field they are stripped here, at the boundary; what editor.tsx renders is cleaned with the same regex.
export const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g

const nonEmpty = (v) => (typeof v === "string" && v.trim() ? v : undefined)
const withoutControl = (v) => (typeof v === "string" ? v.replace(CONTROL, "") : v)
// Assigning "__proto__" via []= would replace the prototype instead of the property — the profile would disappear silently.
const isUnsafeKey = (key) => key === "__proto__"

/** Parse the text of profiles.json. Broken entries are skipped and land in warnings; does not throw. */
export function parseProfiles(text) {
  const profiles = {}
  const warnings = []
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { profiles, warnings: [`profiles.json is not JSON: ${error.message}`] }
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { profiles, warnings: ['profiles.json: expected an object like { "<profile key>": { name, agents } }'] }
  }
  for (const [key, value] of Object.entries(raw)) {
    if (isUnsafeKey(key)) { warnings.push(`profile "${key}" skipped: invalid key`); continue }
    // A key with control characters would reach the terminal without a filter (indicator, toasts): the profile is skipped,
    // and the warning shows the key cleaned. CONTROL.test is not used: a regex with the g flag has lastIndex — the result would depend
    // on what was checked before.
    const shownKey = key.replace(CONTROL, "")
    if (shownKey !== key) { warnings.push(`profile "${shownKey}" skipped: invalid key (control characters)`); continue }
    const name = nonEmpty(withoutControl(value?.name))
    if (!name) { warnings.push(`profile "${key}": name is required`); continue }
    if (!value.agents || typeof value.agents !== "object") { warnings.push(`profile "${key}": agents is required`); continue }
    const agents = {}
    for (const [agent, row] of Object.entries(value.agents)) {
      if (isUnsafeKey(agent)) { warnings.push(`${key}.${agent}: invalid agent name — skipped`); continue }
      // A name with control characters would reach the terminal (agent list, delete modal) as an invisible string; in the warning
      // it is cleaned. replace, not CONTROL.test: a regex with the g flag has lastIndex — the result would depend on the previous check.
      const shown = agent.replace(CONTROL, "")
      if (shown !== agent) { warnings.push(`${key}.${shown}: invalid agent name (control characters) — skipped`); continue }
      const model = nonEmpty(row?.model)
      if (!model?.includes("/")) { warnings.push(`${key}.${agent}: model must look like "provider/model"`); continue }
      const variant = nonEmpty(row.variant)
      // A broken escalation does not drop the profile, but it is not left unnoticed.
      const escalate = Array.isArray(row.escalate) ? row.escalate.filter((v) => typeof v === "string" && v) : []
      if (row.escalate != null && !Array.isArray(row.escalate)) warnings.push(`${key}.${agent}: escalate must be an array — escalation disabled`)
      else if (escalate.length !== (row.escalate?.length ?? 0)) warnings.push(`${key}.${agent}: escalate contains non-strings — they are skipped`)
      agents[agent] = { model, ...(variant ? { variant } : {}), ...(escalate.length ? { escalate } : {}) }
    }
    profiles[key] = { name, agents }
  }
  return { profiles, warnings }
}

export function serializeProfiles(profiles) {
  return JSON.stringify(profiles, null, 2) + "\n"
}

/** Chain of reasoning levels: [base, ...escalation]; level N → chain[N]. */
export function chainOf(row) {
  return [row.variant ?? "", ...(row.escalate ?? [])]
}

export function splitRef(ref) {
  const i = ref.indexOf("/") // the FIRST slash: modelID may contain "/"
  return i <= 0 ? ["", ""] : [ref.slice(0, i), ref.slice(i + 1)]
}

/** "default" and a missing variant are the same thing. */
const sameVariant = (a, b) => (a && a !== "default" ? a : undefined) === (b && b !== "default" ? b : undefined)

/** Whether a session's (or a turn's) model reference is exactly the profile row's model.
 *  `ref` is a ModelRef as OpenCode reports it ({ providerID, id, variant? }); `row` is a profiles.json row. */
export function sameModel(ref, row) {
  return (
    !!ref &&
    ref.providerID === splitRef(row.model)[0] &&
    ref.id === splitRef(row.model)[1] &&
    sameVariant(ref.variant, row.variant)
  )
}

/** Whether a session's model is what a client passes when the user chose nothing: no model at all, or exactly the
 *  catalog default — a variant on the session means the user picked the reasoning level. `catalogDefault` is the
 *  default as the server reports it; when it is not known, only an absent model counts. */
export function isDefaultChoice(model, catalogDefault) {
  if (!model) return true
  return (
    !!catalogDefault &&
    model.providerID === catalogDefault.providerID &&
    model.id === catalogDefault.id &&
    sameVariant(model.variant, catalogDefault.variant)
  )
}

// ---- catalog: as it comes from model.list → [{ providerID, id, name, enabled, variants }] ----
const enabled = (catalog) => catalog.filter((m) => m.enabled !== false)
export function providersOf(catalog) { // in catalog order
  return [...new Set(enabled(catalog).map((m) => m.providerID))]
}
export function modelsOf(catalog, providerID) {
  return enabled(catalog).filter((m) => m.providerID === providerID)
}
export function modelByRef(catalog, ref) {
  const [providerID, id] = splitRef(ref)
  return catalog.find((m) => m.providerID === providerID && m.id === id)
}
export function variantsOf(catalog, ref) {
  return Object.values(modelByRef(catalog, ref)?.variants ?? {}).map((v) => (typeof v === "string" ? v : v?.id)).filter(Boolean)
}
/** Short model name for lists: name from the catalog, otherwise the id without the path. */
export function shortName(catalog, ref) {
  return modelByRef(catalog, ref)?.name ?? splitRef(ref)[1].split("/").pop()
}
/** Escalation levels: only above the base and in catalog order (escalation goes up). */
export function levelsAbove(catalog, ref, base) {
  const all = variantsOf(catalog, ref)
  return all.slice(base ? all.indexOf(base) + 1 : 0)
}

// ---- what to show in lists ----
/** Profile row in the list: number of agents and unique models ("${n} agents · model-large + model-small"). */
export function profileSummary(profile) {
  const ids = [...new Set(Object.values(profile.agents).map((r) => splitRef(r.model)[1].split("/").pop()))]
  return `${Object.keys(profile.agents).length} agents · ${ids.join(" + ")}`
}
/** Agent row: short model name + variant + escalation steps ("Model Large#low → high → max"). */
export function describe(row, catalog) {
  if (!row.model) return "— no model selected"
  const head = `${shortName(catalog, row.model)}${row.variant ? "#" + row.variant : ""}`
  return row.escalate?.length ? `${head} → ${row.escalate.join(" → ")}` : head
}
/** Fields of the "Agent" screen: [{ id, label, value }] in screen order. */
export function agentFields(row, catalog) {
  const hasVariants = variantsOf(catalog, row.model).length > 0
  return [
    { id: "provider", label: "Provider", value: row.model ? splitRef(row.model)[0] : "—" },
    { id: "model", label: "Model", value: row.model ? `${shortName(catalog, row.model)}  (${splitRef(row.model)[1]})` : "—" },
    { id: "reasoning", label: "Reasoning", value: row.model ? (hasVariants ? row.variant || "default" : "—") : "—" },
    { id: "escalation", label: "Escalation", value: row.model && hasVariants ? chainOf(row).map((v) => v || "default").join(" → ") : "—" },
  ]
}
/** Options for a field, for the right panel of the "Agent" screen.
 *  One option: { text, value, committed? }; escalation: the first row is { base: true, text }, then { text, value } with [x]/[ ].
 *  Empty array — no options. */
export function fieldOptions(fieldId, row, catalog) {
  const prov = splitRef(row.model)[0]
  if (fieldId === "provider") {
    const ps = providersOf(catalog)
    return ps.map((p) => ({ text: p, value: p, committed: Math.max(0, ps.indexOf(prov)) === ps.indexOf(p) }))
  }
  if (fieldId === "model") {
    const ms = modelsOf(catalog, prov)
    return ms.map((m, i) => ({ text: `${m.name}  (${m.id})`, value: `${m.providerID}/${m.id}`, committed: Math.max(0, ms.findIndex((x) => `${x.providerID}/${x.id}` === row.model)) === i }))
  }
  if (fieldId === "reasoning") return ["default", ...variantsOf(catalog, row.model)].map((v, i) => ({ text: v, value: i === 0 ? "" : v, committed: (row.variant ? variantsOf(catalog, row.model).indexOf(row.variant) + 1 : 0) === i }))
  const vs = levelsAbove(catalog, row.model, row.variant)
  return [{ base: true, text: row.variant || "default" }, ...vs.map((v) => ({ text: `${row.escalate?.includes(v) ? "[x]" : "[ ]"} ${v}`, value: v }))]
}

// ---- editor draft: { key, name, isNew, agents: { [agent]: { model, variant, escalate } } } ----
const rank = (agent) => { const i = DEFAULT_AGENT_ORDER.indexOf(agent); return i === -1 ? 99 : i }
export function sortedAgents(agents) { // built-in agents in their order, the rest alphabetically
  return Object.keys(agents).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
}
const rowOf = (r) => ({ model: r.model, variant: r.variant ?? "", escalate: [...(r.escalate ?? [])] })

export function draftFromProfile(key, profile) {
  return {
    key, name: profile.name, isNew: false,
    agents: Object.fromEntries(Object.entries(profile.agents).map(([a, r]) => [a, rowOf(r)])),
  }
}
/** New profile: agents are copied from profiles[sourceKey], if it exists. */
export function draftNew(sourceKey, profiles) {
  const base = sourceKey && Object.hasOwn(profiles, sourceKey) ? profiles[sourceKey] : undefined
  return base
    ? { ...draftFromProfile("", base), name: "New profile", isNew: true }
    : { key: "", name: "New profile", isNew: true, agents: {} }
}
const withRow = (draft, agent, patch) => ({ ...draft, agents: { ...draft.agents, [agent]: { ...draft.agents[agent], ...patch } } })

export function setProvider(draft, agent, providerID, catalog) {
  if (splitRef(draft.agents[agent].model)[0] === providerID) return draft // same provider — nothing is reset
  const first = modelsOf(catalog, providerID)[0]
  return withRow(draft, agent, { model: first ? `${providerID}/${first.id}` : "", variant: "", escalate: [] })
}
export function setModel(draft, agent, ref, catalog) {
  const variants = variantsOf(catalog, ref)
  const row = draft.agents[agent]
  const variant = variants.includes(row.variant) ? row.variant : ""
  return withRow(draft, agent, { model: ref, variant, escalate: row.escalate.filter((v) => variants.includes(v) && v !== variant) })
}
/** variant = "" means default; levels below the new base are removed from the escalation. */
export function setBaseVariant(draft, agent, variant, catalog) {
  const row = draft.agents[agent]
  const above = levelsAbove(catalog, row.model, variant)
  return withRow(draft, agent, { variant, escalate: row.escalate.filter((v) => above.includes(v)) })
}
/** Set/unset an escalation level; the level order is the variant order in the catalog. */
export function toggleEscalation(draft, agent, variant, catalog) {
  const row = draft.agents[agent]
  const next = row.escalate.includes(variant) ? row.escalate.filter((v) => v !== variant) : [...row.escalate, variant]
  const order = variantsOf(catalog, row.model)
  return withRow(draft, agent, { escalate: next.filter((v) => v !== row.variant).sort((a, b) => order.indexOf(a) - order.indexOf(b)) })
}
export function toggleAgent(draft, agent) { // includes the agent in the profile or removes it from it
  if (isUnsafeKey(agent)) return draft // the agent name came from outside — do not let the prototype be replaced
  const agents = { ...draft.agents }
  if (Object.hasOwn(agents, agent)) delete agents[agent]
  else agents[agent] = { model: "", variant: "", escalate: [] }
  return { ...draft, agents }
}

/** Draft errors; empty = can be saved. Variants are checked only for models from the catalog. */
export function validateDraft(draft, catalog, existingKeys) {
  const errors = []
  if (draft.isNew && !KEY_RE.test(draft.key)) errors.push("Key: letters, digits and hyphens, starting with a letter or digit")
  if (draft.isNew && existingKeys.includes(draft.key)) errors.push(`Key "${draft.key}" is already taken`)
  if (!withoutControl(draft.name).trim()) errors.push("Name cannot be empty") // as in toProfile: a name made only of control characters counts as empty
  for (const [agent, row] of Object.entries(draft.agents)) {
    if (!row.model) { errors.push(`${agent}: choose a model`); continue }
    const variants = variantsOf(catalog, row.model)
    if (variants.length === 0) continue // the model is not in the catalog or has no variants — do not block
    if (row.variant && !variants.includes(row.variant)) errors.push(`${agent}: variant ${row.variant} does not exist for ${shortName(catalog, row.model)}`)
    for (const v of row.escalate) if (!variants.includes(v)) errors.push(`${agent}: level ${v} does not exist for ${shortName(catalog, row.model)}`)
  }
  return errors
}
export function toProfile(draft) {
  const agents = {}
  for (const agent of sortedAgents(draft.agents)) {
    const { model, variant, escalate } = draft.agents[agent]
    agents[agent] = { model, ...(variant ? { variant } : {}), ...(escalate.length ? { escalate } : {}) }
  }
  return { name: withoutControl(draft.name).trim(), agents }
}

// ---- fs (synchronous, atomic write) ----
/** `text` — the original content of the file: the editor passes it to saveProfiles as a freshness check. */
export function loadProfiles(file) {
  try {
    const text = readFileSync(file, "utf8")
    return { ...parseProfiles(text), text }
  } catch (error) {
    // A fresh install has no profiles.json yet — that is the empty state, not a failure; other errors stay warnings.
    if (error.code === "ENOENT") return { profiles: {}, warnings: [], text: "" }
    return { profiles: {}, warnings: [`profiles.json could not be read: ${error.message}`], text: "" }
  }
}
/** Atomic write. With `expected` (the text the editor read before the edit) a file that was
 *  changed externally in the meantime — a second window, a manual edit — gives an error instead of losing someone else's changes. */
export function saveProfiles(file, profiles, expected) {
  if (expected !== undefined) {
    const current = existsSync(file) ? readFileSync(file, "utf8") : ""
    if (current !== expected) throw new Error("profiles.json was changed externally since the editor opened — reload and redo the edit")
  }
  writeFileSync(`${file}.tmp`, serializeProfiles(profiles))
  renameSync(`${file}.tmp`, file) // the server never sees a half-written file
}
export function readActiveKey(marker, profiles) {
  try {
    const key = JSON.parse(readFileSync(marker, "utf8")).profile
    return typeof key === "string" && Object.hasOwn(profiles, key) ? key : null // hasOwn: "__proto__" from the marker does not pass through the prototype chain
  } catch {
    return null // no file or broken JSON — "no profile selected", not an error
  }
}
/** The marker is written atomically: an unwritten file must not look like "no profile selected". */
export function setActiveKey(marker, key) {
  if (key) {
    writeFileSync(`${marker}.tmp`, JSON.stringify({ profile: key }))
    renameSync(`${marker}.tmp`, marker)
  } else rmSync(marker, { force: true })
}

/** OpenCode global config root — the directory opencode.json lives in. */
export function configDir(env = process.env) {
  // shortcut: OPENCODE_CONFIG_DIR is not honored, add it once a user sets it
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
}
/** Plugin data directory: profiles.json and the active-profile marker, kept outside the package. */
export const dataDir = (env = process.env) => join(configDir(env), "agent-profiles")
/** Creates the data directory; idempotent, both plugin parts call it before watching. */
export function ensureDataDir(dir) {
  mkdirSync(dir, { recursive: true })
}
