#!/usr/bin/env bash
# A stand-in for `osascript -l JavaScript <script> ...` for tests of the
# skydive ext-tool. It plays the UI step (submit.js, probe, app.js) from files
# next to this script and, on a submit, writes the answer file the typed task
# names (<answers>/<tag>.part, then renamed to <tag>.txt), the way Skydive
# would. It never touches a real Skydive and there is no task store.
D="$(cd "$(dirname "$0")" && pwd)"
script="${3:-}"; mode="${4:-}"
printf '%s %s\n' "${script##*/}" "$mode" >> "$D/calls.log"
rd() { if [ -f "$D/$1" ]; then cat "$D/$1"; else printf '%s' "$2"; fi; }
# The .part path the request names.
part_of() { printf '%s' "$1" | grep -o 'into a new file [^ ]*\.part' | head -1 | sed 's/^into a new file //'; }
write_answer() {   # request
  local part
  part="$(part_of "$1")"
  [ -n "$part" ] || return 0
  printf '%s' "$part" > "$D/last_part"
  case "$(rd answer_mode now)" in
    now) printf '%s\n' "$(rd answer 383)" > "$part" && mv "$part" "${part%.part}.txt" ;;
    part_only) printf 'half' > "$part" ;;
    none) ;;
  esac
}
hang() { printf '%s\n' "$$" > "$D/hang.pid"; exec sleep 60; }
case "${script##*/}" in
  app.js) rd app_out '{"installed":true,"processes":1,"pid":4242}'; echo ;;
  submit.js)
    case "$mode" in
      probe) rd probe_out '{"mode":"probe","processes":1,"ui":{"ok":true},"composer":{"role":"AXTextArea","empty":true}}'; echo ;;
      clear-box)
        # $5 = the save file. clear_mode: empty | saved | refused | ax
        printf '%s\n' "$5" > "$D/last_save"
        case "$(rd clear_mode saved)" in
          empty) echo '{"ok":true,"cleared_units":0,"saved":null}' ;;
          saved) printf 'a draft' > "$5"; chmod 600 "$5"; printf '{"ok":true,"cleared_units":7,"how":"value","saved":"%s"}\n' "$5" ;;
          refused) echo '{"ok":false,"reason":"busy","detail":"Skydive is working"}' ;;
          ax) echo '{"ok":false,"reason":"accessibility_denied","detail":"osascript is not allowed assistive access.","text_left":false}' ;;
        esac ;;
      submit)
        request="$(cat)"
        printf '%s\n' "$request" > "$D/last_request"
        printf '%s %s\n' "${5:-}" "${6:-}" > "$D/last_submit_args"
        case "$(rd submit_mode submitted)" in
          submitted) write_answer "$request"; echo '{"ok":true,"state":"submitted"}' ;;
          refused) printf '{"ok":false,"reason":"%s","detail":"%s","text_left":%s,"tries":%s,"method":"%s"}\n' "$(rd refuse_reason busy)" "$(rd refuse_detail d)" "$(rd text_left false)" "$(rd tries '[{"reason":"x"}]')" "$(rd method value+keys)" ;;
          crash_after_record) write_answer "$request"; hang ;;
          crash_before_record) hang ;;
          uncertain) write_answer "$request"; echo '{"ok":null,"state":"uncertain","detail":"x"}' ;;
          garbage) echo 'Segmentation fault' ;;
          false_no_reason) echo '{"ok":false}' ;;
          false_uncertain) echo '{"ok":false,"state":"uncertain","reason":"x"}' ;;
        esac ;;
    esac ;;
esac
