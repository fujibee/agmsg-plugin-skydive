#!/usr/bin/env bats

# scripts/drivers/ext-tools/skydive/{handle,setup}. The UI step (osascript +
# submit.js) is replaced by tests/helpers/fake_skydive.sh, which writes the
# answer file the typed task names, as Skydive would. There is no task store:
# the adapter never opens Skydive's. Nothing touches a real Skydive.

HANDLE="$BATS_TEST_DIRNAME/../ext-tools/skydive/handle"
SETUP="$BATS_TEST_DIRNAME/../ext-tools/skydive/setup"

setup() {
  case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) skip "the skydive adapter is macOS only" ;; esac
  T="$BATS_TEST_TMPDIR"
  D="$T/fake"
  mkdir -p "$D" "$T/cfg"
  cp "$BATS_TEST_DIRNAME/helpers/fake_skydive.sh" "$D/osascript"
  export AGMSG_SKYDIVE_OSASCRIPT="$D/osascript"
  export AGMSG_SKYDIVE_WAIT_LIMIT="${WAIT_LIMIT:-10}"
  export AGMSG_SKYDIVE_MACOS_VERSION=26.1
  export AGMSG_SKYDIVE_PROCESS_CHAIN="/Applications/Terminal.app/Contents/MacOS/Terminal"
  CONFIG="$T/cfg/skydive-bot.conf"
  printf 'checked=2026-12-29\n' > "$CONFIG"
  LEDGER="$T/cfg/skydive-bot.skydive/ledger"
  ANSWERS="$T/cfg/skydive-bot.skydive/answers"
}

# ask <from> <body> [message_id]
ask() {
  local input
  input="$(jq -cn --arg f "$1" --arg b "$2" --arg m "${3:-m-1}" --arg cp "$CONFIG" \
    '{team: "t", from: $f, to: "skydive-bot", body: $b, message_id: $m, config_path: $cp}')"
  run bash "$HANDLE" <<<"$input"
}

# has <text>: $output contains <text> (a plain command, so it fails the test anywhere).
has() {
  case "$output" in *"$1"*) return 0 ;; esac
  printf 'expected to contain: %s\ngot: %s\n' "$1" "$output" >&2
  return 1
}

submits() { grep -c '^submit.js submit' "$D/calls.log" 2>/dev/null || true; }
ticket() { printf '%s' "$output" | grep -o 'SD[0-9]\{6\}' | head -1; }
tag_of_row() { sed -n 's/^tag=//p' "$LEDGER/$1"; }
# answer_row <message id> <text>: Skydive finishes that task later, the way it would.
answer_row() {
  local tag
  tag="$(tag_of_row "$1")"
  printf '%s\n' "$2" > "$ANSWERS/$tag.part" && mv "$ANSWERS/$tag.part" "$ANSWERS/$tag.txt"
}

start_hanging() {   # <body> <message_id>
  local input
  input="$(jq -cn --arg b "$1" --arg m "$2" --arg cp "$CONFIG" \
    '{team: "t", from: "alice", to: "skydive-bot", body: $b, message_id: $m, config_path: $cp}')"
  rm -f "$D/hang.pid"
  bash "$HANDLE" <<<"$input" > "$T/bg.out" 2>&1 &
  BG_PID=$!
  local i
  for i in $(seq 1 50); do
    [ -s "$D/hang.pid" ] && break
    sleep 0.2
  done
  [ -s "$D/hang.pid" ]
}
kill_hanging() {
  kill -9 "$(cat "$D/hang.pid")" 2>/dev/null || true
  kill -9 "$BG_PID" 2>/dev/null || true
  wait "$BG_PID" 2>/dev/null || true
}

@test "skydive handle: a finished task replies with the answer from the file, marked as the model's words" {
  ask alice "add 246 and 137" m-a
  [ "$status" -eq 0 ]
  has "skydive result (SD"
  has "383"
  has "model's own words"
  [ "$(submits)" -eq 1 ]
  grep -q 'add 246 and 137' "$D/last_request"
  grep -q "into a new file $ANSWERS/agmsg-[0-9a-f]*\.part" "$D/last_request"
}

