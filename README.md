# opencode-agent-profiles

Switchable per-agent model profiles for [OpenCode](https://opencode.ai), with automatic reasoning escalation inside the same model.

A profile maps each agent (`plan`, `build`, `general`, `explore`, `review`, …) to a model, an optional reasoning variant and an optional escalation chain. Switching a profile re-applies every agent at once: `/profile-<key>`, `/profile-off`, or the `Profiles` group of the TUI palette. On top of that, the plugin escalates the reasoning variant of the same model when a session struggles (a failed turn, two failed `shell` calls in a row) and returns to the base level when it recovers. Without an active profile the plugin does nothing — OpenCode runs with its defaults.

## Requirements

- OpenCode 2.x, 2.4.1 or newer (the plugin targets the V2 plugin API); verified on 2.4.1–2.4.4.
- The editor, the `⚡` indicator and the palette need the OpenCode TUI. The server part works headless.

## Install

```sh
opencode plugin add git+https://github.com/haoleg/opencode-agent-profiles.git
```

The command pins the plugin to the commit installed at that time; `opencode plugin update` moves it forward. To follow the branch and update automatically:

```sh
opencode plugin add 'git+https://github.com/haoleg/opencode-agent-profiles.git#main'
```

A released version can be pinned by its tag; run the command again with another tag to switch versions:

```sh
opencode plugin add 'git+https://github.com/haoleg/opencode-agent-profiles.git#v1.0.0'
```

Developing from a checkout: add the repository directory to `plugins` in `opencode.json`.

Right after the install there are no profiles yet: create the profiles file (next section) or use the editor — `Profiles: editor…` in the palette.

## The profiles file

Location: `$XDG_CONFIG_HOME/opencode/agent-profiles/profiles.json` (default `~/.config/opencode/agent-profiles/`). The active profile is stored by the plugin in `profile.json` in the same directory; do not edit it — the plugin writes it.

Format: a JSON object keyed by profile key. Keys should match `^[a-z0-9][a-z0-9-]*$` — the editor enforces this for new profiles. A hand-written file is not validated against the pattern, but the key becomes part of the `/profile-<key>` command name. Each profile has a `name` and an `agents` object; each agent row has:

- `model` — `"provider/model"` (required);
- `variant` — a reasoning variant of that model (optional);
- `escalate` — an array of higher variants, in ascending order (optional).

Invalid entries are skipped with a warning in the server log; the rest of the file still loads. The file is re-read on change: a new profile gets its `/profile-<key>` command without a restart.

```json
{
  "alpha-only": {
    "name": "Provider A only",
    "agents": {
      "plan":    { "model": "provider-a/model-large", "variant": "high" },
      "build":   { "model": "provider-a/model-large", "variant": "low", "escalate": ["high", "max"] },
      "general": { "model": "provider-a/model-small", "variant": "low", "escalate": ["high", "max"] },
      "explore": { "model": "provider-a/model-small", "variant": "low", "escalate": ["high", "max"] },
      "review":  { "model": "provider-a/model-large", "variant": "high" }
    }
  },
  "alpha-beta": {
    "name": "Mixed",
    "agents": {
      "plan":    { "model": "provider-c/model-large", "variant": "high" },
      "build":   { "model": "provider-c/model-large", "variant": "low", "escalate": ["high", "max"] },
      "general": { "model": "provider-b/nested/model-small", "variant": "low", "escalate": ["medium", "high"] },
      "explore": { "model": "provider-b/nested/model-small", "variant": "low", "escalate": ["medium", "high"] },
      "review":  { "model": "provider-c/model-large", "variant": "high" }
    }
  },
  "beta-only": {
    "name": "Provider B only",
    "agents": {
      "plan":    { "model": "provider-b/nested/model-small", "variant": "high" },
      "build":   { "model": "provider-b/nested/model-small", "variant": "medium", "escalate": ["high"] },
      "general": { "model": "provider-b/nested/model-small", "variant": "low", "escalate": ["medium", "high"] },
      "explore": { "model": "provider-b/nested/model-small", "variant": "low", "escalate": ["medium", "high"] },
      "review":  { "model": "provider-b/nested/model-small", "variant": "high" }
    }
  }
}
```

## Using it

- Commands: `/profile-<key>` activates a profile, `/profile-off` disables it.
- TUI palette, group `Profiles`: `Profile: <name>` for every profile, `Profile: disable agent-profiles`, `Profiles: editor…`, `Profiles: check TUI`.
- While a profile is active, the prompt footer and the home footer show a `⚡<key>` indicator.
- The editor (`Profiles: editor…`) has three screens: the list of profiles, the agents of a profile, and the agent settings (provider, model, reasoning, escalation). It saves to `profiles.json` and can activate a profile, which re-applies it like the commands do.
- A new chat gets the catalog default as its model (the TUI passes it when the config sets no `model`). At prompt admission such a session is switched to the profile's model for its agent, and the catalog default follows the profile's `build` row, so new chats start on it. A model chosen explicitly — before the first prompt or for a `run` — is left alone: the choice wins over the profile.
- Changing the model by hand in a top-level session (Cmd+P, `/models`) disables the active profile — OpenCode then runs with its defaults; only the plugin's own switch keeps it. Choosing the model the session already runs on changes nothing: OpenCode publishes no event for an unchanged model.

## Escalation

Escalation is a per-session state. It changes only the reasoning variant — never the model or the provider.

- Up one level of the chain `[variant, ...escalate]` on a failed turn (`session.execution.failed`) or on two failed `shell` tool calls in a row (a non-zero exit code or a tool error).
- Back to the base level when a turn ends cleanly (no error, no new escalation) or with two successful `shell` calls in a row behind it. The decision is taken at the end of the turn.
- Each escalation and return is noted in the session and in the server log.

## Environment variables

- `AGENT_PROFILES_ACTIVE=<key>` — the active profile key at startup; overrides the marker file.
- `AGENT_PROFILES_DEBUG=1` — dump tool events to the server log.

## Development

- `src/index.ts` — the server plugin: the profile transform, the `/profile-*` commands, the file watcher, the escalation hooks.
- `src/tui.tsx` — the TUI part: the palette group, the `⚡` indicator, toasts, the self-check.
- `src/editor.tsx`, `src/editor-state.ts`, `src/editor-keys.ts` — the profile editor window (rendering, state machine, keys).
- `src/contracts.ts`, `src/tui-contracts.ts` — server-event parsing and the structural TUI types.
- `src/profiles.mjs` — the file format: parsing, validation, warnings, editor draft logic (pure, no UI).
- `test/` — unit tests (`profiles`, `editor-state`, `editor-keys`, `contracts`), fixtures, `run-all.sh` (all layers) and `integration/live.sh`.

There is no build step: OpenCode loads the TypeScript sources directly. The tests do the same, so they need Node.js 22.18 or newer.

- `npm test` — unit tests, no OpenCode needed.
- `bash test/run-all.sh` — unit + integration against a running OpenCode. The integration test temporarily replaces the live `profiles.json` and the marker (restores them afterwards) and needs at least three profiles with the agents `plan`, `build` and `general`, plus an escalation chain for `build` in the first profile. The LLM part is opt-in: `AGENT_PROFILES_TEST_LLM=1`.

### Continuous integration

GitHub Actions (`.github/workflows/ci.yml`) runs on every pull request and on every push to `main`: the unit tests on Node 22, 24 and 26, a load check of the server part, a syntax check of the shell scripts, and checks that the package contains exactly the declared files and that no personal paths or non-English text slipped in. The integration test needs a running OpenCode with real model providers, so it is not part of CI.

### Releases

`version` in `package.json` is the single source of truth. Every pull request to `main` must raise it above the latest release — CI rejects the pull request otherwise. When such a pull request is merged, the Release workflow (`.github/workflows/release.yml`) tags the merge commit `v<version>` and publishes a [GitHub Release](https://github.com/haoleg/opencode-agent-profiles/releases) with generated notes. Pushing a `v<version>` tag by hand runs the same job and refreshes the notes of that release.

## Troubleshooting

- Server log lines carry the prefix `[agent-profiles]`; they are visible with `opencode run --print-logs` or on a standalone server.
- The TUI self-check runs at load and on demand. Run `Profiles: check TUI` from the palette to re-run it; the report is written to the OS temporary directory as returned by Node's `os.tmpdir()` — `$TMPDIR` on macOS, usually `/tmp` on Linux: `agent-profiles-tui-check.log` and `agent-profiles-tui-error.log`.

## License

PolyForm Noncommercial License 1.0.0: anyone may use, copy, modify and share the plugin for non-commercial purposes without asking for permission; commercial use is not permitted. The software comes without warranty.

`Required Notice: Copyright 2026 haoleg`

<https://polyformproject.org/licenses/noncommercial/1.0.0>
