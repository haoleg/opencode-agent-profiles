#!/usr/bin/env bash
# live.sh — agent-profiles integration test against the live OpenCode V2 background service.
# Part  0 (no LLM, background service): the plugin is loaded, the service answers.
# Part  1 (no LLM, background service): the marker profile.json applies the profile's models
#         without a restart; switching the marker reloads them; removing the marker leaves the
#         agents without models.
# Part  1b: the command /profile-<key> via the API writes the marker, applies the profile, and
#         posts an [agent-profiles] marker into the session without starting a model turn.
# Part  1c: a new profile in profiles.json is picked up without a restart.
# Part  1d: profiles.json edits: a broken file makes the plugin passive, restoring the file
#         re-applies the marker's profile, deleting the active profile from the file disables it.
# Part  1e: an explicit model change of a session resets the profile and deletes the marker.
# Part  1f (no LLM, private standalone server): a failed turn → session.execution.failed →
#         escalation (the provider is behind a proxy to a dead port).
# Part  1g (no LLM, private standalone server): a new chat on the catalog default — what the TUI passes
#         when the user chose nothing — is switched to the agent's profile row; the marker stays.
# Part  1h (no LLM, private standalone server): a model chosen explicitly is not replaced by the profile.
# Part  1i (no LLM, background service): a model switched by hand to the profile's own one resets the profile.
# Part  2  (LLM, private standalone server; opt-in: AGENT_PROFILES_TEST_LLM=1): the general agent
#         escalates after two failed shell calls in a row and returns to the base model.
# Asserts are named after the contract: [RUNTIME] [API] [EVENT] [HOOK] [FS] [BEHAVIOR].
# The script modifies profile.json and profiles.json and creates sessions; it restores everything
# in `trap cleanup EXIT`. Do not run two instances at the same time: they write the same files.
# Exit 0 = all PASS.
set -u
DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/agent-profiles"
MARKER="$DIR/profile.json"
PROFILES="$DIR/profiles.json"
[ -f "$PROFILES" ] || { echo "no $PROFILES — create the profiles file first (see README: The profiles file)"; exit 1; }
API_TIMEOUT=20   # seconds per opencode api call: the test does not hang on a dead service
T="$(mktemp -d)" || exit 1
BK_M="$T/marker.bak"; BK_P="$T/profiles.bak"
MODE_P="$(stat -f %Lp "$PROFILES" 2>/dev/null || stat -c %a "$PROFILES")"   # BSD stat (macOS), else GNU stat
cp -p "$PROFILES" "$BK_P" || { echo "cannot read $PROFILES"; rm -rf "$T"; exit 1; }
[ -f "$MARKER" ] && cp -p "$MARKER" "$BK_M"
TAG="ap-selftest-$$"   # test session titles — cleanup deletes everything created by title
SIDS=(); FAIL=0; N_PASS=0; N_FAIL=0; KEEP_T=""

# Parsing the opencode api responses (the envelope is {location, data}). Error — to stderr, code 1.
cat > "$T/j.py" <<'PY'
from __future__ import annotations

import json
import re
import sys


def data(text: str) -> object:
    """The content of the data field; an HTTP/CLI error arrives as {_tag, message} without data."""
    try:
        d = json.loads(text)
    except ValueError:
        d = None
    if not isinstance(d, dict) or "data" not in d:
        sys.exit("! the response is not JSON with data: " + (text.strip()[:200] or "empty"))
    return d["data"]


def shell_fact(raw: str) -> tuple[bool, bool] | None:
    """The string after "debug: tool " → (has sessionID, non-zero exit at status completed); None — not shell."""
    try:  # the full event — by the keys, as parseShellAfter in contracts.ts
        event = json.loads(raw)
        if not isinstance(event, dict) or event.get("tool") != "shell":
            return None
        code = (event.get("result") or {}).get("output", {}).get("exitCode")
        return bool(event.get("sessionID")), event.get("status") == "completed" and type(code) is int and code != 0
    except (ValueError, AttributeError):  # the event is cut by the plugin's limit (1500 chars) — by regex
        if not raw.startswith('{"tool":"shell"'):
            return None
        return bool(re.search(r'"sessionID":"[^"]+"', raw)), \
            bool('"status":"completed"' in raw and re.search(r'"result":\{"output":\{"exitCode":-?[1-9]', raw))