@test "skydive handle: the typed task never mentions the task title, and no store is read" {
  ask alice "task" m-t
  ! grep -q 'task title' "$D/last_request"
  ! grep -rq 'sqlite3' "$BATS_TEST_DIRNAME/../ext-tools/skydive/"
  ! grep -rq 'com.openai.sky.dive/Tasks' "$BATS_TEST_DIRNAME/../ext-tools/skydive/"
}

@test "skydive handle: the answers folder is the member's own, 0700, and a link there is refused" {
  ask alice "task" m-perm
  [ "$(stat -c %a "$ANSWERS" 2>/dev/null || stat -f %Lp "$ANSWERS")" = "700" ]
  mkdir -p "$T/cfg2/skydive-z.skydive" "$T/elsewhere"
  chmod 755 "$T/elsewhere"
  ln -s "$T/elsewhere" "$T/cfg2/skydive-z.skydive/answers"
  printf 'checked=2026-12-29\n' > "$T/cfg2/skydive-z.conf"
  local input
  input="$(jq -cn --arg cp "$T/cfg2/skydive-z.conf" '{team: "t", from: "alice", to: "z", body: "task", message_id: "m-l", config_path: $cp}')"
  run bash "$HANDLE" <<<"$input"
  [ "$status" -ne 0 ]
  has "is a link; it is not used"
  [ "$(stat -c %a "$T/elsewhere" 2>/dev/null || stat -f %Lp "$T/elsewhere")" = "755" ]
}

@test "skydive handle: an answer that starts with FAIL is a stated failure" {
  printf 'FAIL app not found' > "$D/answer"
  ask alice "do a thing"
  has "skydive: failed (SD"
  has "app not found"
}

@test "skydive handle: no answer inside the wait: no answer yet, with the ticket ID; a begun answer is said" {
  printf 'none' > "$D/answer_mode"
  export AGMSG_SKYDIVE_WAIT_LIMIT=2
  ask alice "slow task" slow-1
  [ "$status" -eq 0 ]
  has "no answer yet. Ticket SD"
  has "'result SD"
  printf 'part_only' > "$D/answer_mode"
  ask alice "slow task two" slow-2
  has "began an answer but has not finished it"
  ! grep -q half <<<"$output"
}

@test "skydive handle: an answer is plain text only, control characters dropped, size capped" {
  printf 'ok\033[31m\rdone' > "$D/answer"
  ask alice "task" m-ctl
  has "ok[31mdone"
  case "$output" in *$'\033'*|*$'\r'*) false ;; esac
  head -c 70000 /dev/zero | tr '\0' 'y' > "$D/answer"
  ask alice "task big" m-big
  has "Only the first 65536 of"
}

@test "skydive handle: a linked answer file is not read and makes the answer unknown" {
  printf 'none' > "$D/answer_mode"
  export AGMSG_SKYDIVE_WAIT_LIMIT=2
  ask alice "task" m-lnk
  local id tag
  id="$(ticket)"; tag="$(tag_of_row m-lnk)"
  printf 'secret\n' > "$T/secret.txt"
  ln -s "$T/secret.txt" "$ANSWERS/$tag.txt"
  ask alice "result $id"
  has "not a plain file owned by this user"
  ! grep -q secret <<<"$output"
}

@test "skydive reader: a partial read of the answer file is never an answer" {
  printf 'whole answer\n' > "$T/whole.txt"
  mkdir -p "$T/ans"
  run bash -c '. "$1/../ext-tools/skydive/_lib.sh"; SD_ANSWER_DIR="$2"; cp "$3" "$2/agmsg-x.txt"; head() { printf partial; return 1; }; _sd_answer_once agmsg-x; printf "%s|%s" "$SD_STATUS" "$SD_TEXT"' _ "$BATS_TEST_DIRNAME" "$T/ans" "$T/whole.txt"
  [ "$output" = "problem|the answer file could not be read" ]
}

@test "skydive handle: a task that cannot be recorded first is never typed" {
  ask alice "first" m-first
  [ "$(submits)" -eq 1 ]
  # The ledger refuses new files (an ACL; chmod 700 does not lift it): the claim fails before the UI step.
  chmod +a "everyone deny add_file" "$LEDGER"
  ask alice "second" m-second
  chmod -a "everyone deny add_file" "$LEDGER"
  has "could not record the task before typing it"
  [ "$(submits)" -eq 1 ]
}

