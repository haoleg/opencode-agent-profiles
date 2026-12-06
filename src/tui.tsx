/** @jsxImportSource @opentui/solid */
// agent-profiles — the TUI part (OpenCode V2.4.1): the indicator ⚡ at the input line, the "Profiles" palette group, the editor window
// on top of the screen, a toast when the marker changes and the self-check of the TUI contracts. The marker profile.json is written by the server (index.ts)
// and the editor; here it is only watched. Profiles are profiles.mjs data; no decisions about them are made here.
// The V2 types are not available (the SDK @opencode/plugin is not installed): the context is described structurally in tui-contracts.ts and checked at the entry.

import { appendFileSync, existsSync, statSync, watch, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { createSignal, Show } from "solid-js"
import { ProfileEditor } from "./editor.tsx"
import { errorMessage } from "./contracts.ts"
import { dataDir, ensureDataDir, loadProfiles, readActiveKey, setActiveKey } from "./profiles.mjs"
import {
  THEME_TOKENS,
  pathValue,
  readProfiles,
  readTuiContext,
  withDeadline,
  type PaletteCommand,
  type TuiContext,
  type TuiPlugin,
} from "./tui-contracts.ts"
import { dirty, initialState, type Profiles, type State } from "./editor-state.ts"

const DATA_DIR = dataDir()
const MARKER = join(DATA_DIR, "profile.json")
const PROFILES_FILE = join(DATA_DIR, "profiles.json")
const GROUP = "Profiles"
const ERROR_LOG = join(tmpdir(), "agent-profiles-tui-error.log")
const ERROR_LOG_LIMIT = 1024 * 1024 // bytes
const CHECK_LOG = join(tmpdir(), "agent-profiles-tui-check.log")
const DEADLINE_MS = 10_000 // otherwise a hung call of the server would leave the self-check without a result
const MODEL_SELECTED = "session.model.selected" // published by Session.switchModel — the user changed the model (Cmd+P, /models)
const MODEL_CHANGE_WINDOW_MS = 1000 // the marker disappears within this window after the event — the profile was disabled by a model change
const DISABLE_GRACE_MS = 300 // the event may lag behind the file: the toast waits this long for it; without the event the toast stays neutral
const EVENT_LISTEN_ATTEMPTS = 5 // the event stream breaks (a server restart): resubscription with a 2 s pause, a bounded number of times

type Check = { name: string; ok: boolean; detail: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const isFunction = (value: unknown): value is (...args: never[]) => unknown => typeof value === "function"

/** The self-check of the TUI contracts: one check per contract; only the calls that change nothing on the screen are really made. */
async function runTuiChecks(context: TuiContext): Promise<Check[]> {
  const checks: Check[] = []
  const check = async (name: string, run: () => unknown): Promise<void> => {
    try {
      const detail = await withDeadline(Promise.resolve().then(run), DEADLINE_MS, name)
      checks.push({ name, ok: true, detail: detail === undefined ? "" : String(detail) })
    } catch (error) {
      checks.push({ name, ok: false, detail: errorMessage(error) })
    }
  }
  const need = (value: unknown, what: string): void => {
    if (!isFunction(value)) throw new Error(`${what} is missing`)
  }
  const own = (value: unknown): string => (isRecord(value) ? Object.keys(value).join(", ") : String(value))

  await check("[TUI] @opencode/plugin/tui: usePlugin", async () => {
    const tui: unknown = await import("@opencode/plugin/tui")
    need(pathValue(tui, "usePlugin"), "usePlugin")
    return `exports: ${own(tui)}`
  })
  await check("[TUI] @opentui/solid: useTerminalDimensions", async () => {
    const solid: unknown = await import("@opentui/solid")
    need(pathValue(solid, "useTerminalDimensions"), "useTerminalDimensions") // the terminal's height for the agents' panel
    return "function is present"
  })
  await check("[TUI] context.ui.dialog.show / set / clear", () => {
    for (const name of ["show", "set", "clear"]) need(pathValue(context.ui.dialog, name), `ui.dialog.${name}`)
    return "functions are present"
  })
  await check('[TUI] context.ui.slot: append "prompt.footer"', () => {
    const release: unknown = context.ui.slot({ append: "prompt.footer", render: () => null })
    if (isFunction(release)) release()
    return "slot claimed and released"
  })
  await check("[TUI] context.ui.dialog.alert", () => {
    need(pathValue(context.ui, "dialog.alert"), "ui.dialog.alert")
    return "function is present"
  })
  await check("[TUI] context.ui.toast.show", () => {
    need(pathValue(context.ui, "toast.show"), "ui.toast.show")
    return "function is present"
  })
  await check("[TUI] context.keymap.layer", () => {
    need(pathValue(context.keymap, "layer"), "keymap.layer")
    context.keymap.layer(() => ({ mode: "global", commands: [] }))
    return "empty layer accepted"
  })
  await check("[TUI] context.client.model.list / agent.list", async () => {
    const location = context.location ?? context.data.location.default()
    const [models, agents] = await Promise.all([context.client.model.list({ location }), context.client.agent.list({ location })])
    if (!Array.isArray(models.data) || !Array.isArray(agents.data))
      throw new Error(`response is not an array: model.list → ${own(models.data)}, agent.list → ${own(agents.data)}`)
    return `${models.data.length} models, ${agents.data.length} agents`
  })
  // the stream's first event is server.connected; the subscription is removed even after a deadline, otherwise it would stay hanging
  const events = new AbortController()
  await check("[TUI] context.client.event.subscribe", async () => {
    const first = await context.client.event.subscribe({ signal: events.signal })[Symbol.asyncIterator]().next()
    const type: unknown = first.value?.type
    if (type !== "server.connected") throw new Error(`first event of the stream is not server.connected: ${own(type)}`)
    return "server event stream opened and closed"
  })
  events.abort()
  await check("[TUI] @opentui/core: RGBA / TextAttributes", async () => {
    const core: unknown = await import("@opentui/core")
    return ["RGBA", "TextAttributes"].map((name) => {
      const value = pathValue(core, name)
      if (value === undefined || value === null) throw new Error(`${name} is missing`)
      return `${name}: ${typeof value === "function" ? typeof value : own(value).slice(0, 60)}`
    }).join("; ")
  })
  for (const token of THEME_TOKENS)
    await check(`[TUI] context.theme.${token}`, () => {
      const value = pathValue(context.theme, token)
      if (value === undefined || value === null) throw new Error("token is missing")
      return typeof value === "object" ? "theme color" : String(value)
    })
  await check("[TUI] context.renderer.currentFocusedRenderable", () => {
    need(pathValue(context.renderer, "requestRender"), "renderer.requestRender")
    if (!("currentFocusedRenderable" in context.renderer)) throw new Error("currentFocusedRenderable is missing")
    return context.renderer.currentFocusedRenderable ? "focus on a renderable" : "no focus"
  })
  return checks
}

const formatReport = (checks: Check[]): string => checks.map((check) => `${check.ok ? "✓" : "✗"} ${check.name} — ${check.detail}`).join("\n")

/** The report goes to the log (mode 0600) and, if there is a "✗", to a toast — a failed self-check at setup must not pass silently. */
const announce = (context: TuiContext, report: (error: unknown) => void, checks: Check[]): void => {
  try {
    writeFileSync(CHECK_LOG, `${new Date().toISOString()}\n${formatReport(checks)}\n`, { mode: 0o600 })
    const failed = checks.filter((check) => !check.ok).length
    if (failed > 0) context.ui.toast.show({ title: "agent-profiles", message: `TUI check: ${failed} problem(s) — Profiles: check TUI`, variant: "warning" })
  } catch (error) {
    report(error)
  }
}

const plugin: TuiPlugin = {
  id: "agent-profiles-tui", // different from the server part (index.ts): two different plugins in one directory
  setup(raw: unknown) {
    // In the TUI neither the console nor unhandledRejection is visible: the error's stack goes to the log, its text to a toast.
    // The toast function is looked up on the raw context: the trap must work even when the context itself fails the check.
    const show = pathValue(raw, "ui.toast.show")
    const report = (error: unknown): void => {
      try {
        // the first errors matter more than repeated ones: the log does not grow past the limit
        if (!existsSync(ERROR_LOG) || statSync(ERROR_LOG).size <= ERROR_LOG_LIMIT)
          appendFileSync(
            ERROR_LOG,
            `${new Date().toISOString()} ${error instanceof Error ? (error.stack ?? error.message) : errorMessage(error)}\n`,
            { mode: 0o600 },
          )
      } catch {
        // the log is not available — the toast is still shown
      }
      try {
        if (isFunction(show)) show({ title: "agent-profiles (TUI)", message: errorMessage(error), variant: "error" })
      } catch {
        // the toast is not available — the error is already in the log
      }
    }
    const owned: unknown[] = [] // captured resources: on a setup failure everything already created is closed
    let disposed = false // cleanup has already run: a deferred reopening of the editor window must not happen
    const cleanup = (): void => {
      disposed = true
      for (const dispose of owned) if (isFunction(dispose)) dispose()
    }
    try {
      const context = readTuiContext(raw)
      const [profiles, setProfiles] = createSignal<Profiles>({})
      const [activeKey, setActive] = createSignal<string | null>(null) // not setActiveKey — that is the marker writer from profiles.mjs
      let own: string | null | undefined // the marker change the editor has ordered (a key, or null to remove): the toast for it is shown by the editor itself
      const toast = (message: string): void => context.ui.toast.show({ message })
      /** Re-reads profiles.json and the marker; returns the active profile key (null — no profile). */
      const sync = (): string | null => {
        const loaded = loadProfiles(PROFILES_FILE)
        const key: unknown = readActiveKey(MARKER, loaded.profiles)
        const next = typeof key === "string" ? key : null
        setProfiles(readProfiles(loaded.profiles))
        setActive(next)
        return next
      }
      // The marker file does not tell why the profile was disabled: the reason comes from the model change event — through the same client
      // subscription the host uses (one connection). The stream breaks (a server restart) — we resubscribe; if that fails too, the toast stays neutral.
      let modelChangedAt = Number.NEGATIVE_INFINITY
      const manualChange = (): boolean => Date.now() - modelChangedAt <= MODEL_CHANGE_WINDOW_MS
      const events = new AbortController()
      const listen = async (): Promise<void> => {
        let last: unknown
        for (let attempt = 0; attempt < EVENT_LISTEN_ATTEMPTS && !events.signal.aborted; attempt++) {
          if (attempt > 0) await new Promise((done) => setTimeout(done, 2000))
          try {
            const stream = context.client.event.subscribe({ types: [MODEL_SELECTED], signal: events.signal })[Symbol.asyncIterator]()
            for (let item = await stream.next(); !item.done; item = await stream.next())
              if (item.value.type === MODEL_SELECTED) modelChangedAt = Date.now()
            last = new Error("stream closed")
          } catch (error) {
            last = error
          }
        }
        if (!events.signal.aborted) report(new Error(`server event subscription broke (${errorMessage(last)}): the reason for disabling the profile cannot be determined`))
      }
      owned.push(() => events.abort())
      void listen()
      // The profile is changed by the server (/profile-*, a reset on a manual model change) and by the editor; the marker is always rewritten atomically.
      // Every directory event triggers a re-read; the toast is shown only when the key changed.
      const files = [basename(PROFILES_FILE), basename(MARKER)]
      ensureDataDir(DATA_DIR)
      const watcher = watch(DATA_DIR, (_event, filename) => {
        if (filename !== null && !files.includes(filename)) return
        try {
          const next = sync()
          if (next === last) return
          last = next
          const mine = own === next
          own = undefined
          if (mine) return
          if (next !== null) {
            toast(`Profile "${profiles()[next].name}" is active`)
            return
          }
          // The profile was disabled: by a model change (the mock-up's text) or by a command or the palette. The event may lag behind the file by a moment — so we wait.
          setTimeout(() => {
            if (disposed) return
            toast(manualChange() ? "Model changed manually — profile disabled" : "Profile disabled — opencode runs without a profile")
          }, manualChange() ? 0 : DISABLE_GRACE_MS)
        } catch (error) {
          report(error)
        }
      })
      owned.push(() => watcher.close())
      let last = sync() // after watch(): a change between the watcher's start and this read is not lost
      watcher.on("error", report)
      /** A marker write made by the editor: a profile change of its own that the watcher does not announce — the toast was already ordered by the state machine. */
      const writeMarker = (key: string | null): void => {
        own = key
        setActiveKey(MARKER, key)
      }

      // ---- the editor window on top of the screen ----
      let live = 0 // open instances of the editor window
      const openEditor = (initial: State): void => {
        live++
        let latest = initial // the latest state of this instance
        context.ui.dialog.show(
          () => (
            <ProfileEditor
              file={PROFILES_FILE}
              marker={MARKER}
              initial={initial}
              onState={(next) => (latest = next)}
              writeMarker={writeMarker}
              close={() => context.ui.dialog.clear()}
              report={report}
            />
          ),
          () => {
            live--
            // The host closed the window (Ctrl+C, a click on the dimming, a repeated opening from the palette), and the draft has unsaved changes.
            // The mock-up has no such path; the question modal is opened again so that the edits are not lost silently.
            if (latest.screen.kind === "profiles" || !dirty(latest)) return
            const again: State = { ...latest, modal: latest.modal ?? { kind: "confirm-leave", pick: "save" } }
            // The host closes the window synchronously and 1 ms later returns the focus to where it was before the window. We reopen later
            // than that: the host then remembers the same focus again and returns it only after our window closes.
            setTimeout(() => {
              if (!disposed) openEditor(again)
            }, 5)
          },
        )
        context.ui.dialog.set({ size: "xlarge", centered: true })
      }
      owned.push(() => {
        if (live > 0) context.ui.dialog.clear() // the plugin is reloaded: the old instance's window must not remain
      })

      // The palette does not catch a rejected command: a command's error goes to the error log and to a toast.
      const guarded = (work: () => void | Promise<void>): (() => Promise<void>) => async () => {
        try {
          await work()
        } catch (error) {
          report(error)
        }
      }
      const commands = (): PaletteCommand[] => [
        ...Object.entries(profiles()).map(([key, profile]) => ({
          id: `agent-profiles.profile.${key}`,
          title: `Profile: ${profile.name}`,
          group: GROUP,
          palette: true,
          run: guarded(() => {
            setActiveKey(MARKER, key)
          }),
        })),
        {
          id: "agent-profiles.profile.off",
          title: "Profile: disable agent-profiles",
          group: GROUP,
          palette: true,
          run: guarded(() => {
            setActiveKey(MARKER, null)
          }),
        },
        {
          id: "agent-profiles.editor",
          title: "Profiles: editor…",
          group: GROUP,
          palette: true,
          run: guarded(() => {
            openEditor(initialState())
          }),
        },
        {
          id: "agent-profiles.check",
          title: "Profiles: check TUI",
          group: GROUP,
          palette: true,
          run: guarded(async () => {
            const checks = await runTuiChecks(context)
            announce(context, report, checks)
            await context.ui.dialog.alert({ title: "agent-profiles: TUI check", message: formatReport(checks) })
          }),
        },
      ]
      context.keymap.layer(() => ({ mode: "global", commands: commands() }))

      // The indicator ⚡<key> in the lower right corner of the chat and on the home screen; without a profile it is not shown.
      const indicator = (): JSX.Element => (
        <Show when={activeKey()}>{(key) => <text flexShrink={0} fg={context.theme.text.muted}>⚡{key()}</text>}</Show>
      )
      owned.push(context.ui.slot({ append: "prompt.footer", render: indicator }), context.ui.slot({ append: "home.footer", render: indicator }))

      // The self-check at load does not block the start: the report goes to the log, the problems to a toast.
      runTuiChecks(context).then(
        (checks) => announce(context, report, checks),
        (error: unknown) => report(error),
      )
      return cleanup
    } catch (error) {
      cleanup()
      report(error)
      throw error
    }
  },
}
export default plugin