def main() -> None:
    cmd, args = sys.argv[1], sys.argv[2:]
    if cmd == "model":  # → provider/id#variant | "" — an agent without a model
        m = data(sys.stdin.read()).get("model") or {}
        print("#".join(filter(None, ["/".join(filter(None, [str(m.get("providerID") or ""), str(m.get("id") or "")])),
                                      str(m.get("variant") or "")])))
    elif cmd == "session-id":
        print(data(sys.stdin.read()).get("id", ""))
    elif cmd == "sessions":  # args[0]=title prefix → the test session ids, one per line
        print("\n".join(s["id"] for s in data(sys.stdin.read()) if (s.get("title") or "").startswith(args[0])))
    elif cmd == "commands":  # → the profile-* commands, space-separated, in sorted order
        print(" ".join(sorted(c["name"] for c in data(sys.stdin.read()) if c.get("name", "").startswith("profile-"))))
    elif cmd == "four":  # args=profile keys → the expected /profile-* list: profile-off + the keys, the same order as commands
        print(" ".join(sorted(["profile-off"] + ["profile-%s" % k for k in args])))
    elif cmd == "keys":  # args[0]=profiles.json → the profile keys in file order, one per line
        d = json.load(open(args[0], encoding="utf-8"))
        print("\n".join(d) if isinstance(d, dict) else "")
    elif cmd == "expected":  # args=profiles.json key agent → "provider/id#variant" | "provider/id" | "" (no such profile or agent)
        p = json.load(open(args[0], encoding="utf-8"))
        row = ((p.get(args[1]) or {}).get("agents") or {}).get(args[2]) or {}
        model = row.get("model") or ""
        variant = row.get("variant") or ""
        print(model + ("#" + variant if variant else "") if "/" in model else "")
    elif cmd == "escalate":  # args=profiles.json key agent → the number of escalation levels (0 — none)
        p = json.load(open(args[0], encoding="utf-8"))
        row = ((p.get(args[1]) or {}).get("agents") or {}).get(args[2]) or {}
        esc = row.get("escalate")
        print(len(esc) if isinstance(esc, list) else 0)
    elif cmd == "marker":  # args[0]=marker → key | "" (no file, broken, not a string)
        try:
            key = json.load(open(args[0], encoding="utf-8")).get("profile")
        except (OSError, ValueError, AttributeError):
            key = None
        print(key if isinstance(key, str) else "")
    elif cmd == "session-marker":  # stdin: the JSON inbox line, the JSON messages line → "<inbox|messages|none> <assistant replies>"
        lines = sys.stdin.read().splitlines()
        if len(lines) != 2:
            sys.exit("! expected the inbox and messages responses, got lines: %d" % len(lines))
        inbox, messages = data(lines[0]), data(lines[1])

        def texts(items: list) -> list:
            return [i.get("text") or (i.get("payload") or {}).get("text") or "" for i in items]
        where = next((name for name, items in (("inbox", inbox), ("messages", messages))
                      if any("[agent-profiles]" in t for t in texts(items))), "none")
        print(where, sum(m.get("type") == "assistant" for m in messages))
    elif cmd == "pick-model":  # → 2 lines: provider/id from the catalog and the body of POST /api/session/{id}/model
        m = next((m for m in data(sys.stdin.read()) if m.get("enabled", True)), None)
        if not m:
            sys.exit("! the model catalog (/api/model) is empty")
        print("%s/%s" % (m["providerID"], m["id"]))
        print(json.dumps({"model": {"providerID": m["providerID"], "id": m["id"]}}))
    elif cmd == "pick-foreign":  # args=provider/id[#variant] to avoid → the first enabled model whose provider/id differs from all of them
        avoid = {arg.split("#", 1)[0] for arg in args if arg}
        m = next((m for m in data(sys.stdin.read()) if m.get("enabled", True) and "%s/%s" % (m["providerID"], m["id"]) not in avoid), None)
        if not m:
            sys.exit("! the catalog has no model besides " + " ".join(sorted(avoid)))
        print("%s/%s" % (m["providerID"], m["id"]))
    elif cmd == "default-ref":  # → provider/id of the catalog default (GET /api/model/default); "!" — there is none
        m = data(sys.stdin.read()) or {}
        if not m.get("providerID") or not m.get("id"):
            sys.exit("! the catalog has no default model")
        print("%s/%s" % (m["providerID"], m["id"]))
    elif cmd == "ref-body":  # args[0]=provider/id[#variant] → the JSON of {"model": {...}} for POST /api/session and POST /api/session/{id}/model
        provider, _, rest = args[0].partition("/")
        model_id, _, variant = rest.partition("#")
        print(json.dumps({"model": {"providerID": provider, "id": model_id, **({"variant": variant} if variant else {})}}))
    elif cmd == "session-body":  # args[0]=title args[1]=agent args[2]=provider/id[#variant] → the JSON body of POST /api/session
        provider, _, rest = args[2].partition("/")
        model_id, _, variant = rest.partition("#")
        print(json.dumps({"title": args[0], "agent": args[1],
                          "model": {"providerID": provider, "id": model_id, **({"variant": variant} if variant else {})}}))
    elif cmd == "add-profile":  # args=src dst base-key: dst = src + the profile ap-selftest-profile (general is a copy of the general row of base-key)
        with open(args[0], encoding="utf-8") as f:
            p = json.load(f)
        base = ((p.get(args[2]) or {}).get("agents") or {}).get("general") or {}
        p["ap-selftest-profile"] = {"name": "ap-selftest-profile", "agents": {"general": dict(base)}}
        with open(args[1], "w", encoding="utf-8") as f:
            json.dump(p, f, ensure_ascii=False, indent=2)
    elif cmd == "debug-tools":  # args[0]=stderr of the standalone run → "<shell events> <with sessionID> <with a non-zero exit>"
        with open(args[0], encoding="utf-8", errors="replace") as f:
            facts = [fact for fact in (shell_fact(line.partition("debug: tool ")[2]) for line in f if "debug: tool " in line)
                     if fact]
        print(len(facts), sum(f[0] for f in facts), sum(f[1] for f in facts))
    else:
        sys.exit("! unknown j.py command: " + cmd)