@test "skydive handle: the claim read-back accepts only our own row, whole" {
  local lib="$BATS_TEST_DIRNAME/../ext-tools/skydive/_lib.sh" f="$T/row"
  printf 'state=submitting\nid=SD1\ntag=agmsg-a\nfrom=alice\nrequest=do it\ntask=do it\n' > "$f"
  run bash -c '. "$1"; _sd_row_is "$2" submitting SD1 agmsg-a alice "do it" "do it"' _ "$lib" "$f"
  [ "$status" -eq 0 ]
  # another submitting row (a different tag and request) in its place
  printf 'state=submitting\nid=SD1\ntag=agmsg-b\nfrom=alice\nrequest=other\ntask=other\n' > "$f"
  run bash -c '. "$1"; _sd_row_is "$2" submitting SD1 agmsg-a alice "do it" "do it"' _ "$lib" "$f"
  [ "$status" -ne 0 ]
  # a row cut off right after the tag
  printf 'state=submitting\nid=SD1\ntag=agmsg-a\n' > "$f"
  run bash -c '. "$1"; _sd_row_is "$2" submitting SD1 agmsg-a alice "do it" "do it"' _ "$lib" "$f"
  [ "$status" -ne 0 ]
}

@test "skydive handle: a linked member folder is refused before anything is made or typed" {
  mkdir -p "$T/cfg3" "$T/elsewhere3"
  chmod 755 "$T/elsewhere3"
  ln -s "$T/elsewhere3" "$T/cfg3/skydive-w.skydive"
  printf 'checked=2026-12-29\n' > "$T/cfg3/skydive-w.conf"
  local input
  input="$(jq -cn --arg cp "$T/cfg3/skydive-w.conf" '{team: "t", from: "alice", to: "w", body: "task", message_id: "m-w", config_path: $cp}')"
  run bash "$HANDLE" <<<"$input"
  [ "$status" -ne 0 ]
  has "is a link; it is not used"
  [ ! -e "$T/elsewhere3/ledger" ]
  [ "$(stat -c %a "$T/elsewhere3" 2>/dev/null || stat -f %Lp "$T/elsewhere3")" = "755" ]
  [ ! -e "$D/calls.log" ]
}

@test "skydive handle: an ambiguous UI answer (ok false without a reason, or uncertain) is not known, never a plain refusal" {
  printf 'false_no_reason' > "$D/submit_mode"
  printf 'none' > "$D/answer_mode"
  ask alice "task" amb-1
  has "not known whether it reached Skydive"
  [ "${output#*not submitted}" = "$output" ]
  printf 'false_uncertain' > "$D/submit_mode"
  ask alice "task two" amb-2
  has "not known whether it reached Skydive"
  [ "${output#*not submitted}" = "$output" ]
  [ "$(submits)" -eq 2 ]
}

@test "skydive handle: each refusal by the UI step is a stated not-submitted and closes the row" {
  local r
  for r in closed twice busy draft accessibility_denied automation_denied no_composer; do
    printf 'refused' > "$D/submit_mode"
    printf '%s' "$r" > "$D/refuse_reason"
    ask alice "task $r" "m-$r"
    has "skydive: not submitted."
  done
  [ "$(submits)" -eq 7 ]
  ask alice "task busy" m-busy
  has "skydive: not submitted."
  [ "$(submits)" -eq 7 ]
}

@test "skydive handle: a state that stays unknown after the re-reads says which reading was missing, nothing typed" {
  printf 'refused' > "$D/submit_mode"
  printf 'state_unknown' > "$D/refuse_reason"
  printf 'cannot tell whether Skydive is idle after 5 s of re-reading (no Stop Skydive item in the Session menu)' > "$D/refuse_detail"
  ask alice "task" m-unk
  has "skydive: not submitted."
  has "nothing was typed"
  has "no Stop Skydive item in the Session menu"
}

