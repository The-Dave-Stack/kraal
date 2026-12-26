#!/usr/bin/env bash
# Self-contained checks in a temporary HOME. Usage: ./test.sh   (exit 0 = all passed)
set -uo pipefail
src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export HOME="$T/home" HC_TERMINAL_ID=t9; unset XDG_STATE_HOME XDG_CONFIG_HOME
mkdir -p "$HOME/.config/kraal/telemetry" "$T/bin" "$T/nojq"
cp "$(command -v bash)" "$T/bin/agy"; cp "$(command -v bash)" "$T/bin/claude"
for c in bash cat dirname date mkdir mv rm; do ln -s "$(command -v $c)" "$T/nojq/$c"; done
SL="$src/kraal-telemetry-statusline"; F="$HOME/.local/state/kraal/telemetry/agents/t9.json"
chain="$HOME/.config/kraal/telemetry/chain.agy"; fails=0
ok() { if [ "$2" = "$3" ]; then echo "ok    $1"; else echo "FAIL  $1: got [$2] want [$3]"; fails=$((fails+1)); fi; }
wait_file() { for _ in $(seq 60); do [ -s "$F" ] && return; sleep 0.05; done; }
# Runs the status line two shells below a process named like the engine, as in real life.
run() { "$T/bin/$1" -c 'echo $$ > "$2"; bash -c "\"$1\" $3; exit \$?"; r=$?; [ -z "$4" ] || sleep "$4"; exit $r' _ "$SL" "$T/pid" "$1" "${2:-}"; }
AGY='{"model":{"display_name":"M"},"email":"someone@example.com","conversation_id":"abcdef12-3456","cwd":"/home/someone/x","agent_state":"working","context_window":{"context_window_size":1000,"total_input_tokens":250,"used_percentage":25},"quota":{"gemini-5h":{"remaining_fraction":0.9,"reset_time":"2026-12-26T20:00:00.5Z"}}}'
CLA='{"model":{"display_name":"C"},"session_id":"99999999-aaaa","context_window":{"context_window_size":1000,"total_input_tokens":200,"used_percentage":50},"rate_limits":{"five_hour":{"used_percentage":7,"resets_at":1798309322}}}'

ok "own line" "$(printf '%s' "$AGY" | run agy)" "M · ctx 25%"
wait_file
ok "agy, point = window: unknown" "$(jq -c '[.windowPercent,.compactPercent,.usedTokens,.windowTokens]' "$F")" '[25,null,250,1000]'
ok "pid is the agent" "$(jq .pid "$F")" "$(cat "$T/pid")"
ok "start ticks present" "$(jq '.pidStartTicks > 0' "$F")" true
ok "session, quota" "$(jq -c '[.sessionId,.quota["5h"].usedPercent,.quota["5h"].resetsAt]' "$F")" '["abcdef12-3456",10,"2026-12-26T20:00:00Z"]'
ok "no email, no path" "$(grep -cE 'someone|@|/home' "$F")" 0
ok "mode 600" "$(stat -c %a "$F")" 600
rm -f "$F"; printf '%s' "${AGY/\"used_percentage\":25/\"used_percentage\":50}" | run agy >/dev/null; wait_file
ok "agy, percentage of the compaction point" "$(jq -c '[.windowPercent,.compactPercent,.compactAtTokens]' "$F")" '[25,50,500]'
rm -f "$F"; printf '%s' "$CLA" | run claude >/dev/null; wait_file
ok "claude percentages" "$(jq -c '[.windowPercent,.compactPercent,.compactAtTokens,.sessionId,.quota["5h"].usedPercent]' "$F")" '[20,50,400,"99999999-aaaa",7]'

ZERO='{"session_id":"99999999-aaaa","context_window":{"context_window_size":1000,"total_input_tokens":0,"used_percentage":0}}'
for e in claude agy; do
  rm -f "$F"; printf '%s' "$ZERO" | run $e >/dev/null; wait_file
  ok "$e: 0 tokens is not measured" "$(jq -c '[.usedTokens,.windowPercent,.compactPercent,.windowTokens]' "$F")" '[null,null,null,1000]'
done

rm -f "$F"; printf '%s' "${CLA/\"used_percentage\":50/\"used_percentage\":20}" | run claude >/dev/null; wait_file
ok "claude, point = window: unknown" "$(jq -c '[.windowPercent,.compactPercent,.compactAtTokens]' "$F")" '[20,null,null]'
printf 'cat > "%s"\n' "$T/got" > "$chain"; printf 'a\nb\n\n\n' > "$T/sent"
"$SL" agy < "$T/sent"; ok "chain gets identical input" "$(cmp "$T/sent" "$T/got" && echo same)" same

for code in 0 7; do
  printf 'printf "prev:"; wc -c; exit %s\n' "$code" > "$chain"
  want="prev:${#AGY}"
  got="$(printf '%s' "$AGY" | run agy | tr -d ' ')"; ok "chain output, exit $code" "$got" "$want"
  printf '%s' "$AGY" | run agy >/dev/null; ok "chain exit $code" "$?" "$code"
  printf 'cat >/dev/null; echo prev; exit %s\n' "$code" > "$chain"
  got="$(printf '%s' "$AGY" | PATH="$T/nojq" "$SL" agy)"; r=$?; ok "chain without jq, exit $code" "$got/$r" "prev/$code"
  got="$(printf 'not json' | "$SL" agy)"; r=$?; ok "chain with broken input, exit $code" "$got/$r" "prev/$code"
done
mkdir "$T/alone"; cp "$SL" "$T/alone/"
got="$(printf '%s' "$AGY" | "$T/alone/kraal-telemetry-statusline" agy)"; r=$?; ok "chain with the collector missing" "$got/$r" "prev/7"
sleep 0.3; rm -f "$F"
printf '%s' "$AGY" | HC_TERMINAL_ID='../x' "$SL" agy >/dev/null; printf 'not json' | "$SL" agy >/dev/null; sleep 0.4
ok "bad terminal id / bad input write nothing" "$(ls "$HOME/.local/state/kraal/telemetry/agents" | wc -l)" 0
echo "$SL agy" > "$chain"; ok "never chains itself" "$(printf '%s' "$AGY" | timeout 5 "$SL" agy)" "M · ctx 25%"
[ "$fails" = 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