try:
    main()
except SystemExit:
    raise
except Exception as error:  # the response is of an unexpected shape — the reason in the message, not a traceback
    sys.exit("! parsing the response: %r" % (error,))
PY

j() { python3 "$T/j.py" "$@"; }
pass() { N_PASS=$((N_PASS + 1)); echo "  PASS  $1"; }
fail() { N_FAIL=$((N_FAIL + 1)); FAIL=1; echo "  FAIL  $1: $2"; }
fail_log() { # $1=assert $2=what was expected $3=log — FAIL + an excerpt of the plugin and server error lines (lines with secrets are filtered out)
  fail "$1" "$2; excerpt from run.err:"
  grep -a -E '\[agent-profiles\]|level=ERROR' "$3" | grep -a -v -i -E 'api[_-]?key|authorization|bearer|token|secret|passw|cookie' \
    | cut -c1-300 | tail -12 | sed 's/^/        /'
}
timed() { local t="$1"; shift; perl -e 'alarm shift; exec @ARGV' "$t" "$@"; }
api() { # $1=method $2=path [$3=JSON body] → stdout; code: 0 ok, 142 timeout, otherwise an HTTP/CLI error
  if [ $# -ge 3 ]; then timed "$API_TIMEOUT" opencode api "$1" "$2" --data "$3" 2>/dev/null
  else timed "$API_TIMEOUT" opencode api "$1" "$2" 2>/dev/null; fi
}
wait_for() { # $1=seconds, the rest — a command; 0 if it succeeds in time (step 0.2s)
  local deadline=$((SECONDS + $1)); shift
  until "$@"; do [ "$SECONDS" -ge "$deadline" ] && return 1; sleep 0.2; done
}
show() { [ -n "$1" ] && echo "'$1'" || echo "no model"; }
agent_model() { api get "/api/agent/$1" | j model 2>&1; }   # → provider/id#variant | "" | "!bad response"
model_is() { [ "$(agent_model "$1")" = "$2" ]; }
expect() { # $1=assert $2=agent $3=provider/id#variant (empty — no model); we wait up to 5s — the files are applied by fs.watch
  local got
  if wait_for 5 model_is "$2" "$3"; then pass "$1"
  else got="$(agent_model "$2")"; fail "$1" "agent $2 → $(show "$got"), expected $(show "$3")"; fi
}
session_model() { api get "/api/session/$1" | j model 2>&1; }   # → provider/id#variant | "" | "!bad response"
session_model_is() { [ "$(session_model "$1")" = "$2" ]; }
default_model() { api get /api/model/default | j default-ref 2>&1; }   # → provider/id | "!…"
default_is() { [ "$(default_model)" = "$1" ]; }
profile_commands() { api get /api/command | j commands 2>&1; }
commands_are() { [ "$(profile_commands)" = "$1" ]; }
has_command() { case " $(api get /api/command | j commands 2>/dev/null) " in *" $1 "*) return 0 ;; esac; return 1; }
marker_key() { j marker "$MARKER"; }
marker_is() { [ "$(marker_key)" = "$1" ]; }
marker_gone() { [ ! -e "$MARKER" ]; }
set_marker() { # $1=key | off — atomically, as the plugin writes
  if [ "$1" = off ]; then rm -f "$MARKER"
  else printf '{"profile":"%s"}' "$1" > "$MARKER.test-tmp" && mv -f "$MARKER.test-tmp" "$MARKER"; fi
}
install_profiles() { # $1=file → profiles.json atomically (the server does not read an unwritten file); the file mode and time are kept
  cp -p "$1" "$PROFILES.test-tmp" && chmod "$MODE_P" "$PROFILES.test-tmp" && mv -f "$PROFILES.test-tmp" "$PROFILES" \
    && cp "$1" "$T/profiles.installed"
}
new_session() { # $1=variable name $2=title. Do not call inside $(…): SIDS+= would run in a subshell and the session would not be deleted
  local sid
  sid="$(api post /api/session "$(printf '{"title":"%s"}' "$2")" | j session-id 2>/dev/null)"
  SIDS+=("$sid"); printf -v "$1" '%s' "$sid"
}
session_marker() { # $1=session → "<inbox|messages|none> <assistant replies>"
  printf '%s\n%s\n' "$(api get "/api/session/$1/inbox")" "$(api get "/api/session/$1/message")" | j session-marker; }