@test "skydive handle: a missing input box says what was seen instead, nothing typed" {
  printf 'refused' > "$D/submit_mode"
  printf 'no_composer' > "$D/refuse_reason"
  printf 'the Instructions input was not found; seen: windows 0; text areas none; Session menu Stop Skydive (off), Show Composer (off); Show Composer disabled' > "$D/refuse_detail"
  ask alice "task" m-nc
  has "skydive: not submitted."
  has "nothing was typed"
  has "What was seen: windows 0; text areas none; Session menu Stop Skydive (off), Show Composer (off); Show Composer disabled."
  has "may be on another desktop or minimized"
  [ "$(submits)" -eq 1 ]
}

@test "skydive handle: a missing input box without a seen part still gives the plain reason" {
  printf 'refused' > "$D/submit_mode"
  printf 'no_composer' > "$D/refuse_reason"
  printf 'the Instructions input was not found' > "$D/refuse_detail"
  ask alice "task" m-nc2
  has "Skydive's input box was not found, so nothing was typed."
  [ "${output#*What was seen}" = "$output" ]
}

@test "skydive handle: a refusal after the text may be in the box says so" {
  printf 'refused' > "$D/submit_mode"
  printf 'value_mismatch' > "$D/refuse_reason"
  printf 'true' > "$D/text_left"
  ask alice "task"
  has "may still be in Skydive's input box"
  has "Return was not pressed"
}

@test "skydive handle: an uncertain UI step is followed through the answer file, never resubmitted" {
  printf 'uncertain' > "$D/submit_mode"
  ask alice "task"
  has "skydive result (SD"
  [ "$(submits)" -eq 1 ]
}

@test "skydive handle: a UI step with garbage output and no answer is not known, and a late answer is still picked up" {
  printf 'garbage' > "$D/submit_mode"
  ask alice "task" garb-1
  has "not known whether it reached Skydive (ticket SD"
  local id
  id="$(ticket)"
  ask alice "task" garb-1
  has "not known whether it reached Skydive"
  [ "$(submits)" -eq 1 ]
  answer_row garb-1 "late after all"
  ask alice "result $id"
  has "skydive result ($id):"
  has "late after all"
}

@test "skydive handle: a task that is not one clean line, or too long, is refused before anything runs" {
  ask alice $'line one\nline two'
  has "must be one line"
  ask alice ""
  has "task is empty"
  ask alice "$(printf 'x%.0s' $(seq 1 801))"
  has "at most 800 characters"
  [ ! -e "$D/calls.log" ]
}

@test "skydive handle: 'result ID' fetches a later answer with no UI step" {
  printf 'none' > "$D/answer_mode"
  export AGMSG_SKYDIVE_WAIT_LIMIT=2
  ask alice "slow task" later-1
  local id
  id="$(ticket)"
  answer_row later-1 42
  ask alice "result $id"
  has "skydive result ($id):"
  has "42"
  [ "$(submits)" -eq 1 ]
  ask alice "result SD999999"
  has "unknown ticket SD999999"
}

@test "skydive handle: the same message delivered twice is submitted once" {
  ask alice "add 246 and 137" same-id
  has "skydive result (SD"
  ask alice "add 246 and 137" same-id
  has "skydive result (SD"
  [ "$(submits)" -eq 1 ]
}

@test "skydive handle: one task at a time: a live lock is an immediate busy reply" {
  mkdir -p "$T/cfg/skydive-bot.skydive/lock"
  sleep 30 &
  local holder=$!
  printf '%s\n' "$holder" > "$T/cfg/skydive-bot.skydive/lock/pid"
  ask alice "task"
  kill "$holder" 2>/dev/null || true
  has "busy. Another task is being handled"
  [ ! -e "$D/calls.log" ]
}

@test "skydive handle: a lock left by a dead run does not block, and a lock with no pid is busy unless old" {
  mkdir -p "$T/cfg/skydive-bot.skydive/lock"
  printf '999999\n' > "$T/cfg/skydive-bot.skydive/lock/pid"
  ask alice "task" m-dead
  has "skydive result (SD"
  mkdir -p "$T/cfg/skydive-bot.skydive/lock"
  ask alice "task" m-nopid
  has "busy. Another task is being handled"
  touch -t 202001010000 "$T/cfg/skydive-bot.skydive/lock"
  ask alice "task" m-old
  has "skydive result (SD"
}

