# shellcheck shell=bash
# Helpers for the skydive ext-tool. Bash 3.2 compatible. No outside CLI: the
# UI step is submit.js (osascript -l JavaScript); the answer is a file Skydive
# itself writes where the task asks. Skydive's own task store is never opened.
# The osascript binary can be pointed elsewhere by environment only for tests.

SKYDIVE_BUNDLE="com.openai.sky.dive"
# Limits on a task. One place, so a real probe can show whether Skydive's input
# box takes line breaks and longer text, and these can be relaxed then.
SKYDIVE_MAX_TASK_CHARS=800
SKYDIVE_ONE_LINE=1
# The adapter's own limit for a whole message (below tool.conf's timeout).
SKYDIVE_WAIT_LIMIT="${AGMSG_SKYDIVE_WAIT_LIMIT:-100}"   # the env override is for tests only
case "$SKYDIVE_WAIT_LIMIT" in ''|*[!0-9]*) SKYDIVE_WAIT_LIMIT=100 ;; esac
[ "$SKYDIVE_WAIT_LIMIT" -le 120 ] || SKYDIVE_WAIT_LIMIT=120

US=$'\037'

_sd_osascript() { printf '%s' "${AGMSG_SKYDIVE_OSASCRIPT:-/usr/bin/osascript}"; }

# A line with every control character turned into a space.
_sd_one_line() { printf '%s' "$1" | tr '\000-\037\177' ' '; }

# Write <file> durably: temp file in the same directory, then rename.
_sd_write_atomic() {   # <file> <content>
  local file="$1" tmp
  tmp="${file}.tmp.$$"
  printf '%s\n' "$2" > "$tmp" && mv -f "$tmp" "$file"
}

# A folder of this member's: never a link (dangling links included); a missing one is
# created on its own (no -p, so nothing is made through a link above it); an existing one
# must be a folder owned by this user; then it is set to 0700. Prints a reason on failure.
_sd_own_dir() {   # <path>
  if [ -L "$1" ]; then printf '%s is a link; it is not used' "$1"; return 1; fi
  if [ ! -e "$1" ]; then mkdir -m 700 "$1" 2>/dev/null || { printf 'cannot create %s' "$1"; return 1; }; fi
  if [ -L "$1" ] || [ ! -d "$1" ] || [ ! -O "$1" ]; then printf '%s is not a folder owned by this user' "$1"; return 1; fi
  chmod 700 "$1" 2>/dev/null || { printf 'cannot set %s to the user only' "$1"; return 1; }
}

# ---- the ledger row (one file per message) --------------------------------
# In memory as r_* globals; _sd_row_load reads with builtins (no process start).
_sd_row_clear() {
  r_state=""; r_id=""; r_tag=""; r_before=0; r_request=""; r_task=""; r_from=""
  r_answered=0; r_reason=""; r_task_row=""; r_submission=""; r_db=""
}
_sd_row_load() {   # <file>
  local line
  _sd_row_clear
  [ -f "$1" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      state=*) r_state="${line#*=}" ;;
      id=*) r_id="${line#*=}" ;;
      tag=*) r_tag="${line#*=}" ;;
      before=*) r_before="${line#*=}" ;;
      request=*) r_request="${line#*=}" ;;
      task=*) r_task="${line#*=}" ;;
      from=*) r_from="${line#*=}" ;;
      answered=*) r_answered="${line#*=}" ;;
      reason=*) r_reason="${line#*=}" ;;
      task_row=*) r_task_row="${line#*=}" ;;
      submission=*) r_submission="${line#*=}" ;;
      db=*) r_db="${line#*=}" ;;
    esac
  done < "$1"
  return 0
}
# _sd_row_is <file> <state> <id> <tag> <from> <request> <task>: the row on disk reads back with
# exactly these values (a swapped, truncated or rewritten row does not). Leaves the r_* fields loaded.
_sd_row_is() {
  _sd_row_load "$1" || return 1
  [ "$r_state" = "$2" ] && [ "$r_id" = "$3" ] && [ "$r_tag" = "$4" ] && [ "$r_from" = "$5" ] &&
    [ "$r_request" = "$6" ] && [ "$r_task" = "$7" ] && [ -n "$4" ] && [ -n "$6" ]
}

_sd_row_save() {   # <file>   (durable: temp + rename)
  _sd_write_atomic "$1" "state=$r_state
id=$r_id
tag=$r_tag
before=$r_before
from=$r_from
answered=$r_answered
reason=$r_reason
task_row=$r_task_row
submission=$r_submission
db=$r_db
request=$r_request
task=$r_task"
}