marker_arrived() { case "$(session_marker "$1")" in inbox*|messages*) return 0 ;; esac; return 1; }
standalone() { # $1=timeout-s $2=name $3…=command — runs in $T/$2, stderr → $T/$2/run.err
  mkdir -p "$T/$2"
  ( cd "$T/$2" && timed "$1" "${@:3}" >run.out 2>run.err )
}
collect_sessions() { # $1=log — the session ids of the standalone run from the plugin lines → SIDS
  local sid
  for sid in $(grep -a '\[agent-profiles\]' "$1" | grep -a -o 'ses_[A-Za-z0-9]*' | sort -u); do SIDS+=("$sid"); done
}

cleanup() {
  if cmp -s "$PROFILES" "$BK_P"; then :   # already the original content (restored in part 1d)
  elif cmp -s "$PROFILES" "$T/profiles.installed" && install_profiles "$BK_P"; then :   # the file is the last one the test wrote
  else  # changed from outside during the test (an editor, a person) or not written — we do not overwrite a foreign edit
    echo "WARNING: profiles.json was not restored to its original state (changed from outside during the test or not written); the original copy: $BK_P" >&2
    KEEP_T=1
  fi
  if [ -s "$BK_M" ]; then cp -p "$BK_M" "$MARKER.test-tmp" && mv -f "$MARKER.test-tmp" "$MARKER"; else rm -f "$MARKER"; fi
  rm -f "$MARKER.test-tmp" "$PROFILES.test-tmp"
  # best effort: the test sessions are deleted by id and by title — a failure here does not change the test result
  for sid in ${SIDS[@]+"${SIDS[@]}"} $(api get "/api/session?search=$TAG" | j sessions "$TAG" 2>/dev/null); do
    [ -n "$sid" ] && api delete "/api/session/$sid" >/dev/null
  done
  if [ -z "$KEEP_T" ]; then rm -rf "$T"; else exit 1; fi   # the state was not restored — the run fails, the code is not 0
}
trap cleanup EXIT

# Preconditions: the test derives the expectations from the user's profiles.json, so the file
# must be rich enough; otherwise it would fail on an expectation, not on a plugin behavior.
# They run after j.py exists (it is written into $T) and before any part modifies anything.
KEYS_ONELINE="$(j keys "$PROFILES" 2>/dev/null | tr '\n' ' ')"
NKEYS="$(printf '%s' "$KEYS_ONELINE" | wc -w | tr -d ' ')"
[ "$NKEYS" -ge 3 ] 2>/dev/null || { echo "precondition: profiles.json has fewer than 3 profiles (or is not readable) — at least 3 are required"; exit 1; }
read -r K1 K2 K3 _ <<< "$KEYS_ONELINE"
for K in "$K1" "$K2" "$K3"; do
  for A in plan build general; do
    [ -n "$(j expected "$PROFILES" "$K" "$A")" ] || { echo "precondition: profile $K has no agent $A with a model — all three agents are required for the first three profiles"; exit 1; }
  done
