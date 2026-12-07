// The contract of the OpenCode V2.4.1 event shapes. If it breaks after an OpenCode update, the execute.after event has changed; see the [HOOK] asserts in test/integration/live.sh
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as C from "../src/contracts.ts"

// A real execute.after event of a failed command (exit 3), OpenCode v2.4.1: the command text and the output are replaced with "<cut>".
const fixture = JSON.parse(readFileSync(new URL("./fixtures/execute-after.json", import.meta.url), "utf8"))
const withExit = (exitCode) => ({
  ...fixture,
  result: { ...fixture.result, output: { ...fixture.result.output, exitCode } },
})

// parseShellAfter

test("parseShellAfter: fixture exit 3 → { tool: shell, sessionID, failed: true }", () => {
  assert.deepEqual(C.parseShellAfter(fixture), { tool: "shell", sessionID: fixture.sessionID, failed: true })
})

test("parseShellAfter: a zero exit code → failed: false", () => {
  assert.deepEqual(C.parseShellAfter(withExit(0)), { tool: "shell", sessionID: fixture.sessionID, failed: false })
})

test("parseShellAfter: an event of another tool → null", () => {
  assert.equal(C.parseShellAfter({ ...fixture, tool: "read" }), null)
})

test("parseShellAfter: an event without a sessionID → null", () => {
  const { sessionID: _sessionID, ...withoutID } = fixture
  assert.equal(C.parseShellAfter(withoutID), null)
  assert.equal(C.parseShellAfter({ ...fixture, sessionID: "" }), null)
})

test("parseShellAfter: status error → failed: true even without an exit code", () => {
  const errored = { tool: "shell", sessionID: fixture.sessionID, status: "error", error: { message: "boom" } }
  assert.deepEqual(C.parseShellAfter(errored), { tool: "shell", sessionID: fixture.sessionID, failed: true })
})

test("parseShellAfter: not execute.after or an unknown status → null", () => {
  assert.equal(C.parseShellAfter(null), null)
  assert.equal(C.parseShellAfter({ tool: "shell", status: "running", sessionID: fixture.sessionID }), null)
})

// parseServerEvent

test("parseServerEvent: { type, sessionID } for every subscription type", () => {
  for (const type of C.SERVER_EVENT_TYPES) {
    assert.deepEqual(C.parseServerEvent({ type, data: { sessionID: "ses_1", error: {} } }), { type, sessionID: "ses_1" })
  }
})

test("parseServerEvent: a foreign type or no data.sessionID → null", () => {
  assert.equal(C.parseServerEvent({ type: "server.connected", data: {} }), null)
  assert.equal(C.parseServerEvent({ type: "session.idle", data: { sessionID: "ses_1" } }), null)
  assert.equal(C.parseServerEvent({ type: "session.deleted", data: { info: { id: "ses_1" } } }), null)
  assert.equal(C.parseServerEvent({ type: "session.deleted" }), null)
})

// isModelResolveEvent

test("isModelResolveEvent: takes the same object; an unknown kind or a broken model → false", () => {
  const event = { sessionID: "ses_1", agent: "build", kind: "primary", model: { providerID: "p", id: "m", variant: "low" } }
  assert.equal(C.isModelResolveEvent(event), true)
  assert.equal(C.isModelResolveEvent({ ...event, kind: "summary" }), false)
  assert.equal(C.isModelResolveEvent({ ...event, model: { providerID: "p" } }), false)
  assert.equal(C.isModelResolveEvent({ ...event, agent: undefined }), true)
})

// isPromptEvent

test("isPromptEvent: a prompt admission event — the sessionID is enough, the draft fields are not checked", () => {
  // the shape of a real event (OpenCode v2.4.5): only the sessionID is read by the plugin
  const event = { sessionID: "ses_1", messageID: "msg_1", prompt: { text: "hi", files: [] }, delivery: "steer" }
  assert.equal(C.isPromptEvent(event), true)
  assert.equal(C.isPromptEvent({ sessionID: "ses_1" }), true)
})

test("isPromptEvent: no sessionID, an empty one or not an object → false", () => {
  assert.equal(C.isPromptEvent({ prompt: { text: "hi" }, delivery: "steer" }), false)
  assert.equal(C.isPromptEvent({ sessionID: "" }), false)
  assert.equal(C.isPromptEvent("ses_1"), false)
  assert.equal(C.isPromptEvent(null), false)
})

// toModelRef

test("toModelRef: the model itself, its { data } envelope, and with a variant", () => {
  const info = { providerID: "p", id: "m", name: "M" }
  assert.deepEqual(C.toModelRef(info), { providerID: "p", id: "m" })
  assert.deepEqual(C.toModelRef({ location: { directory: "/project" }, data: info }), { providerID: "p", id: "m" })
  assert.deepEqual(C.toModelRef({ ...info, variant: "high" }), { providerID: "p", id: "m", variant: "high" })
})

test("toModelRef: no default (null), not an object, or without the ids → null", () => {
  assert.equal(C.toModelRef(null), null)
  assert.equal(C.toModelRef("p/m"), null)
  assert.equal(C.toModelRef({ providerID: "p" }), null)
  assert.equal(C.toModelRef({ data: null }), null)
})

// errorMessage

test("errorMessage: an Error, an object with a message, the rest", () => {
  assert.equal(C.errorMessage(new Error("boom")), "boom")
  assert.equal(C.errorMessage({ message: "nope" }), "nope")
  assert.equal(C.errorMessage("text"), "text")
  assert.equal(C.errorMessage(42), "42")
})
