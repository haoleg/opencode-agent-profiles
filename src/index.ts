// agent-profiles — per-agent model profiles + reasoning escalation within the same model (OpenCode V2).
//
// The profiles live in profiles.json in the plugin data directory (see dataDir in profiles.mjs): it is written by the editor (tui.tsx/editor.tsx) or by hand.
// A profile is applied to the agents by a transform; switching goes through the /profile-* commands
// or the profile.json marker file. Without an active profile the plugin is passive.
// The TUI creates top-level sessions with the catalog default as an explicit model (a new chat), which
// overrides the agent registry: the prompt admission hook switches such a session to the profile's row
// (switchModel), and the catalog default follows the default agent's profile row, so the TUI footer shows
// the profile's model for new chats. A model the user chose explicitly is left alone: the choice wins.
// Escalation is a per-session state; the experimental.model.resolve hook changes only the variant.
// An explicit model change by the user (Cmd+P, /models) resets the profile — any model, the profile's own included.
// Agents defined by files (the global agents/ and agent/ directories, see AGENT_DIRS) are created by opencode.config.agent — later
// than the profile transform, and it only complements the file's fields. So such an agent is created here, with the profile's model.
// Agents that are neither in the registry nor in a file (project .opencode/agents, JSON) are created by opencode.config.agent without
// a model: their profile's model within the same provider is applied by the experimental.model.resolve hook (the unseen set).
// Log contract (checked by test/integration/live.sh):
//   "Escalation <agent> to level <N>: → <model>#<variant>"
//   "<agent>: <reason> — back to the base model"
//   "Profile "<name>" is active" | "agent-profiles plugin disabled" | "No profile selected" | "Profile "<key>" applied"
//   "Profile disabled: <reason>"

import { existsSync, watch } from "node:fs"
import { dirname, join } from "node:path"
import {
  SERVER_EVENT_TYPES,
  errorMessage,
  isModelResolveEvent,
  isPromptEvent,
  parseServerEvent,
  parseShellAfter,
  toModelRef,
  type PluginContext,
} from "./contracts.ts"
import {
  chainOf,
  configDir,
  dataDir,
  ensureDataDir,
  isDefaultChoice,
  loadProfiles,
  readActiveKey,
  sameModel,
  setActiveKey,
  splitRef,
} from "./profiles.mjs"

// Plugin data lives outside the package: <config>/opencode/agent-profiles (see dataDir in profiles.mjs).
const DATA_DIR = dataDir()
const MARKER = join(DATA_DIR, "profile.json")
const PROFILES_FILE = join(DATA_DIR, "profiles.json")
// OpenCode global agent definitions: <config>/opencode/{agents,agent}
const AGENT_DIRS = ["agents", "agent"].map((dir) => join(configDir(), dir))
const definedInFile = (name: string) => AGENT_DIRS.some((dir) => existsSync(join(dir, `${name}.md`)))
const PREFIX = "[agent-profiles]"

// Both levels go to stderr: the server's stdout is not available to the plugin — in standalone mode it is occupied by the transport
// (console.log is lost), in the background service it is /dev/null; stderr is what the CLI shows with --print-logs.
const log = (level: "info" | "warn", message: string) =>
  console[level === "warn" ? "warn" : "error"](`${PREFIX} ${message}`)

type Row = { model: string; variant?: string; escalate?: string[] } // a profiles.json row after parseProfiles
type Profile = { name: string; agents: Record<string, Row> }
const profiles = (): Record<string, Profile> =>
  loadProfiles(PROFILES_FILE).profiles // the file is small — it is re-read on every action

// The catalog default model follows the default agent's profile row: the TUI creates top-level sessions
// with the catalog default when the config sets no `model`, so new chats start on the profile's model.
const DEFAULT_AGENT = "build"

// The plugin's own switchModel publishes the same session.model.selected as a manual change; the event is
// consumed within this window after the switch, later it can only be the user's.
const OWN_SWITCH_WINDOW_MS = 5000