done
[ "$(j escalate "$PROFILES" "$K1" build)" -gt 0 ] || { echo "precondition: the first profile has no escalation for agent build — it is required for part 1f"; exit 1; }
exp() { j expected "$PROFILES" "$@"; }
EXPECTED="$(j four $(j keys "$PROFILES"))"   # all the /profile-* commands of the installed profiles.json, in the API's sorted order

# ---- Part 0: runtime ----
echo "== Part 0: runtime =="
loaded() { printf '%s\n' "$PLUGINS" | awk -v id="$1" '$1 == id { found = 1 } END { exit !found }'; }
plugins_loaded() { # updates PLUGINS; 0 — the ID is in the list (a line with ID «-» — the plugin is still loading — does not count)
  PLUGINS="$(timed "$API_TIMEOUT" opencode plugin list 2>/dev/null)"; loaded agent-profiles
}
wait_for 30 plugins_loaded   # in a cold directory the first list is incomplete; a call timeout is no reason to stop polling
if loaded agent-profiles; then pass "[RUNTIME] the agent-profiles plugin is loaded"
else fail "[RUNTIME] the agent-profiles plugin is loaded" "no line with ID agent-profiles in 'opencode plugin list' (an ID «-» does not count)"; fi
if api get /api/command >/dev/null; then pass "[RUNTIME] the opencode background service answers (opencode api get /api/command)"
else fail "[RUNTIME] the opencode background service answers" "opencode api get /api/command: code $?"; echo "TOTAL: $N_PASS PASS, $N_FAIL FAIL"; echo "the background service is unavailable — the rest of the parts did not run"; exit 1; fi

# ---- Part 1: marker ----
echo "== Part 1: marker profile.json → the agents' models (background service, no LLM) =="
set_marker "$K1"
E="$(exp "$K1" general)"; expect "[FS] fs.watch: profile.json $K1 applied without a restart — general = $E" general "$E"
E="$(exp "$K1" plan)";    expect "[API] ctx.agent.transform: $K1 plan = $E" plan "$E"
E="$(exp "$K1" build)";   expect "[API] ctx.agent.transform: $K1 build = $E" build "$E"
set_marker "$K2"
E="$(exp "$K2" plan)";    expect "[API] ctx.agent.reload: marker $K1 → $K2, plan = $E" plan "$E"
E="$(exp "$K2" build)";   expect "[API] ctx.agent.transform: $K2 build = $E" build "$E"
set_marker "$K3"
E="$(exp "$K3" general)"; expect "[API] ctx.agent.reload: marker $K2 → $K3, general = $E" general "$E"
set_marker off
expect "[API] ctx.agent.reload: the marker is removed — general has no model" general ""

# ---- Part 1b: the command /profile-<key> via the API ----
echo "== Part 1b: the command /profile-$K1 via the API =="
if commands_are "$EXPECTED"; then pass "[API] ctx.command.transform: all the /profile-* commands in /api/command"
else fail "[API] ctx.command.transform: all the /profile-* commands in /api/command" "got: '$(profile_commands)', expected: '$EXPECTED'"; fi
new_session SID "$TAG-command"
if api post "/api/session/$SID/command" "$(printf '{"name":"profile-%s","text":""}' "$K1")" >/dev/null; then
  pass "[API] ctx.command.transform: POST /api/session/{id}/command profile-$K1 executed"
else
  fail "[API] ctx.command.transform: POST /api/session/{id}/command profile-$K1 executed" "code $? ($SID)"
fi
if wait_for 5 marker_is "$K1"; then pass "[FS] profile.json: the command wrote the marker {\"profile\":\"$K1\"}"
else fail "[FS] profile.json: the command wrote the marker" "file: '$(marker_key)' (empty — absent or broken)"; fi
E="$(exp "$K1" general)"; expect "[API] ctx.agent.reload: after /profile-$K1 general = $E" general "$E"
if wait_for 5 marker_arrived "$SID"; then
  read -r WHERE ASSIST < <(session_marker "$SID")
  if [ "$ASSIST" = 0 ]; then pass "[API] ctx.session.synthetic resume:false: the [agent-profiles] marker is in the $WHERE of the session, no assistant reply"
  else fail "[API] ctx.session.synthetic resume:false" "the marker is in $WHERE, but assistant messages: $ASSIST — a model turn started"; fi