@test "skydive handle: killed during the UI step after the answer exists: the next reply lists it, and result fetches it" {
  printf 'crash_after_record' > "$D/submit_mode"
  printf 'first-answer' > "$D/answer"
  start_hanging "first task" kill1
  kill_hanging
  printf 'submitted' > "$D/submit_mode"
  printf '383' > "$D/answer"
  ask alice "second task" msg-2
  has "skydive result (SD"
  has "earlier message kill1: answered, ticket SD"
  [ "$(submits)" -eq 2 ]
  local id
  id="$(printf '%s' "$output" | grep -o 'earlier message kill1: answered, ticket SD[0-9]*' | grep -o 'SD[0-9]*')"
  ask alice "result $id"
  has "skydive result ($id):"
  has "first-answer"
  ask alice "pending"
  [ "$output" = "skydive: no open messages from you." ]
}

@test "skydive handle: killed before any answer exists: stated not known on the next reply, never resubmitted" {
  printf 'crash_before_record' > "$D/submit_mode"
  start_hanging "first task" none1
  kill_hanging
  printf 'submitted' > "$D/submit_mode"
  ask alice "second task" msg-2
  has "earlier message none1: not known whether it reached Skydive"
  [ "$(submits)" -eq 2 ]
}

@test "skydive handle: pending lists only the asking sender's own open messages" {
  printf 'none' > "$D/answer_mode"
  export AGMSG_SKYDIVE_WAIT_LIMIT=2
  ask alice "slow task" own-1
  ask alice "pending"
  has "earlier message own-1: no answer yet, ticket SD"
  ask bob "pending"
  [ "$output" = "skydive: no open messages from you." ]
}

@test "skydive handle: closed rows older than 30 days are pruned; an open row older than 7 days is closed as unknown, once" {
  mkdir -p "$LEDGER"
  printf 'state=submitted\nid=SD111111\nfrom=alice\nanswered=1\ntask=old\n' > "$LEDGER/old-closed"
  printf 'state=submitted\nid=SD222222\nfrom=alice\nanswered=0\ntask=old\n' > "$LEDGER/stuck"
  touch -t 202001010000 "$LEDGER/old-closed" "$LEDGER/stuck"
  ask alice "a task" fresh-1
  [ ! -e "$LEDGER/old-closed" ]
  has "earlier message stuck: open for more than 7 days, closed as unknown (ticket SD222222)"
  ask alice "a task" fresh-2
  [ "${output#*stuck}" = "$output" ]
}

@test "skydive handle: an answer that appears while waiting is picked up" {
  printf 'none' > "$D/answer_mode"
  export AGMSG_SKYDIVE_WAIT_LIMIT=8
  ( for i in $(seq 1 20); do [ -s "$LEDGER/late-1" ] && grep -q '^tag=' "$LEDGER/late-1" && break; sleep 0.2; done
    sleep 1; answer_row late-1 late ) &
  ask alice "task" late-1
  wait
  has "skydive result (SD"
  has "late"
}

# ---- setup ------------------------------------------------------------------

@test "skydive setup: status reports what is missing; save refuses until both checks pass" {
  local c="$T/new/skydive-x.conf"
  run bash "$SETUP" status "$c"
  [ "$(jq -r '.missing[0]' <<<"$output")" = "checked" ]
  printf '%s\n' '{"mode":"probe","processes":1,"ui":{"reason":"accessibility_denied","detail":"-25211"}}' > "$D/probe_out"
  run bash "$SETUP" save "$c"
  [ "$status" -ne 0 ]
  [ ! -e "$c" ]
  rm "$D/probe_out"
  run bash "$SETUP" save "$c"
  [ "$status" -eq 0 ]
  grep -q '^checked=' "$c"
  [ "$(stat -c %a "$c" 2>/dev/null || stat -f %Lp "$c")" = "600" ]
  run bash "$SETUP" status "$c"
  [ "$(jq -c '.missing' <<<"$output")" = "[]" ]
}

