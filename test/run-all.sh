#!/usr/bin/env bash
# run-all.sh — runs all test layers of the opencode-agent-profiles repository.
# After an OpenCode update: `bash test/run-all.sh` (paths are resolved from the script location).
# Asserts are named after the contract they check — [RUNTIME] [API] [EVENT] [HOOK] [FS] [BEHAVIOR].
# The LLM part of the integration layer is opt-in: AGENT_PROFILES_TEST_LLM=1.
set -u
SUPPORTED_MAJOR=2   # the plugin targets the OpenCode V2 API, so any 2.x is supported; the asserts were derived on 2.4.1
TESTS="$(cd "$(dirname "$0")" && pwd)"   # the test/ directory of the repository
REPO="$(dirname "$TESTS")"
T="$(mktemp -d)" || exit 1
LOG="$T/layer.log"; trap 'rm -rf "$T"' EXIT
CODE=0; SUMMARY=()

VERSION="$(opencode --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
[ "${VERSION%%.*}" = "$SUPPORTED_MAJOR" ] || echo "WARNING: the plugin targets the OpenCode V2 API, installed ${VERSION:-unknown} — the asserts were derived on 2.4.1"
echo "opencode --version: $(opencode --version 2>&1 | head -1)"

layer() { # $1=layer $2…=the layer command: the output is streamed, the result — into the summary
  local name="$1" rc a b; shift
  echo; echo "======== $name: $* ========"
  "$@" 2>&1 | tee "$LOG"; rc="${PIPESTATUS[0]}"
  a="$(grep -c '^  PASS' "$LOG")"; b="$(grep -c '^  FAIL' "$LOG")"
  if [ "$a" -gt 0 ] || [ "$b" -gt 0 ]; then a="$a PASS / $b FAIL asserts"
  else a="node:test $(grep -E '^ℹ (pass|fail) ' "$LOG" | sed 's/^ℹ //' | tr '\n' ' ')"; fi
  if [ "$rc" -eq 0 ]; then SUMMARY+=("$name: PASS ($a)")
  else SUMMARY+=("$name: FAIL ($a, exit $rc)"); CODE=1; fi
}
layer_unit() { ( cd "$REPO" && npm test ); }
layer_integration() { AGENT_PROFILES_TEST_LLM="${AGENT_PROFILES_TEST_LLM:-0}" bash "$TESTS/integration/live.sh"; }

layer unit layer_unit
layer integration layer_integration

echo; echo "======== SUMMARY ========"
printf '%s\n' ${SUMMARY[@]+"${SUMMARY[@]}"}
exit $CODE