else
  fail "[API] ctx.session.synthetic resume:false" "no [agent-profiles] text in the session inbox and messages within 5s ($SID)"
fi

# ---- Part 1c: a new profile in profiles.json is picked up without a restart ----
echo "== Part 1c: a new profile in profiles.json is picked up without a restart =="
j add-profile "$BK_P" "$T/profiles.new" "$K1" && install_profiles "$T/profiles.new"
if wait_for 5 has_command profile-ap-selftest-profile; then pass "[API] ctx.command.reload: /profile-ap-selftest-profile appeared after the profiles.json edit"
else fail "[API] ctx.command.reload: /profile-ap-selftest-profile appeared after the profiles.json edit" "profile-* commands: '$(profile_commands)'"; fi
set_marker ap-selftest-profile
E="$(exp ap-selftest-profile general)"; expect "[API] ctx.agent.transform: the new profile ap-selftest-profile — general = $E" general "$E"

# ---- Part 1d: profiles.json edits: a broken file, the restore, deleting the active profile ----
echo "== Part 1d: profiles.json edits: a broken file, the restore, deleting the active profile =="
printf '{broken' > "$T/profiles.broken"; install_profiles "$T/profiles.broken"
expect "[FS] fs.watch: profiles.json is broken — the plugin is passive, general has no model" general ""
install_profiles "$T/profiles.new"   # the marker ap-selftest-profile did not change — the profile must be applied again
E="$(exp ap-selftest-profile general)"; expect "[API] profiles.json restored → the marker's profile is applied — general = $E" general "$E"
install_profiles "$BK_P"   # the original file has no ap-selftest-profile — the active profile is deleted from the file, the marker remains
expect "[API] the active profile is deleted → the plugin is passive — general has no model" general ""
if wait_for 5 commands_are "$EXPECTED"; then pass "[API] ctx.command.reload: the restored profiles.json — all the /profile-* commands again"
else fail "[API] ctx.command.reload: the restored profiles.json — all the /profile-* commands again" "got: '$(profile_commands)'"; fi
set_marker "$K3"
E="$(exp "$K3" general)"; expect "[API] ctx.agent.reload: after the profiles.json restore the marker $K3 is applied — general = $E" general "$E"

# ---- Part 1e: an explicit model change resets the profile ----
echo "== Part 1e: an explicit model change resets the profile =="
set_marker "$K1"
E="$(exp "$K1" general)"; expect "[API] ctx.agent.reload: marker $K3 → $K1, general = $E" general "$E"
new_session SID2 "$TAG-model"
sleep 1   # time for a (bogus) reset: the creation of a session does not publish session.model.selected
E="$(exp "$K1" general)"; expect "[EVENT] the creation of a session does not reset the profile — general = $E" general "$E"
{ read -r MODEL_REF; read -r BODY; } < <(api get /api/model | j pick-model 2>&1)   # the first model of the catalog
if [ -n "$BODY" ] && api post "/api/session/$SID2/model" "$BODY" >/dev/null; then
  pass "[API] POST /api/session/{id}/model — the session's model is explicitly changed to $MODEL_REF"
else
  fail "[API] POST /api/session/{id}/model — the session's model is explicitly changed" "code $?, the catalog model: '$MODEL_REF' ($SID2)"
fi
expect "[EVENT] session.model.selected → the profile is reset, general has no model" general ""
if wait_for 5 marker_gone; then pass "[EVENT] session.model.selected → the marker profile.json is deleted"
else fail "[EVENT] session.model.selected → the marker profile.json is deleted" "the file remains: '$(marker_key)'"; fi

# ---- Part 1f: a failed turn without an LLM ----
echo "== Part 1f: session.execution.failed → escalation (private server, no LLM: the provider is behind a proxy to a dead port) =="
DEAD="http://127.0.0.1:$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
standalone 150 fail env AGENT_PROFILES_ACTIVE=$K1 HTTPS_PROXY="$DEAD" https_proxy="$DEAD" NO_PROXY=127.0.0.1,localhost \
    opencode run --standalone --archived --print-logs --title "$TAG-fail" --agent build OK || echo "  (run returned $? — the turn fell, as intended)"