@test "skydive setup: check app names each thing that is wrong" {
  run bash "$SETUP" check app
  [ "$status" -eq 0 ]
  [ "$(jq -r .ok <<<"$output")" = "true" ]
  AGMSG_SKYDIVE_MACOS_VERSION=15.4 run bash "$SETUP" check app
  [ "$status" -ne 0 ]
  has "needs macOS 26"
  printf '%s\n' '{"installed":true,"processes":2,"pid":null}' > "$D/app_out"
  run bash "$SETUP" check app
  has "exactly once"
  printf '%s\n' '{"installed":false,"processes":0,"pid":null}' > "$D/app_out"
  run bash "$SETUP" check app
  has "not installed"
  rm "$D/app_out"
}

@test "skydive setup: check accessibility names the host app and the reason when denied" {
  run bash "$SETUP" check accessibility
  [ "$status" -eq 0 ]
  [ "$(jq -r .ok <<<"$output")" = "true" ]
  [ "$(jq 'has("host_app")' <<<"$output")" = "true" ]
  printf '%s\n' '{"mode":"probe","processes":1,"ui":{"reason":"automation_denied","detail":"-1743"}}' > "$D/probe_out"
  run bash "$SETUP" check accessibility
  [ "$status" -ne 0 ]
  [ "$(jq -r .reason <<<"$output")" = "automation_denied" ]
}

@test "skydive setup: test runs one real task through the same path and shows the answer" {
  run bash "$SETUP" test "$CONFIG"
  [ "$status" -eq 0 ]
  [ "$(jq -r .ok <<<"$output")" = "true" ]
  [ "$(jq -r .reply <<<"$output" | head -1 | cut -c1-15)" = "skydive result " ]
  grep -q 'Answer with exactly the word ready' "$D/last_request"
}

@test "skydive setup: check accessibility says plainly that a session under ssh cannot hold the permission" {
  AGMSG_SKYDIVE_PROCESS_CHAIN=$'/usr/local/bin/herdr\n/usr/sbin/sshd-session\n/sbin/launchd' run bash "$SETUP" check accessibility
  [ "$status" -ne 0 ]
  [ "$(jq -r .reason <<<"$output")" = "ssh_session" ]
  has "cannot be driven from this session"
  AGMSG_SKYDIVE_PROCESS_CHAIN=$'/usr/local/bin/herdr\n/sbin/launchd' run bash "$SETUP" check accessibility
  [ "$(jq -r .reason <<<"$output")" = "no_host_app" ]
  [ "$(jq -r .ok <<<"$output")" = "false" ]
  run bash "$SETUP" save "$T/new/skydive-y.conf"
  [ "$status" -eq 0 ]
}

@test "skydive handle: Return posted but not taken is never a plain not-submitted: may not have been submitted, not resubmitted" {
  printf 'refused' > "$D/submit_mode"
  printf 'return_not_taken' > "$D/refuse_reason"
  printf 'true' > "$D/text_left"
  ask alice "task" rnt-1
  has "may not have been submitted (ticket SD"
  has "may be left in the input box"
  [ "${output#*skydive: not submitted}" = "$output" ]
  ask alice "task" rnt-1
  has "not known whether it reached Skydive (ticket SD"
  [ "$(submits)" -eq 1 ]
}

@test "skydive handle: an input box that cannot be read reliably, or a line break, or a draft is refused in plain words" {
  printf 'refused' > "$D/submit_mode"
  printf 'box_unclear' > "$D/refuse_reason"
  ask alice "task one" m-unclear
  has "could not be read reliably"
  has "nothing was typed"
  printf 'multiline' > "$D/refuse_reason"
  ask alice "task two" m-multi
  has "must be one line"
  printf 'draft' > "$D/refuse_reason"
  ask alice "task three" m-draft
  has "A draft is sitting in Skydive's input box"
  has "Send 'clear' to clear it"
}