# ---- ids, tag, request wording (our own) ---------------------------------
_sd_new_tag() {
  printf 'agmsg-%04x%04x%04x%04x' "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM"
}
_sd_new_id() {
  printf 'SD%06d' $(( (RANDOM * 32768 + RANDOM) % 900000 + 100000 ))
}
# The text typed into Skydive: the task, then how to hand the answer back
# (a file in this member's answers folder, named by the tag).
_sd_request_text() {   # <task> <tag>   (uses SD_ANSWER_DIR)
  printf '%s' "$1 When you are done, write your answer as plain text into a new file $SD_ANSWER_DIR/$2.part, then rename that file to $2.txt in the same folder. If you cannot finish, write FAIL and the reason there instead. Do not create, open or change any other file for this."
}

# ---- timing helper ---------------------------------------------------------
# Run a command with a time limit, output in <out_file>. Returns the command's
# exit code, or 124 when the limit ran out (the command, this function's own
# child, is then stopped by PID). One watchdog sleep per call, not a polling
# loop. Optional stdin from <in_file>.
_sd_run_limited() {   # <seconds> <out_file> <in_file|-> <cmd> [args...]
  local limit="$1" out="$2" in="$3" pid wd rc
  shift 3
  if [ "$in" = "-" ]; then "$@" > "$out" 2>/dev/null </dev/null &
  else "$@" > "$out" 2>/dev/null <"$in" &
  fi
  pid=$!
  (
    trap 'kill "$sp" 2>/dev/null; exit 0' TERM
    sleep "$limit" &
    sp=$!
    wait "$sp"
    kill "$pid" 2>/dev/null
  ) >/dev/null 2>&1 &
  wd=$!
  wait "$pid"
  rc=$?
  kill "$wd" 2>/dev/null
  wait "$wd" 2>/dev/null
  [ "$rc" = 143 ] && rc=124
  return "$rc"
}

# ---- the answer, handed over by Skydive itself ------------------------------
# Skydive's own task store is never opened. The typed task asks Skydive to write
# its answer into <answers>/<tag>.part and rename it to <tag>.txt; the rename is
# the done signal. The answers folder is this member's own (mode 0700), next to
# its ledger. The file is read as plain text only, at most
# SKYDIVE_ANSWER_MAX_BYTES, control characters other than tab and line break
# removed, and is never run.
SKYDIVE_ANSWER_MAX_BYTES=65536

# Sets SD_STATUS (result | failed | pending | problem) and SD_TEXT for <tag> in
# the folder SD_ANSWER_DIR. A plain file test per call; reads only when present.
_sd_answer_once() {   # <tag>
  local f="$SD_ANSWER_DIR/$1.txt" size body
  SD_STATUS=pending; SD_TEXT=""
  [ -n "$1" ] && [ -e "$f" ] || return 0
  if [ ! -f "$f" ] || [ -L "$f" ] || [ ! -O "$f" ]; then
    SD_STATUS=problem; SD_TEXT="the answer file is not a plain file owned by this user, so it was not read"
    return 0
  fi
  local raw
  size="$(wc -c < "$f")" || { SD_STATUS=problem; SD_TEXT="the answer file could not be read"; return 0; }
  size="${size//[[:space:]]/}"
  case "$size" in ''|*[!0-9]*) SD_STATUS=problem; SD_TEXT="the answer file could not be read"; return 0 ;; esac
  # Sentinels print only when head and the filter themselves succeed: a partial read is never an answer.
  raw="$(head -c "$SKYDIVE_ANSWER_MAX_BYTES" "$f" && printf x)" || { SD_STATUS=problem; SD_TEXT="the answer file could not be read"; return 0; }
  case "$raw" in *x) raw="${raw%x}" ;; *) SD_STATUS=problem; SD_TEXT="the answer file could not be read"; return 0 ;; esac
  body="$(printf '%s' "$raw" | LC_ALL=C tr -d '\000-\010\013-\037\177' && printf x)" || { SD_STATUS=problem; SD_TEXT="the answer file could not be filtered"; return 0; }
  case "$body" in *x) body="${body%x}" ;; *) SD_STATUS=problem; SD_TEXT="the answer file could not be filtered"; return 0 ;; esac
  body="${body#"${body%%[![:space:]]*}"}"; body="${body%"${body##*[![:space:]]}"}"
  if [ "${size:-0}" -gt "$SKYDIVE_ANSWER_MAX_BYTES" ]; then
    body="$body
(Only the first $SKYDIVE_ANSWER_MAX_BYTES of $size bytes are shown.)"
  fi
  case "$body" in
    FAIL|FAIL[[:space:]]*) SD_STATUS=failed; SD_TEXT="${body#FAIL}"; SD_TEXT="${SD_TEXT#"${SD_TEXT%%[![:space:]]*}"}" ;;
    *) SD_STATUS=result; SD_TEXT="$body" ;;
  esac
}

# Waits up to <seconds> for <tag>'s answer file, one file test every 2 s.
_sd_wait_answer() {   # <tag> <seconds>
  local end=$((SECONDS + $2))
  while :; do
    _sd_answer_once "$1"
    [ "$SD_STATUS" = pending ] || return 0
    [ "$SECONDS" -lt "$end" ] || return 0
    sleep 2
  done
}