LOG="$T/fail/run.err"
if grep -a -q 'Profile "'"$K1"'" applied' "$LOG"; then pass "[RUNTIME] the standalone server: the plugin applied AGENT_PROFILES_ACTIVE=$K1"
else fail_log "[RUNTIME] the standalone server: the plugin applied AGENT_PROFILES_ACTIVE=$K1" "no '[agent-profiles] Profile \"$K1\" applied' line in stderr" "$LOG"; fi
if grep -a -q 'Escalation build to level 1: → .*\[execution.failed\]' "$LOG"; then pass "[EVENT] session.execution.failed → the build escalation to level 1"
else fail_log "[EVENT] session.execution.failed → the build escalation to level 1" "no 'Escalation build to level 1: → … [execution.failed]' line in stderr" "$LOG"; fi
collect_sessions "$LOG"

# ---- Part 1g: a new chat on the catalog default is switched to the profile row ----
echo "== Part 1g: a new chat on the catalog default is switched to the agent's profile row (private server, no LLM: a dead proxy) =="
set_marker "$K1"
E_GEN="$(exp "$K1" general)"
expect "[API] ctx.agent.reload: the marker → $K1, general = $E_GEN" general "$E_GEN"
E_BUILD="$(exp "$K1" build)"
DEF="${E_BUILD%%#*}"   # the catalog default follows the build row: provider/id without the variant
if wait_for 5 default_is "$DEF"; then pass "[API] ctx.model.transform: the catalog default is the $K1 build row — $DEF"
else fail "[API] ctx.model.transform: the catalog default is the $K1 build row — $DEF" "the default: '$(default_model)'"; fi
# The TUI passes the catalog default to a new chat of any agent; here it is the general agent, so the switch is visible
standalone 120 align env AGENT_PROFILES_ACTIVE=$K1 HTTPS_PROXY="$DEAD" https_proxy="$DEAD" NO_PROXY=127.0.0.1,localhost \
    opencode run --standalone --print-logs --title "$TAG-align" --agent general --model "$DEF" OK || echo "  (run returned $? — the turn fell, as intended)"
LOG="$T/align/run.err"
SID3="$(api get "/api/session?search=$TAG-align" | j sessions "$TAG-align" 2>/dev/null | head -1)"
[ -n "$SID3" ] && SIDS+=("$SID3")
if [ -n "$SID3" ] && wait_for 5 session_model_is "$SID3" "$E_GEN"; then
  pass "[BEHAVIOR] prompt admission: a new chat on the catalog default $DEF → the general profile row $E_GEN"
else
  fail_log "[BEHAVIOR] prompt admission: a new chat on the catalog default $DEF → the general profile row $E_GEN" \
    "the session '${SID3:-not found}' → $(show "${SID3:+$(session_model "$SID3")}")" "$LOG"
fi
if marker_is "$K1"; then pass "[EVENT] the alignment's own session.model.selected does not disable the profile — the marker stays $K1"
else fail "[EVENT] the alignment's own session.model.selected does not disable the profile — the marker stays $K1" "the marker: '$(marker_key)'"; fi

# ---- Part 1h: a model chosen explicitly is left alone ----
echo "== Part 1h: a model chosen explicitly is not replaced by the profile (private server, no LLM: a dead proxy) =="
FOREIGN="$(api get /api/model | j pick-foreign "$DEF" "$E_GEN" 2>&1)"   # the first catalog model that is neither the default nor the general row
if [ -n "$FOREIGN" ] && [ "${FOREIGN:0:1}" != "!" ]; then
  standalone 120 explicit env AGENT_PROFILES_ACTIVE=$K1 HTTPS_PROXY="$DEAD" https_proxy="$DEAD" NO_PROXY=127.0.0.1,localhost \
      opencode run --standalone --print-logs --title "$TAG-explicit" --agent general --model "$FOREIGN" OK || echo "  (run returned $? — the turn fell, as intended)"
  LOG="$T/explicit/run.err"
  SID4="$(api get "/api/session?search=$TAG-explicit" | j sessions "$TAG-explicit" 2>/dev/null | head -1)"
  [ -n "$SID4" ] && SIDS+=("$SID4")
  if [ -n "$SID4" ] && wait_for 5 session_model_is "$SID4" "$FOREIGN"; then
    pass "[BEHAVIOR] prompt admission: the chosen model $FOREIGN stays — the profile does not replace it"
  else
    fail_log "[BEHAVIOR] prompt admission: the chosen model $FOREIGN stays — the profile does not replace it" \
      "the session '${SID4:-not found}' → $(show "${SID4:+$(session_model "$SID4")}")" "$LOG"
  fi
else
  fail "[API] a catalog model other than $DEF and $E_GEN" "pick-foreign: $FOREIGN"