@test "skydive handle: the UI step gets the own-rest file and a budget under the hard limit; retries are counted in the reply" {
  WAIT_LIMIT=100 AGMSG_SKYDIVE_WAIT_LIMIT=100
  export AGMSG_SKYDIVE_WAIT_LIMIT
  ask alice "task" m-args
  read -r own budget < "$D/last_submit_args"
  [ "$own" = "$T/cfg/skydive-bot.skydive/own_rest" ]
  [ "$budget" -ge 5 ] && [ "$budget" -le 80 ]
  printf 'refused' > "$D/submit_mode"
  printf 'focus_lost' > "$D/refuse_reason"
  printf '[{"reason":"focus_lost"},{"reason":"focus_lost"},{"reason":"focus_lost"}]' > "$D/tries"
  ask alice "task" m-tries
  has "lost the keyboard focus"
  has "(Tried 3 times.)"
  has "(Last way tried: value+keys.)"
  [ "${output#*may still be in Skydive}" = "$output" ]
  printf 'true' > "$D/text_left"
  ask alice "task" m-left
  has "The next task clears it by itself if it is still exactly that text"
}

@test "skydive handle: clear saves the text to a private file first and names it, never the text" {
  printf 'saved' > "$D/clear_mode"
  ask alice "clear" m-clear-1
  has "cleared the input box (7 characters)"
  save="$(cat "$D/last_save")"
  case "$save" in "$T/cfg/skydive-bot.skydive/cleared/draft-"*.txt) ;; *) echo "bad path $save"; false ;; esac
  has "$save"
  [ "${output#*a draft}" = "$output" ]
  [ "$(stat -f '%Lp' "${save%/*}")" = 700 ]
  [ "$(stat -f '%Lp' "$save")" = 600 ]
  [ "$(submits)" -eq 0 ]
  printf 'empty' > "$D/clear_mode"
  ask alice "clear" m-clear-2
  has "already empty"
  printf 'refused' > "$D/clear_mode"
  ask alice "clear" m-clear-3
  has "was not touched"
  has "working on something"
}

@test "skydive handle: a sender without Accessibility is told so, and nothing is touched" {
  printf 'ax' > "$D/clear_mode"
  ask alice "clear" m-clear-ax
  has "was not touched"
  has "the app this message was sent from"
  [ ! -e "$(cat "$D/last_save")" ]
  printf 'refused' > "$D/submit_mode"
  printf 'accessibility_denied' > "$D/refuse_reason"
  ask alice "Answer with the word ok" m-ax-task
  has "not submitted"
  has "the app this message was sent from"
}

@test "skydive submit.js: an uncaught error still answers with JSON (here: no Accessibility in this shell)" {
  [ "$(uname -s)" = Darwin ] || skip "osascript is macOS only"
  # Only where this process has no Accessibility: the error then comes before any action.
  run /usr/bin/osascript -l JavaScript -e 'Application("System Events").processes[0].uiElements.length'
  case "$output" in *-25211*) ;; *) skip "not provably without Accessibility; the real script could act on Skydive" ;; esac
  run /usr/bin/osascript -l JavaScript "$BATS_TEST_DIRNAME/../ext-tools/skydive/submit.js" clear-box "$T/never-written.txt"
  [ "$status" -eq 0 ]
  has '"reason":"accessibility_denied"'
  [ ! -e "$T/never-written.txt" ]
}

@test "skydive submit.js: the decisions that need no Skydive (send button, press outcome, own text, record match, retry list)" {
  [ "$(uname -s)" = Darwin ] || skip "osascript is macOS only"
  run /usr/bin/osascript -l JavaScript "$BATS_TEST_DIRNAME/../ext-tools/skydive/submit.js" selftest
  [ "$status" -eq 0 ]
  [ "$output" = '{"ok":true,"fails":[]}' ]
}

@test "skydive handle: clear drops the own-rest record" {
  printf 'x' > "$T/cfg/skydive-bot.skydive/own_rest" 2>/dev/null || { mkdir -p "$T/cfg/skydive-bot.skydive"; chmod 700 "$T/cfg/skydive-bot.skydive"; printf 'x' > "$T/cfg/skydive-bot.skydive/own_rest"; }
  printf 'saved' > "$D/clear_mode"
  ask alice "clear" m-clear-rec
  has "cleared the input box"
  [ ! -e "$T/cfg/skydive-bot.skydive/own_rest" ]
}

@test "skydive handle: clear while a task is being handled does not touch the box" {
  mkdir -p "$T/cfg/skydive-bot.skydive/lock"
  ask alice "clear" m-clear-busy
  has "busy. A task is being handled; the input box was not touched"
  [ -z "$(grep 'clear-box' "$D/calls.log" 2>/dev/null)" ]
}