type Escalation = {
  agent: string
  profileKey: string
  level: number // >0; the record exists only during an active escalation
  turnError: boolean // the turn failed since the end of the last turn
  turnEscalated: boolean // a new escalation in the current turn
  successStreak: number // successful shell calls in a row since the last escalation
}

export default {
  id: "agent-profiles",
  async setup(ctx: PluginContext) {
    ensureDataDir(DATA_DIR) // fs.watch throws ENOENT on a fresh install
    const started = loadProfiles(PROFILES_FILE)
    if (!existsSync(PROFILES_FILE))
      log("info", `No profiles yet — create ${PROFILES_FILE} or use the editor (Profiles: editor…)`)
    for (const warning of started.warnings) log("warn", warning)
    const candidate = process.env.AGENT_PROFILES_ACTIVE ?? readActiveKey(MARKER, started.profiles)
    let activeKey: string | null =
      candidate && Object.hasOwn(started.profiles, candidate) ? candidate : null // null = the plugin is passive
    const escalated = new Map<string, Escalation>() // sessionID -> state
    const failStreak = new Map<string, number>() // sessionID -> shell calls failed in a row
    const agentOf = new Map<string, string>() // sessionID -> agent
    const busy = new Set<string>() // sessionID -> a turn is running: a primary model resolve has happened and the terminal event has not come yet
    const unseen = new Set<string>() // profile agents that were not in the registry at the transform — the model.resolve hook applies their model
    const ownSwitch = new Map<string, number>() // sessionID → when the plugin itself switched the model (the alignment), to tell it from a manual change

    const marker = (text: string) => `${PREFIX} ${text}`
    // A marker in the chat — best effort: its failure must not interfere with the escalation and the profile switching.
    const bestEffort = <T>(work: Promise<T>): Promise<T | undefined> => work.catch(() => undefined)
    // A log line + a marker in the chat of a busy session and its busy parent, without starting a model turn.
    // We do not write a marker into an idle session: with resume:false it stays in the inbox until the next turn, and `opencode run` waits
    // for an empty inbox after a turn — it would hang forever (found in a spike: de-escalation at the end of a turn).
    const notify = async (sessionID: string, text: string) => {
      log("info", `Session ${sessionID}: ${text}`)
      if (!busy.has(sessionID)) return
      await bestEffort(ctx.session.synthetic({ sessionID, text: marker(text), resume: false }))
      const parentID = (await bestEffort(ctx.session.get({ sessionID })))?.parentID
      if (parentID && busy.has(parentID))
        await bestEffort(ctx.session.synthetic({ sessionID: parentID, text: marker(text), resume: false }))
    }

    const applyKey = async (key: string | null) => {
      if (key === activeKey) return
      activeKey = key
      escalated.clear()
      await ctx.agent.reload()
      await ctx.model.reload()
      log(
        "info",
        key ? `Profile "${profiles()[key]?.name ?? key}" is active` : "agent-profiles plugin disabled (opencode defaults)",
      )
    }

    // Profile switching: the commands, the editor (via the marker), the reset on a manual model change.
    const setProfile = async (sessionID: string, key: string | null, reason?: string) => {
      setActiveKey(MARKER, key) // first the marker, then the application: the watcher then already sees the new file
      await applyKey(key)
      const text = key
        ? `✅ Profile "${profiles()[key]?.name ?? key}" is active`
        : reason
          ? `⏹ Profile disabled: ${reason} — opencode runs without a profile`
          : "⏹ agent-profiles plugin disabled (opencode defaults)"
      log("info", `Session ${sessionID}: ${text}`)
      await bestEffort(ctx.session.synthetic({ sessionID, text: marker(text), resume: false }))
    }

    const escalate = async (sessionID: string, reason: string, turnFailed: boolean) => {
      // after an escalation the session's current agent may drift — the agent is taken from the escalation state
      const agent = escalated.get(sessionID)?.agent ?? agentOf.get(sessionID)
      const key = activeKey
      if (!agent || !key) return
      const row = profiles()[key]?.agents[agent]
      const chain = row ? chainOf(row) : []
      if (!row || chain.length < 2) return
      const prev = escalated.get(sessionID)?.level ?? 0
      const level = Math.min(prev + 1, chain.length - 1)
      if (level === prev) return
      escalated.set(sessionID, {
        agent,
        profileKey: key,
        level,
        turnError: (escalated.get(sessionID)?.turnError ?? false) || turnFailed,
        turnEscalated: true,
        successStreak: 0,
      })
      await notify(sessionID, `⚠ Escalation ${agent} to level ${level}: → ${row.model}#${chain[level]} [${reason}]`)
    }

    const deescalate = async (sessionID: string, state: Escalation, reason: string) => {
      escalated.delete(sessionID)
      const row = profiles()[state.profileKey]?.agents[state.agent]
      const target = row ? ` (${row.model}#${row.variant ?? "default"})` : ""
      await notify(sessionID, `✅ ${state.agent}: ${reason} — back to the base model${target}`)
    }

    // End of turn: a clean turn, or shell calls that succeeded after the escalation — back to the base; otherwise only the turn's flags are reset.
    const settle = async (sessionID: string) => {
      const state = escalated.get(sessionID)
      if (!state) return
      const solved = state.successStreak >= 2
      if (!state.turnError && !state.turnEscalated) await deescalate(sessionID, state, "clean turn")
      else if (solved) await deescalate(sessionID, state, "consecutive successful shell calls")
      else Object.assign(state, { turnError: false, turnEscalated: false, successStreak: 0 })
    }

    // Profile → the agents' models. The callback re-reads the file on every reload().
    await ctx.agent.transform((editor) => {
      const key = activeKey
      const profile = key ? profiles()[key] : undefined
      unseen.clear()
      if (!profile) return
      for (const [name, row] of Object.entries(profile.agents)) {
        // The agent is not in the registry. If a file defines it, we create it here with the profile's model: opencode.config.agent
        // creates such agents later than us and only complements the file's fields. Otherwise (project .opencode/agents, JSON)
        // creating it would give a dummy — we only remember it: the model.resolve hook applies the model.
        if (!editor.get(name) && !definedInFile(name)) {
          unseen.add(name)
          continue
        }
        editor.update(name, (agent) => {
          const { 0: providerID, 1: id } = splitRef(row.model)
          agent.model = { providerID, id, ...(row.variant ? { variant: row.variant } : {}) }
        })
      }
    })

    // The catalog default is what a client without an explicit model picks (the TUI, for new sessions, when the
    // config sets no `model`): the profile's model of the default agent, so the TUI footer matches the profile
    // before the first prompt. Not available in this location — OpenCode's default stays.
    await ctx.model.transform((editor) => {
      const key = activeKey
      const row = key ? profiles()[key]?.agents[DEFAULT_AGENT] : undefined
      if (!row) return
      const { 0: providerID, 1: id } = splitRef(row.model)
      if (!editor.get(providerID, id)) return
      editor.default.set(providerID, id)
    })

    // Commands /profile-<key> and /profile-off.
    await ctx.command.transform((editor) => {
      for (const [key, profile] of Object.entries(profiles())) {
        editor.add({
          name: `profile-${key}`,
          description: `Profile: ${profile.name}`,
          execute: async (input) => setProfile(input.sessionID, key),
        })
      }
      editor.add({
        name: "profile-off",
        description: "Disable agent-profiles (opencode defaults)",
        execute: async (input) => setProfile(input.sessionID, null),
      })
    })

    // The marker and profiles.json are written by the TUI plugin (or by hand) — we watch the directory.
    const reloadProfiles = async () => {
      const loaded = loadProfiles(PROFILES_FILE)
      for (const warning of loaded.warnings) log("warn", warning)
      // The key is taken from the marker, not from activeKey: after the file is fixed the profile must be applied again,
      // and after the profile is deleted from the file — removed, although the marker itself did not change.
      const key = readActiveKey(MARKER, loaded.profiles)
      if (key !== activeKey) await applyKey(key)
      else {
        await ctx.agent.reload() // the same key: applyKey would have returned early, and the profile's content may have been edited
        await ctx.model.reload()
      }
      await ctx.command.reload()
    }
    // Background execution: an uncaught error would become an unhandledRejection of the server — we log it.
    const background = (work: Promise<unknown>, what: string) =>
      work.catch((error: unknown) => log("warn", `${what}: ${errorMessage(error)}`))
    const dirWatcher = watch(dirname(MARKER), (_event, filename) => {
      if (filename === "profile.json")
        background(applyKey(readActiveKey(MARKER, profiles())), "applying the profile marker")
      if (filename === "profiles.json") background(reloadProfiles(), "re-reading profiles.json")
    })

    // A client that creates a session without a chosen model (the TUI passes the catalog default for a new
    // chat) would run it on that model, not on the agent's profile row. Align such a session at prompt
    // admission, before the turn's model resolves: switchModel also updates the record the TUI footer
    // displays, and can change the provider. A model the user chose explicitly is not the catalog default —
    // it is left alone: the choice wins over the profile.
    const alignSession = async (sessionID: string): Promise<void> => {
      const key = activeKey
      if (!key) return
      const session = await ctx.session.get({ sessionID }).catch((error: unknown) => {
        log("warn", `Could not read session ${sessionID}: ${errorMessage(error)}`)
        return undefined
      })
      // sub-agent sessions and sessions without a model take the registry models
      if (!session || session.parentID || !session.agent || !session.model) return
      const row = profiles()[key]?.agents[session.agent]
      if (!row || sameModel(session.model, row)) return
      const catalogDefault = await ctx.model
        .default()
        .then(toModelRef)
        .catch((error: unknown) => {
          log("warn", `Could not read the catalog default model: ${errorMessage(error)}`)
          return null
        })
      if (!isDefaultChoice(session.model, catalogDefault)) return
      const { 0: providerID, 1: id } = splitRef(row.model)
      ownSwitch.set(sessionID, Date.now())
      await ctx.session
        .switchModel({ sessionID, model: { providerID, id, ...(row.variant ? { variant: row.variant } : {}) } })
        .catch((error: unknown) => {
          ownSwitch.delete(sessionID) // no switch — the next session.model.selected of this session is the user's
          log("warn", `Could not align session ${sessionID} to ${providerID}/${id}: ${errorMessage(error)}`)
        })
    }

    await ctx.session.hook("prompt", (raw: unknown) => {
      if (!isPromptEvent(raw)) return
      return alignSession(raw.sessionID)
    })

    // Escalation: only the variant of the same model. shortcut: an experimental hook, on an API change — fallback to
    // ctx.session.hook("context", e => { e.options.reasoningEffort = ... }, { providerID }).
    await ctx.session.hook("experimental.model.resolve", (raw: unknown) => {
      if (!isModelResolveEvent(raw)) return
      const event = raw
      if (event.kind !== "primary") return
      busy.add(event.sessionID)
      if (event.agent) agentOf.set(event.sessionID, event.agent)
      const state = escalated.get(event.sessionID)
      const key = activeKey
      if (!key) return
      // A profile's agent that is neither in the registry nor in a file (project .opencode/agents, JSON): in the registry it is
      // without a model, so the profile's model is applied here, when the turn's model is chosen. The built-in agents and the agents
      // from files already get their model from the transform.
      if (!state && event.agent && unseen.has(event.agent)) {
        const row = profiles()[key]?.agents[event.agent]
        if (row) {
          const { 0: providerID, 1: id } = splitRef(row.model)
          // The hook cannot change the provider: opencode aborts the turn with "Model unavailable", so the model
          // is applied only within the provider of the turn's model.
          if (event.model.providerID === providerID) {
            event.model = { providerID, id, ...(row.variant ? { variant: row.variant } : {}) }
          }
        }
      }
      if (!state) return
      const row = profiles()[key]?.agents[state.agent]
      if (!row) return
      const { 0: providerID, 1: id } = splitRef(row.model)
      // the session no longer uses the profile's model (the user changed it) — the escalation no longer applies
      if (event.model.providerID !== providerID || event.model.id !== id) {
        escalated.delete(event.sessionID)
        return
      }
      const variant = chainOf(row)[state.level]
      if (variant) event.model = { providerID, id, variant }
    })

    // The debug line (do not delete): the tests rely on it — it is how the event's shape is checked after OpenCode updates.
    let debugLeft = 5
    const debugTool = (event: unknown) => {
      if (process.env.AGENT_PROFILES_DEBUG !== "1" || debugLeft <= 0) return
      debugLeft--
      // info is the tool's registration (schemas, functions), not the event's data: it would eat the size limit or fail to serialize
      let json: string
      try {
        json = JSON.stringify(event, (key, value: unknown) => (key === "info" ? "<tool info>" : value))
      } catch (error) {
        json = `<not serializable: ${errorMessage(error)}>`
      }
      log("info", `debug: tool ${json.slice(0, 1500)}`)
    }

    // Two failed shell calls in a row — escalation; a successful one resets the failure streak and adds to successStreak.
    await ctx.tool.hook("execute.after", (raw: unknown) => {
      debugTool(raw)
      const after = parseShellAfter(raw)
      if (!after) return
      const { sessionID, failed } = after
      const state = escalated.get(sessionID)
      if (!failed) {
        failStreak.delete(sessionID)
        if (state) state.successStreak++
        return
      }
      const streak = (failStreak.get(sessionID) ?? 0) + 1
      failStreak.set(sessionID, streak)
      if (state) state.successStreak = 0
      if (streak >= 2)
        background(escalate(sessionID, `shell: ${streak} consecutive non-zero exits`, false), "escalation")
    })

    // The user explicitly changed the model (Cmd+P, /models): the profile no longer applies — any model,
    // the profile's own one included: the choice is the user's. The alignment of the prompt hook publishes
    // the same event; it is told by the mark it leaves and does not disable the profile.
    // The event is published only by Session.switchModel (API, TUI, CLI --model); creating a session and agent.reload() do not publish it.
    const onModelSelected = async (sessionID: string) => {
      if (!activeKey) return
      // If the parent cannot be looked up, the profile is reset as for a user session — the safe side.
      const session = await ctx.session.get({ sessionID }).catch((error: unknown) => {
        log("warn", `Could not read session ${sessionID}: ${errorMessage(error)}`)
        return undefined
      })
      if (session?.parentID) return // a sub-agent's child session: the model was assigned to it by the plugin, not by the user
      const ownAt = ownSwitch.get(sessionID)
      ownSwitch.delete(sessionID)
      if (ownAt !== undefined && Date.now() - ownAt <= OWN_SWITCH_WINDOW_MS) return
      await setProfile(sessionID, null, "model changed manually")
    }

    // A failed turn — escalation; the end of a turn — back to the base level; a model change — the profile is reset.
    const controller = new AbortController()
    const consuming = (async () => {
      for await (const raw of ctx.event.subscribe({ signal: controller.signal, types: SERVER_EVENT_TYPES })) {
        const event = parseServerEvent(raw)
        if (!event) continue
        const { sessionID } = event
        const state = escalated.get(sessionID)
        switch (event.type) {
          case "session.model.selected":
            await onModelSelected(sessionID)
            break
          case "session.execution.failed":
            busy.delete(sessionID)
            if (state) state.turnError = true
            await escalate(sessionID, "execution.failed", true)
            // after failed no terminal event follows: the end of the turn is settled here
            await settle(sessionID)
            break
          case "session.execution.succeeded":
          case "session.execution.interrupted":
            busy.delete(sessionID)
            await settle(sessionID)
            break
          case "session.deleted":
            busy.delete(sessionID)
            escalated.delete(sessionID)
            failStreak.delete(sessionID)
            agentOf.delete(sessionID)
            ownSwitch.delete(sessionID)
            break
        }
      }
    })().catch((error: unknown) => {
      if (!controller.signal.aborted) log("warn", `event subscription broke: ${errorMessage(error)}`)
    })

    log("info", activeKey ? `Profile "${activeKey}" applied` : "No profile selected (commands /profile-*) — the plugin is passive")

    return async () => {
      dirWatcher.close()
      controller.abort()
      await consuming.catch(() => {}) // the subscription's error is already written by its own catch
    }
  },
}