fi
if marker_is "$K1"; then pass "[EVENT] a chosen model publishes no session.model.selected — the marker stays $K1"
else fail "[EVENT] a chosen model publishes no session.model.selected — the marker stays $K1" "the marker: '$(marker_key)'"; fi

# ---- Part 1i: a manual switch to the profile's own model resets the profile ----
echo "== Part 1i: a model switched by hand to the profile's own one resets the profile (background service, no LLM) =="
SID5="$(api post /api/session "$(j session-body "$TAG-reset" general "$DEF")" | j session-id 2>/dev/null)"
[ -n "$SID5" ] && SIDS+=("$SID5")
if [ -n "$SID5" ]; then pass "[API] POST /api/session — a general session on $DEF"
else fail "[API] POST /api/session — a general session on $DEF" "code $?"; fi
if api post "/api/session/$SID5/model" "$(j ref-body "$E_GEN")" >/dev/null; then pass "[API] POST /api/session/{id}/model — by hand to the profile's own model $E_GEN"
else fail "[API] POST /api/session/{id}/model — by hand to the profile's own model $E_GEN" "code $?"; fi
expect "[EVENT] session.model.selected → the profile is reset, general has no model" general ""
if wait_for 5 marker_gone; then pass "[EVENT] session.model.selected → the marker profile.json is deleted"
else fail "[EVENT] session.model.selected → the marker profile.json is deleted" "the file remains: '$(marker_key)'"; fi

# ---- Part 2: escalation (LLM) ----
if [ "${AGENT_PROFILES_TEST_LLM:-0}" = "1" ]; then
  if [ "$(j escalate "$PROFILES" "$K1" general)" -gt 0 ]; then
    echo "== Part 2: two failed shells in a row → the general escalation → back to the base (LLM) =="
    PROMPT='Call the subagent tool with the agent general and the prompt: "Run strictly one command per step, waiting for each result, do not merge commands into one block: 1) run exit 1 2) run exit 1 again 3) run true 4) run true 5) write DONE". Wait for the subagent to finish and write READY.'
    standalone 600 llm env AGENT_PROFILES_DEBUG=1 AGENT_PROFILES_ACTIVE=$K1 \
        opencode run --standalone --archived --print-logs --title "$TAG-llm" --agent build "$PROMPT" || echo "  (run returned $?)"
    LOG="$T/llm/run.err"
    collect_sessions "$LOG"
    read -r NSHELL NSESS NZERO < <(j debug-tools "$LOG")
    if [ "$NSHELL" -gt 0 ]; then pass "[HOOK] tool.execute.after: tool === \"shell\" ($NSHELL events in the debug lines)"
    else fail "[HOOK] tool.execute.after: tool === \"shell\"" "no '[agent-profiles] debug: tool {\"tool\":\"shell\",…}' in stderr"; fi
    if [ "$NSESS" = "$NSHELL" ] && [ "$NSHELL" -gt 0 ]; then pass "[HOOK] tool.execute.after: every shell event has a sessionID"
    else fail "[HOOK] tool.execute.after: every shell event has a sessionID" "sessionID is on '$NSESS' of '$NSHELL' shell events"; fi
    if [ "$NZERO" -gt 0 ]; then pass "[HOOK] tool.execute.after: a non-zero exit code — in result.output.exitCode at status \"completed\" ($NZERO events)"
    else fail "[HOOK] tool.execute.after: a non-zero exit code — in result.output.exitCode at status \"completed\"" "no shell event with status completed and result.output.exitCode ≠ 0 (shell events: '$NSHELL')"; fi
    if grep -a -q 'Escalation general to level 1: → ' "$LOG"; then pass "[BEHAVIOR] escalation: two failed shells in a row"
    else fail_log "[BEHAVIOR] escalation: two failed shells in a row" "no 'Escalation general to level 1: → …' line in stderr" "$LOG"; fi
    if grep -a -q 'general: .*back to the base model' "$LOG"; then pass "[BEHAVIOR] de-escalation: back to the base"
    else fail_log "[BEHAVIOR] de-escalation: back to the base" "no 'general: …back to the base model' line in stderr" "$LOG"; fi
  else
    echo "  SKIP  [BEHAVIOR] part 2 (LLM): the first profile has no escalation for agent general"
  fi
else
  echo "  SKIP  [BEHAVIOR] part 2 (LLM): opt-in, set AGENT_PROFILES_TEST_LLM=1"
fi

echo "TOTAL: $N_PASS PASS, $N_FAIL FAIL"
exit $FAIL
