// submit.js -- the one UI step of the skydive ext-tool, run as
//   osascript -l JavaScript submit.js probe
//   osascript -l JavaScript submit.js list
//   osascript -l JavaScript submit.js submit [own-rest-file [budget-s]]   (request text on stdin)
//   osascript -l JavaScript submit.js clear-box <save-file>
//   osascript -l JavaScript submit.js type-test [--newline|--shift-return]   (text on stdin)
//   osascript -l JavaScript submit.js value-set | value-clear
//
// It talks to the Skydive app (bundle com.openai.sky.dive) through System
// Events (Accessibility) and posts key events to Skydive's own process with
// CGEventPostToPid, so Skydive stays in the background and focus is not
// stolen. Nothing is compiled or installed. It prints exactly one JSON line.
//
// probe       reads only: process count and pid, whether UI queries work (and
//             the error if not), the Session menu items with their enabled
//             flags, whether a "Working" element exists, the composer (role,
//             description, empty or not, focused), timings.
// list        reads only: the elements of Skydive's windows (role, subrole,
//             description, title only for buttons, enabled, focused, action
//             names, and for text areas only empty-or-not, the length and
//             whether AXValue is settable). It never prints text content.
// submit      see "submit: put the task in" below: value set + send button first (no
//             keyboard focus), then value + two keys after a quiet moment, then typing;
//             own text cleared and retried within the budget. The older description
//             that follows is the typing way, still used as the last one:
//             the full check chain, then: remember the frontmost app; set
//             AXFocused on the composer and wait up to 0.5 s until it reads
//             true (else refuse); type the request as Unicode key events (16
//             UTF-16 units per event, 25 ms apart) to Skydive's pid, checking
//             before each chunk that the front app and the composer focus are
//             unchanged; read the box back and compare exactly; wait until
//             Skydive reads idle twice in a row (0.5 s apart, up to 10 s; else
//             refuse, naming the last state) and read the box back again;
//             re-check front and focus; post Return once; claim "submitted"
//             only after Return is seen to take.
// type-test   types text (from stdin) the same way, NO Return, reads it back
//             (only lengths and the line-break count are printed) and leaves
//             it in the box. --newline: a newline inside the Unicode string.
//             --shift-return: the text is split at its first newline and
//             Shift+Return is posted between the parts.
// clear-exact clears the box (Delete, no modifier, once per character) only
//             if it holds exactly the text given on stdin.
// value-set / value-clear   set AXValue to a fixed harmless word while the
//             composer has focus (and read it back), and set it back to empty.
//             For a person to look at the screen in between.
//
// Phases: before anything is typed a refusal means nothing was typed; once
// typing has begun and before Return a refusal means the text may be left in
// the box (text_left true); once Return has started nothing is ever reported
// as a refusal: an error then is {ok: null, state: "uncertain"}, which the
// adapter treats as "may have been submitted".
//
// Refusal codes: closed, twice, accessibility_denied, automation_denied,
// ui_error, busy, state_unknown, draft, no_composer, no_request,
// multiline, box_unclear, focus_not_taken, front_changed, focus_lost, value_mismatch, became_busy,
// return_not_taken, person_busy (submit); not_saved, changed, not_cleared (clear-box).
// Other result: uncertain.
//
// The 16-units-per-event chunking and the 25 ms pause follow the approach of
// the MIT-licensed project Wangnov/skydive-cli (skydive.swift), whose notice:
//   MIT License. Copyright (c) Wangnov. Permission is hereby granted, free of
//   charge, to any person obtaining a copy of this software and associated
//   documentation files, to deal in the Software without restriction,
//   including without limitation the rights to use, copy, modify, merge,
//   publish, distribute, sublicense, and/or sell copies of the Software,
//   subject to the above copyright notice and this permission notice being
//   included in all copies or substantial portions of the Software. THE
//   SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.
// (Only the chunk size and pause are taken over; the code is our own.)

ObjC.import('Foundation');
ObjC.import('CoreGraphics');

var BUNDLE = 'com.openai.sky.dive';

function emit(obj) { return JSON.stringify(obj); }

function readStdin() {
  var data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  var s = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
  return s.isNil() ? '' : ObjC.unwrap(s);
}

function attr(el, name) {
  try { return el.attributes.byName(name).value(); } catch (e) { return null; }
}

function safe(fn, dflt) {
  try { var v = fn(); return v === undefined ? dflt : v; } catch (e) { return dflt; }
}

var walked = 0;   // elements visited, for the probe's timings

// Walk the accessibility tree below `el`, depth-limited.
function walk(el, depth, visit) {
  walked++;
  visit(el);
  if (depth >= 9) return;
  var kids = safe(function () { return el.uiElements(); }, []);
  for (var i = 0; i < kids.length; i++) walk(kids[i], depth + 1, visit);
}

function classifyError(e) {
  var m = String(e && e.message ? e.message : e);
  if (m.indexOf('-1743') >= 0) return { reason: 'automation_denied', detail: m };
  if (m.indexOf('-25211') >= 0 || m.indexOf('-1719') >= 0 || m.toLowerCase().indexOf('assistive') >= 0)
    return { reason: 'accessibility_denied', detail: m };
  return { reason: 'ui_error', detail: m };
}

function sessionItems(proc) {
  var out = [];
  var bars = proc.menuBars();
  if (!bars.length) return out;
  var items = bars[0].menuBarItems();
  for (var i = 0; i < items.length; i++) {
    if (safe(function () { return items[i].name(); }, '') !== 'Session') continue;
    var menus = items[i].menus();
    for (var j = 0; j < menus.length; j++) {
      var mi = menus[j].menuItems();
      for (var k = 0; k < mi.length; k++) {
        out.push({ ref: mi[k], name: safe(function () { return mi[k].name(); }, null),
                   enabled: safe(function () { return mi[k].enabled(); }, null) });
      }
    }
  }
  return out;
}

function findItem(items, name) {
  for (var i = 0; i < items.length; i++) if (items[i].name === name) return items[i];
  return null;
}

function hasWorking(proc) {
  var found = false;
  var wins = proc.windows();
  for (var i = 0; i < wins.length && !found; i++) {
    walk(wins[i], 0, function (el) {
      if (found) return;
      if (safe(function () { return el.role(); }, '') !== 'AXUnknown') return;
      var labels = [safe(function () { return el.title(); }, ''), safe(function () { return el.name(); }, ''),
                    safe(function () { return el.description(); }, ''), safe(function () { return el.help(); }, ''),
                    safe(function () { return String(el.value()); }, '')];
      if (labels.indexOf('Working') >= 0) found = true;
    });
  }
  return found;
}

function findComposer(proc) {
  var hit = null;
  var wins = proc.windows();
  for (var i = 0; i < wins.length && !hit; i++) {
    walk(wins[i], 0, function (el) {
      if (hit) return;
      if (safe(function () { return el.role(); }, '') === 'AXTextArea' &&
          safe(function () { return el.description(); }, '') === 'Instructions') hit = el;
    });
  }
  return hit;
}

// When the composer is not found: what the adapter could see instead, as one line of
// names and counts only (never text content, never window titles, which can hold a
// task). It reads; it clicks nothing. This is what the reply shows, so the next time
// the input box is missing the state of the app is on record without anyone having
// to look at the screen: how many windows the accessibility tree lists (a window on
// another desktop Space or minimized may not be listed), whether they are minimized,
// the first five text areas by their labels down to 14 levels (the composer search stops at 9),
// and the Session menu as it reads.
function seenWithoutComposer(proc, showState) {
  var wins = safe(function () { return proc.windows(); }, []);
  var parts = ['windows ' + wins.length];
  var mins = 0;
  for (var i = 0; i < wins.length; i++) if (attr(wins[i], 'AXMinimized') === true) mins++;
  if (mins) parts.push('minimized ' + mins);
  var areas = [];
  var deep = function (el, depth) {
    if (areas.length >= 5) return;
    if (safe(function () { return el.role(); }, '') === 'AXTextArea') {
      var d = safe(function () { return el.description(); }, '');
      areas.push((d === '' ? '(no label)' : d) + ' at level ' + depth);
    }
    if (depth >= 14 || areas.length >= 5) return;
    var kids = safe(function () { return el.uiElements(); }, []);
    for (var k = 0; k < kids.length && areas.length < 5; k++) deep(kids[k], depth + 1);
  };
  for (var w = 0; w < wins.length && areas.length < 5; w++) deep(wins[w], 0);
  parts.push('text areas ' + (areas.length ? areas.join(', ') : 'none'));
  var items = sessionItems(proc).filter(function (it) { return it.name; }).slice(0, 12).map(function (it) {
    return it.name + (it.enabled === true ? '' : it.enabled === false ? ' (off)' : ' (?)');
  });
  parts.push('Session menu ' + (items.length ? items.join(', ') : 'unreadable'));
  parts.push('Show Composer ' + showState);
  return parts.join('; ');
}

// 'working' | 'active' | 'idle' | 'unknown'
// Which reading was missing when the state could not be told (names only, never contents).
var lastMissing = null;
function sessionState(proc) {
  if (hasWorking(proc)) return 'working';
  var items = sessionItems(proc);
  if (!items.length) { lastMissing = 'no Session menu items could be read'; return 'unknown'; }
  var stop = findItem(items, 'Stop Skydive');
  if (!stop) { lastMissing = 'no Stop Skydive item in the Session menu'; return 'unknown'; }
  if (typeof stop.enabled !== 'boolean') { lastMissing = 'the Stop Skydive item has no readable enabled state'; return 'unknown'; }
  lastMissing = null;
  return stop.enabled ? 'active' : 'idle';
}

// Before anything is typed: a state that cannot be told is read again, every UNKNOWN_STEP_S
// up to UNKNOWN_WAIT_S, because a menu can be unreadable for a moment. 'working' or 'active'
// ends the wait at once (the caller refuses as before); still unknown at the end refuses.
var UNKNOWN_WAIT_S = 5;
var UNKNOWN_STEP_S = 0.5;
function stateBeforeTyping(proc) {
  var st = sessionState(proc);
  var reads = Math.round(UNKNOWN_WAIT_S / UNKNOWN_STEP_S);
  for (var i = 0; st === 'unknown' && i < reads; i++) {
    delay(UNKNOWN_STEP_S);
    st = sessionState(proc);
  }
  return st;
}

// What the input box holds, from three separate readings that must agree: the value
// attribute, the character count attribute, and the placeholder. Never the text itself.
// An empty box may report the placeholder as its value; it is told from real text by the
// character count, never by fixed words. When the sources disagree the answer is
// 'unclear', and the caller refuses.
function boxState(el) {
  var v = attr(el, 'AXValue');
  var n = attr(el, 'AXNumberOfCharacters');
  var ph = attr(el, 'AXPlaceholderValue');
  var s = (v === null || v === undefined) ? null : String(v);
  var out = { value_length: s === null ? null : s.length,
              number_of_characters: (typeof n === 'number') ? n : null,
              placeholder_length: (ph === null || ph === undefined) ? null : String(ph).length,
              equals_placeholder: s !== null && ph !== null && ph !== undefined && s === String(ph) };
  var nchars = out.number_of_characters;
  if (s === null) out.state = 'unclear';
  else if (s.length === 0) out.state = (nchars === null || nchars === 0) ? 'empty' : 'unclear';
  else if (out.equals_placeholder) out.state = nchars === 0 ? 'empty' : 'unclear';
  else if (nchars === 0) out.state = 'unclear';
  else out.state = /^[\s\u00A0\u200B-\u200F\u2028-\u202F\u2060\uFEFF\u3000]*$/.test(s) ? 'blank' : 'text';
  return out;
}

function describeComposer(el) {
  if (!el) return null;
  var b = boxState(el);
  return { role: safe(function () { return el.role(); }, null),
           description: safe(function () { return el.description(); }, null),
           empty: b.state === 'empty' ? true : ((b.state === 'text' || b.state === 'blank') ? false : null),
           box: b,
           focused: attr(el, 'AXFocused') };
}

function skydiveProcesses(se) {
  return se.processes.whose({ bundleIdentifier: BUNDLE })();
}

function probe() {
  var se = Application('System Events');
  var out = { mode: 'probe' };
  var procs;
  try { procs = skydiveProcesses(se); } catch (e) { out.ui = classifyError(e); return emit(out); }
  out.processes = procs.length;
  if (procs.length !== 1) return emit(out);
  var proc = procs[0];
  out.pid = safe(function () { return proc.unixId(); }, null);
  try {
    var wins = proc.windows();
    out.windows = wins.map(function (w) { return safe(function () { return w.name(); }, null); });
    out.ui = { ok: true };
    var t0 = Date.now();
    out.session_menu = sessionItems(proc).map(function (i) { return { name: i.name, enabled: i.enabled }; });
    var t1 = Date.now();
    walked = 0;
    out.working_element = hasWorking(proc);
    var w1 = walked, t2 = Date.now();
    walked = 0;
    out.composer = describeComposer(findComposer(proc));
    var w2 = walked, t3 = Date.now();
    out.timings = { session_items_ms: t1 - t0, has_working_ms: t2 - t1, find_composer_ms: t3 - t2,
                    elements_walked_has_working: w1, elements_walked_find_composer: w2 };
  } catch (e) {
    out.ui = classifyError(e);
  }
  return emit(out);
}

function refuse(reason, detail, textLeft, extra) {
  var o = { ok: false, reason: reason, detail: detail || '', text_left: !!textLeft };
  if (extra) for (var k in extra) o[k] = extra[k];
  return emit(o);
}

// ---- key events to Skydive's own process (it stays in the background) ------
// CGEventKeyboardSetUnicodeString takes a UniChar buffer, which JXA cannot
// build as a typed array; the C function is re-declared with plain pointers and
// handed the bytes of an NSData holding the text as UTF-16LE.
ObjC.bindFunction('CGEventKeyboardSetUnicodeString', ['void', ['void *', 'unsigned long', 'void *']]);

var CHUNK_UNITS = 16;      // UTF-16 units per key event
var CHUNK_PAUSE = 0.025;   // seconds between events
var FLAG_SHIFT = 0x20000;

// Split into pieces of at most CHUNK_UNITS UTF-16 units, never inside a
// surrogate pair.
function chunks(text) {
  var out = [], i = 0;
  while (i < text.length) {
    var end = Math.min(i + CHUNK_UNITS, text.length);
    var last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xD800 && last <= 0xDBFF) end--;
    out.push(text.substring(i, end));
    i = end;
  }
  return out;
}

function postUnicode(pid, piece) {
  var ns = $(piece);
  var data = ns.dataUsingEncoding($.NSUTF16LittleEndianStringEncoding);
  var downUp = [true, false];
  for (var i = 0; i < downUp.length; i++) {
    var ev = $.CGEventCreateKeyboardEvent(null, 0, downUp[i]);
    if (downUp[i]) $.CGEventKeyboardSetUnicodeString(ev, Number(ns.length), data.bytes);
    $.CGEventSetFlags(ev, 0);
    $.CGEventPostToPid(pid, ev);
  }
}

function postKey(pid, virtualKey, flags) {
  var downUp = [true, false];
  for (var i = 0; i < downUp.length; i++) {
    var ev = $.CGEventCreateKeyboardEvent(null, virtualKey, downUp[i]);
    $.CGEventSetFlags(ev, flags || 0);
    $.CGEventPostToPid(pid, ev);
  }
}

// Read AXNumberOfCharacters, retrying for up to about 0.3 s if it has not
// yet dropped below `prev` -- a count can lag the key event, and treating a
// lagging read as stuck would make a working Delete look broken.
function settledCount(composer, prev) {
  var val = attr(composer, 'AXNumberOfCharacters');
  for (var i = 0; (typeof val !== 'number' || val >= prev) && i < 5; i++) {
    delay(0.06);
    val = attr(composer, 'AXNumberOfCharacters');
  }
  return val;
}

// Clear the box without any modifier key (Command-A+Delete does not work on
// this Skydive build, measured on a real machine: clear-exact returned cleared:false
// right after an exact type-test readback). Posts Delete (vk 51, no
// modifier) once per character, re-reading AXNumberOfCharacters after each
// key and stopping the moment the count does not go down. Bounded so a box
// that never reaches 0 cannot spin forever.
//
// `mode` says what must still be true after each key, since the box is not
// only ours: someone could type into it while we delete (the floating panel
// can hold the keyboard). 'exact': the remaining value must equal
// `expected` cut down to the new length -- our own typed text, shortened by
// one character, never anyone else's. 'blank' (clearing blank-only content
// in prepare()): the box must still read as blank or empty. Either way,
// `stillSafe` (front app unchanged, focus kept) is checked before every key,
// the same as the typing loop. Any stop reports lengths only, never text.
function deleteWithoutModifier(se, pid, composer, frontBefore, seen, mode, expected) {
  var n = attr(composer, 'AXNumberOfCharacters');
  if (typeof n !== 'number') return { ok: false, reason: 'box_unclear', remaining: null, iterations: 0 };
  // Exact mode starts only from the WHOLE expected value: the box must hold exactly it, at its full
  // length, before any other check or key. It is shortened only by our own verified Deletes below.
  if (mode === 'exact' && (valueOf(composer) !== expected || n !== expected.length))
    return { ok: false, reason: 'changed', remaining: null, iterations: 0 };
  var iterations = 0, maxIterations = n + 10;
  while (n > 0 && iterations < maxIterations) {
    if (DEADLINE && Date.now() > DEADLINE + 4000) return { ok: false, reason: 'out_of_time', remaining: n, iterations: iterations };
    var bad = stillSafe(se, composer, frontBefore, seen);
    if (bad) return { ok: false, reason: bad, remaining: n, iterations: iterations };
    // Before EVERY key (the first one too): the box must still hold exactly what we mean to delete.
    if (mode === 'exact' && valueOf(composer) !== expected.substring(0, n)) return { ok: false, reason: 'changed', remaining: n, iterations: iterations };
    if (mode === 'blank') { var pre = boxState(composer); if (pre.state !== 'blank' && pre.state !== 'empty') return { ok: false, reason: 'changed', remaining: n, iterations: iterations }; }
    postKey(pid, 51, 0);   // Delete, no modifier
    delay(0.03);
    var next = settledCount(composer, n);
    iterations++;
    // Delete removes the character before the caret, so a box whose caret is
    // not at the end (never true right after our own typing; possible for a
    // blank box left by someone else) deletes nothing here. Safe, reported
    // as 'no_change' rather than guessed at as a particular cause.
    if (typeof next !== 'number' || next >= n) return { ok: false, reason: 'no_change', remaining: n, iterations: iterations };
    if (mode === 'exact') {
      var want = expected.length >= next ? expected.substring(0, next) : null;
      var cur = valueOf(composer);
      if (want === null || cur !== want) return { ok: false, reason: 'changed', remaining: next, iterations: iterations };
    } else if (mode === 'blank') {
      var bs = boxState(composer);
      if (bs.state !== 'blank' && bs.state !== 'empty') return { ok: false, reason: 'changed', remaining: next, iterations: iterations };
    }
    n = next;
  }
  return { ok: n === 0, reason: n === 0 ? null : 'bound_reached', remaining: n, iterations: iterations };
}

function frontApp(se) {
  return safe(function () {
    var p = se.processes.whose({ frontmost: true })();
    return p.length ? p[0].bundleIdentifier() : null;
  }, null);
}

// Set AXFocused on the composer and wait up to 0.5 s until it reads true.
// The error of a failed set is kept, not swallowed.
function takeFocus(composer) {
  var err = null;
  try { composer.focused = true; } catch (e) { err = String(e && e.message ? e.message : e); }
  for (var i = 0; i < 5; i++) {
    if (attr(composer, 'AXFocused') === true) return { ok: true };
    delay(0.1);
  }
  return { ok: attr(composer, 'AXFocused') === true, error: err };
}

// Is it still safe to send a key? Front app unchanged and the composer focused.
function stillSafe(se, composer, frontBefore, seen) {
  var f = frontApp(se);
  if (seen.indexOf(f) < 0) seen.push(f);
  if (f !== frontBefore) return 'front_changed';
  if (attr(composer, 'AXFocused') !== true) return 'focus_lost';
  return null;
}

function valueOf(composer) {
  var v = attr(composer, 'AXValue');
  return (v === null || v === undefined) ? null : String(v);
}

// ---- a person at the Mac -----------------------------------------------------
// Seconds since the last input a PERSON made (keyboard, mouse, trackpad), read from the
// system's HID input clock. Events this script posts with CGEventPostToPid do not go through
// that clock, so they never count as a person.
ObjC.bindFunction('CGEventSourceSecondsSinceLastEventType', ['double', ['int', 'unsigned int']]);
var HID_SYSTEM_STATE = 1;
var ANY_INPUT = 0xFFFFFFFF;
var QUIET_S = 2;
function personIdleSeconds() {
  return safe(function () { return Number($.CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, ANY_INPUT)); }, null);
}
// Wait until nobody has touched keyboard or mouse for QUIET_S seconds, at most `maxS` seconds.
function waitQuiet(maxS) {
  var t0 = Date.now();
  for (;;) {
    var s = personIdleSeconds();
    // The clock cannot be read: go on as before this check existed, and say so in the output.
    if (typeof s !== 'number' || isNaN(s)) return { ok: true, idle_s: null, waited_s: (Date.now() - t0) / 1000 };
    if (s >= QUIET_S) return { ok: true, idle_s: s, waited_s: (Date.now() - t0) / 1000 };
    if ((Date.now() - t0) / 1000 >= maxS) return { ok: false, idle_s: s, waited_s: (Date.now() - t0) / 1000 };
    delay(Math.max(0.1, Math.min(0.5, QUIET_S - s + 0.05)));
  }
}

// ---- putting text in without the keyboard ---------------------------------------
// Set the box's value through Accessibility. This needs no keyboard focus, so a person typing
// elsewhere cannot break it. Success means the box reads back exactly `text`.
function setValue(composer, text) {
  var err = null;
  try { composer.value = text; } catch (e) { err = String(e && e.message ? e.message : e); }
  for (var i = 0; i < 5; i++) {
    delay(0.1);
    if (valueOf(composer) === text) return { ok: true };
  }
  var back = valueOf(composer);
  return { ok: false, error: err, readback_units: back === null ? null : back.length };
}

// Is the box's current value our own text (the whole request or a part we put in from its start)?
function isOwn(cur, request) {
  return typeof cur === 'string' && cur.length > 0 && typeof request === 'string' && request.indexOf(cur) === 0;
}

// Clear our OWN text from the box: first by setting the value (no focus needed), then, only if
// that did not take and the box still holds exactly our text, with Delete keys under the usual
// focus checks. Anything that is not our own text is never touched. Lengths only, never text.
// `exactList`, when given: only a value exactly in that list counts as ours (not any prefix).
function clearOwn(se, pid, composer, request, exactList) {
  var cur = valueOf(composer);
  if (cur === '') return { ok: true, how: 'already_empty', units: 0 };
  var mine = exactList ? exactList.indexOf(cur) >= 0 : isOwn(cur, request);
  if (!mine) return { ok: false, how: 'not_own', units: cur === null ? null : cur.length };
  var units = cur.length, judged = cur;
  // Read again right before overwriting: the value must still be exactly what was judged ours.
  if (valueOf(composer) !== judged) return { ok: false, how: 'changed', units: units };
  var sv = setValue(composer, '');
  if (sv.ok && boxState(composer).state === 'empty') return { ok: true, how: 'value', units: units };
  cur = valueOf(composer);
  if (cur === '') return { ok: true, how: 'value', units: units };
  // The set did not take: go on with keys only if the box still holds exactly what was judged ours.
  if (cur !== judged) return { ok: false, how: 'changed', units: units };
  var fz = takeFocus(composer);
  if (!fz.ok) { var nf = valueOf(composer); return { ok: false, how: 'no_focus', units: units, residue: nf === judged ? nf : null }; }
  var f0 = frontApp(se), seen0 = [f0];
  var del = deleteWithoutModifier(se, pid, composer, f0, seen0, 'exact', cur);
  var after = valueOf(composer);
  var ok = del.ok && boxState(composer).state === 'empty';
  // residue: recorded only when clearing stopped for a reason other than a change, and what is left is
  // exactly the last verified remainder of the judged value. Never on 'changed'.
  var verified = verifiedResidue(ok, del, after, judged);
  return { ok: ok, how: 'keys', units: units, delete: del, residue: verified };
}

function verifiedResidue(ok, del, after, judged) {
  if (ok || !del || del.reason === 'changed' || typeof del.remaining !== 'number') return null;
  return (typeof after === 'string' && after.length > 0 && after === judged.substring(0, del.remaining)) ? after : null;
}

// ---- the own-rest record ---------------------------------------------------------
// When a try ends with our text left in the box and it could not be cleared, the exact text is
// kept in one file in the member's own state folder (0700; the file 0600), so the NEXT message
// can recognise and clear it. Removed as soon as the box no longer holds a part of it.
function readFile(path) {
  if (!path) return null;
  var s = $.NSString.stringWithContentsOfFileEncodingError(path, $.NSUTF8StringEncoding, null);
  return (s && !s.isNil()) ? ObjC.unwrap(s) : null;
}
function writePrivate(path, text) {
  if (!path) return false;
  var ok = $(text).writeToFileAtomicallyEncodingError(path, true, $.NSUTF8StringEncoding, null);
  if (!ok) return false;
  $.NSFileManager.defaultManager.setAttributesOfItemAtPathError($({ NSFilePosixPermissions: 384 }), path, null);  // 0600
  return readFile(path) === text;
}
function removeFile(path) {
  if (path) $.NSFileManager.defaultManager.removeItemAtPathError(path, null);
}

// ---- submitting without the keyboard ---------------------------------------------
// Every button in Skydive's windows, in walk order, with its enabled state and a short label.
// Only the composer's own window is looked at (its AXWindow); with no readable window, no buttons,
// so nothing is pressed and the keyboard way is used.
function buttons(composer) {
  var out = [];
  var win = attr(composer, 'AXWindow');
  var wins = win ? [win] : [];
  for (var i = 0; i < wins.length; i++) {
    walk(wins[i], 0, function (el) {
      if (safe(function () { return el.role(); }, '') !== 'AXButton') return;
      out.push({ ref: el,
                 label: String(safe(function () { return el.description(); }, '') || safe(function () { return el.title(); }, '') || safe(function () { return el.help(); }, '') || ''),
                 enabled: safe(function () { return el.enabled(); }, null) });
    });
  }
  return out;
}
function labels(list) { return list.slice(0, 20).map(function (b) { return b.label + (b.enabled === true ? '' : ' (off)'); }); }

// The send button is told by what it DOES, not by its words: it is the one button that was off
// while the box was empty and came on once our text was in. That also proves Skydive itself took
// the text (its own state changed), not only the box's display. Exactly one such button, or none.
// Any other change (a label, the count, an enabled state that moved the other way or is unreadable)
// makes it ambiguous, and then nothing is pressed.
function sendButtonBetween(before, after) {
  if (before.length !== after.length) return null;
  var hit = null;
  for (var i = 0; i < after.length; i++) {
    if (before[i].label !== after[i].label) return null;
    if (typeof before[i].enabled !== 'boolean' || typeof after[i].enabled !== 'boolean') return null;
    if (before[i].enabled === after[i].enabled) continue;
    if (before[i].enabled === false && after[i].enabled === true && !hit) { hit = after[i]; continue; }
    return null;
  }
  return hit;
}

// After the send button press was attempted: never a retry. Taken = submitted; anything else
// (an error from the press, or no sign it took) may have sent the task, so it is uncertain or
// return_not_taken, and the adapter never resubmits.
function afterPress(err, taken) {
  if (taken) return { ok: true, state: 'submitted' };
  if (err) return { ok: null, state: 'uncertain', detail: 'the send button press reported an error: ' + err };
  return { ok: false, reason: 'return_not_taken', detail: 'the send button was pressed but the input box still holds the text', text_left: true };
}

// The own-rest record matches only the exact text it was written for.
function isRecordedRest(cur, recorded) {
  return typeof cur === 'string' && cur.length > 0 && typeof recorded === 'string' && cur === recorded;
}

function press(el) {
  try { el.actions.byName('AXPress').perform(); return null; } catch (e) { return String(e && e.message ? e.message : e); }
}
function confirmAction(el) {
  var names = safe(function () { return el.actions().map(function (a) { return a.name(); }); }, []);
  if (names.indexOf('AXConfirm') < 0) return 'no AXConfirm action';
  try { el.actions.byName('AXConfirm').perform(); return null; } catch (e) { return String(e && e.message ? e.message : e); }
}

// Has Return taken? Looked for up to about 3 s, cheap reads first: the composer
// reference found earlier, and only then the session state.
function returnTaken(proc, composer) {
  for (var i = 0; i < 12; i++) {
    delay(0.25);
    var bs = boxState(composer);
    if (bs.state === 'empty') return true;
    if (bs.value_length === null) {
      var c = findComposer(proc);
      if (!c) return true;
    }
    if (i % 4 === 3) {
      var st = sessionState(proc);
      if (st === 'working' || st === 'active') return true;
    }
  }
  return false;
}

// Find Skydive, check it is ready for typing (idle, composer found, box empty).
// Returns { se, proc, pid, composer } or { refusal: <json string> }.
// Is the Mac's screen locked? Read from the login session (no Accessibility needed). Unknown = null.
ObjC.bindFunction('CGSessionCopyCurrentDictionary', ['id', []]);
function screenLocked() {
  return safe(function () {
    var d = $.CGSessionCopyCurrentDictionary();
    if (!d || d.isNil()) return null;
    var v = d.objectForKey('CGSSessionScreenIsLocked');
    return (v && !v.isNil()) ? ObjC.unwrap(v) === true : false;
  }, null);
}

function prepare(wantEmpty) {
  // A locked screen hides Skydive's window; say so plainly. Nothing tries to get round the lock.
  if (screenLocked() === true) return { refusal: refuse('screen_locked', 'the Mac\u2019s screen is locked') };
  var se = Application('System Events');
  var procs;
  try { procs = skydiveProcesses(se); } catch (e) { var c = classifyError(e); return { refusal: refuse(c.reason, c.detail) }; }
  if (procs.length === 0) return { refusal: refuse('closed', 'Skydive is not running') };
  if (procs.length > 1) return { refusal: refuse('twice', 'Skydive is running more than once') };
  var proc = procs[0];
  var pid = safe(function () { return proc.unixId(); }, null);
  var st = stateBeforeTyping(proc);
  if (st === 'working' || st === 'active') return { refusal: refuse('busy', 'Skydive is working') };
  if (st !== 'idle') return { refusal: refuse('state_unknown', 'cannot tell whether Skydive is idle after ' + UNKNOWN_WAIT_S + ' s of re-reading (' + (lastMissing || 'no reading') + ')') };
  var composer = findComposer(proc);
  var triedShow = false;
  for (var attempt = 0; !composer && attempt < 20; attempt++) {
    if (!triedShow) {
      var show = findItem(sessionItems(proc), 'Show Composer');
      if (show && show.enabled === true) { triedShow = true; show.ref.click(); }
    }
    delay(0.2);
    composer = findComposer(proc);
  }
  if (!composer) {
    var showItem = findItem(sessionItems(proc), 'Show Composer');
    var showState = triedShow ? 'clicked' : !showItem ? 'absent' : showItem.enabled === true ? 'enabled' : 'disabled';
    return { refusal: refuse('no_composer', 'the Instructions input was not found; seen: ' + seenWithoutComposer(proc, showState)) };
  }
  // Not empty: read again a few times over about a second before deciding (a value can lag a
  // redraw). Only the counts are kept, never the text.
  var box = boxState(composer), reads = 1;
  while (box.state !== 'empty' && reads < 6) { delay(0.2); box = boxState(composer); reads++; }
  var focusBefore = attr(composer, 'AXFocused');
  if (box.state === 'unclear')
    return { refusal: refuse('box_unclear', 'the input box readings disagree (value length ' + box.value_length + ', character count ' + box.number_of_characters + ', placeholder length ' + box.placeholder_length + ', value is the placeholder: ' + box.equals_placeholder + '); nothing was typed', false, { box: box }) };
  if (wantEmpty && box.state === 'text') return { refusal: refuse('draft', 'the input box already holds text; left alone', false, { box: box }) };
  var cleared = false;
  if (wantEmpty && box.state === 'blank') {
    // Only spaces, line breaks or invisible characters: nothing visible is lost by clearing it,
    // and the exact read-back after typing then holds.
    var fz = takeFocus(composer);
    if (!fz.ok) return { refusal: refuse('focus_not_taken', 'AXFocused did not read true within 0.5 s' + (fz.error ? ' (' + fz.error + ')' : ''), false, { box: box }) };
    var f0 = frontApp(se), seen0 = [f0];
    var bad0 = stillSafe(se, composer, f0, seen0);
    if (bad0) return { refusal: refuse(bad0, 'no key sent', false, { box: box }) };
    var del0 = deleteWithoutModifier(se, pid, composer, f0, seen0, 'blank', null);
    box = boxState(composer);
    if (!del0.ok || box.state !== 'empty')
      return { refusal: refuse('box_unclear', 'the input box did not read as empty after clearing blank content (delete: ' + JSON.stringify(del0) + ')', true, { box: box }) };
    cleared = true;
  }
  return { se: se, proc: proc, pid: pid, composer: composer, box: box, focus_before: focusBefore, cleared_blank: cleared };
}
var TYPED_UNITS = 0;   // UTF-16 units posted by the last typeText call
var TYPED_FIRST_AT = 0; // when its first unit was posted (ms)

// Type `text` as Unicode key events. Returns null when done, or a refusal
// reason ('front_changed' / 'focus_lost') when it stopped before a chunk.
function typeText(se, pid, composer, text, frontBefore, seen) {
  TYPED_UNITS = 0; TYPED_FIRST_AT = 0;
  var parts = chunks(text);
  for (var i = 0; i < parts.length; i++) {
    if (DEADLINE && Date.now() > DEADLINE - SEND_RESERVE_S * 1000) return 'out_of_time';
    var bad = stillSafe(se, composer, frontBefore, seen);
    if (bad) return bad;
    if (!TYPED_FIRST_AT) TYPED_FIRST_AT = Date.now();
    postUnicode(pid, parts[i]);
    TYPED_UNITS += parts[i].length;
    delay(CHUNK_PAUSE);
  }
  return null;
}

// Before Return: one 'idle' reading right after typing was measured to fail once
// on a real machine, without saying which reading it was. Skydive must read idle
// on TWO reads in a row, 0.5 s apart, within IDLE_WAIT_S; otherwise the caller
// refuses as before and posts no Return. The last state read is returned so a
// refusal names it ('working', 'active' or 'unknown').
var IDLE_WAIT_S = 10;
var IDLE_STEP_S = 0.5;
function waitIdleTwice(proc, maxS) {
  var inRow = 0, last = 'unread';
  var reads = Math.max(2, Math.round(Math.min(IDLE_WAIT_S, maxS || IDLE_WAIT_S) / IDLE_STEP_S));
  for (var i = 0; i < reads; i++) {
    last = sessionState(proc);
    inRow = last === 'idle' ? inRow + 1 : 0;
    if (inRow >= 2) return { ok: true, last: last };
    delay(IDLE_STEP_S);
  }
  return { ok: false, last: last };
}

// ---- submit: put the task in, send it, and try again by itself --------------------
// One try (tryOnce) has three ways to get the task in, in this order:
//   1. value+button: set the box's value through Accessibility and press the send button. No
//      keyboard focus at all. The send button is the one button in the composer's own window that
//      came on when the text went in, with no other button changing (sendButtonBetween); that also
//      shows Skydive itself took the text.
//   2. value+keys: the value is set without the last character; then, once nobody has used
//      keyboard or mouse for QUIET_S seconds, the box takes the focus for two keys only: that last
//      character (so Skydive registers an edit) and Return.
//   3. typed: the old way, key by key, also only after a quiet moment. Used only when the box
//      does not take a set value.
// A try that stops before Return clears its own text (clearOwn) and is tried again after a
// growing pause, while the deadline allows. Nothing that is not our own text is ever cleared
// here. Once the button press or Return has been attempted (SENT), there is no retry and no
// clearing: the outcome is reported (submitted, return_not_taken, uncertain) and the adapter
// never resubmits.
var SENT = false;
var MISMATCH_RETRY_USED = false;  // the one retry after a box that did not match after typing
var TYPED_ONLY = false;  // set when the app dropped a set value; later tries of this message type key by key
var DEADLINE = 0;          // ms since epoch; nothing is put in or sent after it
var SEND_RESERVE_S = 6;    // time kept for the send and its check (returnTaken looks up to 3 s)
function secondsLeft() { return (DEADLINE - Date.now()) / 1000; }
var RETRYABLE = ['busy', 'state_unknown', 'no_composer', 'box_unclear', 'focus_not_taken', 'front_changed',
                 'focus_lost', 'value_mismatch', 'became_busy', 'person_busy'];

function parsed(s) { try { return JSON.parse(s); } catch (e) { return { ok: false, reason: 'ui_error', detail: String(s) }; } }

// A stop before the send: clear our own text, keep a record only of residue proven ours, and say
// whether it may be tried again. Never called once SENT is true.
// What is ours after a stop: a value exactly as this try set or typed it (ctx.put), or, on the
// value+keys way, exactly the tail we posted (ctx.tailPosted) when nobody touched the keyboard or
// mouse since it was posted (the app dropped the set value and kept only our keys). Nothing else,
// not any other piece of the task.
var idleNow = function () { return personIdleSeconds(); };   // replaced in selftest
function noPersonSince(t0) {
  if (!t0) return false;
  var s = idleNow();
  return typeof s === 'number' && isFinite(s) && s * 1000 >= Date.now() - t0;
}
function ownPieces(ctx, cur) {
  if (typeof cur !== 'string' || cur === '') return false;
  if (ctx.put && ctx.put.indexOf(cur) >= 0) return true;
  return !!ctx.tailPosted && cur === ctx.tailPosted && noPersonSince(ctx.tailAt);
}

// A stop before the send. Before our first write (ctx.wrote false) nothing is ever cleared. After
// it, what is provably ours (ownPieces) is cleared; if it cannot be cleared, that exact text is
// recorded so the next task clears it. Anything else is left alone, with no record and no retry.
function stopBeforeReturn(ctx, reason, detail, extra) {
  var c, foreign = false;
  if (!ctx.composer || !ctx.wrote) c = { ok: true, how: 'nothing_written' };
  else {
    var cur = valueOf(ctx.composer);
    if (cur === '') c = { ok: true, how: 'already_empty', units: 0 };
    else if (!ownPieces(ctx, cur)) { foreign = true; c = { ok: false, how: 'not_own_left_alone', units: cur === null ? null : cur.length }; }
    else c = safe(function () { return clearOwn(ctx.se, ctx.pid, ctx.composer, ctx.request, [cur]); }, { ok: false, how: 'error' });
  }
  var left = !c.ok;
  if (left && !foreign && c.residue && ctx.ownPath) writePrivate(ctx.ownPath, c.residue);
  var o = { ok: false, reason: reason, detail: detail, text_left: left, cleared_own: { ok: c.ok, how: c.how, units: c.units } };
  if (extra) for (var k in extra) o[k] = extra[k];
  return { done: foreign, retry: !left && RETRYABLE.indexOf(reason) >= 0, out: o };
}

// The box does not hold exactly the task after typing (right after it, or after the idle wait).
// Measured live: after the shortened value went in and the last character was typed, the box held
// only that character: the app dropped the set value, so the next try types key by key. Either way
// such a mismatch is retried once per message, no more.
function afterTypedMismatch(ctx, base, method, tail, detail) {
  if (method === 'value+keys') {
    var nowT = valueOf(ctx.composer);
    if (typeof nowT === 'string' && nowT.indexOf(ctx.request.substring(0, ctx.request.length - tail.length)) !== 0) { TYPED_ONLY = true; base.set_value_lost = true; }
  }
  var rm = stopBeforeReturn(ctx, 'value_mismatch', detail, base);
  if (MISMATCH_RETRY_USED) rm.retry = false; else MISMATCH_RETRY_USED = true;
  return rm;
}

function outOfTime(ctx, base) { return stopBeforeReturn(ctx, 'out_of_time', 'the time for this message ran out before sending; nothing was sent', base); }

// Is the blank-only content still blank-only right now? (whitespace and invisible characters)
function isBlankOnly(cur) { return typeof cur === 'string' && cur.length > 0 && /^[\s\u00A0\u200B-\u200F\u2028-\u202F\u2060\uFEFF\u3000]*$/.test(cur); }

function tryOnce(request, ownPath) {
  var ctx = { request: request, ownPath: ownPath, se: null, pid: null, composer: null };
  var p = prepare(false);
  if (p.refusal) {
    var r = parsed(p.refusal);
    return { done: false, retry: RETRYABLE.indexOf(r.reason) >= 0, out: r };
  }
  var se = p.se, proc = p.proc, pid = p.pid, composer = p.composer;
  var box = p.box, clearedRest = null;
  var recorded = readFile(ownPath);
  // Something is in the box before we start: exactly the residue an earlier message of ours
  // recorded is cleared; blank-only content is cleared; anything else is a person's draft and is
  // left alone (and a record that no longer matches is dropped).
  if (box.state === 'text' || box.state === 'blank') {
    // Judged on the value read NOW, not on prepare's earlier reading.
    var cur = valueOf(composer);
    if (!(isRecordedRest(cur, recorded) || isBlankOnly(cur))) {
      removeFile(ownPath);
      return { done: true, out: parsed(refuse('draft', 'the input box already holds text that this adapter did not put there; left alone', false, { box: box })) };
    }
    var c0 = clearOwn(se, pid, composer, cur, [cur]);
    if (!c0.ok) return { done: true, out: parsed(refuse('draft', 'the input box holds an earlier text of this adapter that could not be cleared (' + c0.how + ')', true, { box: box })) };
    clearedRest = { how: c0.how, units: c0.units };
  }
  removeFile(ownPath);
  ctx.se = se; ctx.pid = pid; ctx.composer = composer;
  var frontBefore = frontApp(se), seen = [frontBefore];
  var base = { front_before: frontBefore, cleared_rest: clearedRest };
  if (secondsLeft() < SEND_RESERVE_S + 2) return outOfTime(ctx, base);

  var before = buttons(composer);
  if (secondsLeft() < SEND_RESERVE_S + 2) return outOfTime(ctx, base);
  // Read again right before putting text in: the box must still be empty.
  if (boxState(composer).state !== 'empty') return { done: false, retry: true, out: parsed(refuse('box_unclear', 'the input box was no longer empty just before the task went in; nothing was put in', false)) };
  // Key by key only (TYPED_ONLY): nothing is written until the first key is posted.
  ctx.wrote = !TYPED_ONLY;
  ctx.put = [request];
  // After a try in which the app dropped a set value once keys came in, only type key by key.
  var sv = TYPED_ONLY ? { ok: false, skipped: 'typed_only' } : setValue(composer, request);
  var method = null, send = null;
  if (TYPED_ONLY) { ctx.put = []; method = 'typed'; }
  else if (sv.ok) {
    send = sendButtonBetween(before, buttons(composer));
    method = send ? 'value+button' : 'value+keys';
  } else {
    var nowV = valueOf(composer);
    if (nowV !== '' && nowV !== request) return stopBeforeReturn(ctx, 'value_mismatch', 'a set value left other text in the box', base);
    var cv = clearOwn(se, pid, composer, request, [request]);
    if (!cv.ok) return stopBeforeReturn(ctx, 'value_mismatch', 'a set value could not be taken back', base);
    method = 'typed';
  }
  base.method = method;
  base.set_value = sv;
  base.composer_actions = safe(function () { return composer.actions().map(function (a) { return a.name(); }); }, null);
  if (!send) base.buttons = labels(buttons(composer));

  if (method === 'value+button') {
    var idle = waitIdleTwice(proc, Math.max(1, secondsLeft() - SEND_RESERVE_S));
    if (!idle.ok) return stopBeforeReturn(ctx, 'became_busy', 'Skydive did not read idle twice in a row before sending (last state: ' + idle.last + ')', base);
    if (valueOf(composer) !== request) return stopBeforeReturn(ctx, 'value_mismatch', 'the input box no longer holds exactly the task; not sent', base);
    if (secondsLeft() < SEND_RESERVE_S) return outOfTime(ctx, base);
    SENT = true;
    var perr = press(send.ref);
    var res = afterPress(perr, perr ? false : returnTaken(proc, composer));
    for (var k1 in res) base[k1] = res[k1];
    base.send_button = send.label;
    return { done: true, out: base };
  }

  // The keyboard ways: wait until nobody is using keyboard or mouse, then take the focus briefly.
  var tail = '';
  if (method === 'value+keys') {
    var cut = request.length - 1;
    if (cut > 0 && request.charCodeAt(cut) >= 0xDC00 && request.charCodeAt(cut) <= 0xDFFF) cut--;
    tail = request.substring(cut);
    if (valueOf(composer) !== request) return stopBeforeReturn(ctx, 'value_mismatch', 'the input box changed after the task went in', base);
    ctx.put = [request, request.substring(0, cut)];
    var sv2 = setValue(composer, request.substring(0, cut));
    if (!sv2.ok) return stopBeforeReturn(ctx, 'value_mismatch', 'the input box did not take the shortened value', base);
  }
  var q = waitQuiet(Math.max(0, Math.min(15, secondsLeft() - SEND_RESERVE_S - 3)));
  base.quiet = q;
  if (!q.ok) return stopBeforeReturn(ctx, 'person_busy', 'somebody kept using the keyboard or mouse', base);
  var focus = takeFocus(composer);
  if (!focus.ok) return stopBeforeReturn(ctx, 'focus_not_taken', 'AXFocused did not read true within 0.5 s' + (focus.error ? ' (' + focus.error + ')' : ''), base);
  frontBefore = frontApp(se); seen = [frontBefore];
  var expectNow = method === 'typed' ? '' : request.substring(0, request.length - tail.length);
  if (valueOf(composer) !== expectNow) return stopBeforeReturn(ctx, 'value_mismatch', 'the input box changed before typing', base);
  var bad = typeText(se, pid, composer, method === 'typed' ? request : tail, frontBefore, seen);
  base.front_seen = seen;
  // Only the units actually posted are ours; none posted = nothing of ours from typing.
  if (method === 'typed') {
    ctx.put = TYPED_UNITS > 0 ? [request.substring(0, TYPED_UNITS)] : (TYPED_ONLY ? [] : ctx.put);
    if (TYPED_UNITS > 0) ctx.wrote = true;
  } else if (TYPED_UNITS > 0) {
    ctx.tailPosted = tail.substring(0, TYPED_UNITS);
    ctx.tailAt = TYPED_FIRST_AT;
  }
  if (bad) {
    return stopBeforeReturn(ctx, bad, 'stopped before sending the next key; no further key was sent', base);
  }
  delay(0.2);
  if (valueOf(composer) !== request) return afterTypedMismatch(ctx, base, method, tail, 'the input box does not hold exactly the task; Return not pressed');
  var idle2 = waitIdleTwice(proc, Math.max(1, secondsLeft() - SEND_RESERVE_S));
  if (!idle2.ok) return stopBeforeReturn(ctx, 'became_busy', 'Skydive did not read idle twice in a row before Return (last state: ' + idle2.last + '); Return not pressed', base);
  if (valueOf(composer) !== request) return afterTypedMismatch(ctx, base, method, tail, 'the input box no longer holds exactly the task after the idle wait; Return not pressed');
  var last = stillSafe(se, composer, frontBefore, seen);
  if (last) return stopBeforeReturn(ctx, last, 'Return not pressed', base);
  if (secondsLeft() < SEND_RESERVE_S) return outOfTime(ctx, base);
  SENT = true;
  postKey(pid, 36, 0);
  if (!returnTaken(proc, composer)) { var rn = parsed(refuse('return_not_taken', 'Return was posted but the input box still holds the text', true, base)); return { done: true, out: rn }; }
  base.ok = true; base.state = 'submitted'; base.front_after = frontApp(se);
  return { done: true, out: base };
}

// submit [<own-rest file> [<budget seconds>]]: tries until one try is done or the deadline comes.
function submit(ownPath, budgetS) {
  var request = readStdin();
  if (!request) return refuse('no_request', 'no request text on stdin');
  if (/[\r\n]/.test(request)) return refuse('multiline', 'a line break in the request would be typed as Return; nothing was typed');
  var t0 = Date.now();
  DEADLINE = t0 + 1000 * ((budgetS > 0) ? budgetS : 40);
  var tries = [], pause = 2;
  for (var attempt = 1; ; attempt++) {
    var r;
    try {
      r = tryOnce(request, ownPath || null);
    } catch (e) {
      // Once the press or Return has been attempted, an error can no longer mean "not sent".
      var k = classifyError(e);
      r = SENT ? { done: true, out: { ok: null, state: 'uncertain', detail: k.reason + ': ' + k.detail } }
               : { done: true, out: { ok: false, reason: k.reason, detail: k.detail, text_left: true } };
    }
    tries.push({ reason: r.out.reason || r.out.state, method: r.out.method || null });
    if (SENT || r.done || !r.retry || secondsLeft() < pause + SEND_RESERVE_S + 4) { r.out.tries = tries; r.out.ms = Date.now() - t0; return emit(r.out); }
    delay(pause);
    pause = Math.min(pause * 2, 16);
  }
}

// selftest: the decisions that need no Skydive, run for the tests (no UI, no Accessibility).
function selftest() {
  var fails = [];
  var eq = function (name, got, want) { if (JSON.stringify(got) !== JSON.stringify(want)) fails.push(name + ': got ' + JSON.stringify(got)); };
  var b = function (label, en) { return { label: label, enabled: en }; };
  eq('one off->on', (sendButtonBetween([b('x', false), b('y', true)], [b('x', true), b('y', true)]) || {}).label, 'x');
  eq('two off->on', sendButtonBetween([b('x', false), b('y', false)], [b('x', true), b('y', true)]), null);
  eq('other on->off', sendButtonBetween([b('x', false), b('y', true)], [b('x', true), b('y', false)]), null);
  eq('label changed', sendButtonBetween([b('x', false)], [b('z', true)]), null);
  eq('count changed', sendButtonBetween([b('x', false)], [b('x', true), b('y', true)]), null);
  eq('unreadable', sendButtonBetween([b('x', null)], [b('x', true)]), null);
  eq('none', sendButtonBetween([b('x', true)], [b('x', true)]), null);
  eq('press taken', afterPress(null, true).state, 'submitted');
  eq('press error is uncertain, never a retry', afterPress('boom', false).state, 'uncertain');
  eq('press not taken', afterPress(null, false).reason, 'return_not_taken');
  eq('own prefix', isOwn('Answer', 'Answer ok'), true);
  eq('not own', isOwn('Other', 'Answer ok'), false);
  eq('empty not own', isOwn('', 'Answer ok'), false);
  eq('record exact', isRecordedRest('Answ', 'Answ'), true);
  eq('record prefix is not enough', isRecordedRest('An', 'Answ'), false);
  eq('no record', isRecordedRest('An', null), false);
  eq('blank only', isBlankOnly(' \u3000 '), true);
  eq('blank turned draft', isBlankOnly(' hi'), false);
  eq('empty is not blank content', isBlankOnly(''), false);
  eq('retryable focus_lost', RETRYABLE.indexOf('focus_lost') >= 0, true);
  eq('draft not retryable', RETRYABLE.indexOf('draft') >= 0, false);
  eq('out_of_time not retryable', RETRYABLE.indexOf('out_of_time') >= 0, false);
  // A stand-in for the input box: its value, and how many times it was written.
  var fakeBox = function (v) {
    var box = { v: v, writes: 0 };
    box.el = { attributes: { byName: function (n) { return { value: function () {
      if (n === 'AXValue') return box.v;
      if (n === 'AXNumberOfCharacters') return box.v.length;
      if (n === 'AXPlaceholderValue') return '';
      return null; } }; } } };
    Object.defineProperty(box.el, 'value', { set: function (x) { box.writes++; box.v = x; } });
    return box;
  };
  var req = 'Answer with the word ok';
  // Budget gone before our first write, and a person has typed a matching prefix: nothing is touched.
  var f1 = fakeBox('Answer');
  stopBeforeReturn({ request: req, ownPath: null, composer: f1.el, wrote: false, put: [req] }, 'out_of_time', 'x', null);
  eq('no write before first write', [f1.v, f1.writes], ['Answer', 0]);
  // After our write, a matching PREFIX (not exactly what we set) is not ours while a person may have typed.
  idleNow = function () { return 0; };
  var f2 = fakeBox('Answer');
  stopBeforeReturn({ request: req, ownPath: null, composer: f2.el, wrote: true, wroteAt: Date.now() - 5000, put: [req] }, 'became_busy', 'x', null);
  eq('prefix is not exact', [f2.v, f2.writes], ['Answer', 0]);
  // A changed box is left alone.
  var f3 = fakeBox(req + ' and more');
  var r3 = stopBeforeReturn({ request: req, ownPath: null, composer: f3.el, wrote: true, put: [req] }, 'value_mismatch', 'x', null);
  eq('changed left alone', [f3.writes, r3.done, r3.retry], [0, true, false]);
  // Exactly what we set is cleared, and the try may be repeated.
  var f4 = fakeBox(req);
  var r4 = stopBeforeReturn({ request: req, ownPath: null, composer: f4.el, wrote: true, put: [req] }, 'became_busy', 'x', null);
  eq('own cleared', [f4.v, r4.retry], ['', true]);
  // Typed key by key, nothing posted yet, a person's matching prefix in the box: not touched.
  var f5 = fakeBox('Answer');
  stopBeforeReturn({ request: req, ownPath: null, composer: f5.el, wrote: true, put: [] }, 'focus_lost', 'x', null);
  eq('zero posted, nothing cleared', [f5.v, f5.writes], ['Answer', 0]);
  // Typed part way: a different (human) prefix is not the posted text.
  var f6 = fakeBox('Ans');
  stopBeforeReturn({ request: req, ownPath: null, composer: f6.el, wrote: true, put: [req.substring(0, 6)] }, 'focus_lost', 'x', null);
  eq('other prefix not cleared', [f6.v, f6.writes], ['Ans', 0]);
  // The residue record: never after a change, only the last verified remainder.
  eq('residue never on changed', verifiedResidue(false, { reason: 'changed', remaining: 3 }, 'Ans', 'Answer'), null);
  eq('residue exact remainder', verifiedResidue(false, { reason: 'focus_lost', remaining: 3 }, 'Ans', 'Answer'), 'Ans');
  eq('residue other text', verifiedResidue(false, { reason: 'focus_lost', remaining: 3 }, 'Abc', 'Answer'), null);
  eq('no residue when cleared', verifiedResidue(true, { reason: null, remaining: 0 }, '', 'Answer'), null);
  // The box changed from the judged value to a shorter prefix before the first Delete: no key, no record.
  var f7 = fakeBox('Ans');
  var d7 = deleteWithoutModifier(null, 0, f7.el, null, [], 'exact', 'Answer');
  eq('changed before first key', [d7.reason, d7.iterations, f7.writes, f7.v], ['changed', 0, 0, 'Ans']);
  eq('no residue from it', verifiedResidue(false, d7, 'Ans', 'Answer'), null);
  // value+keys: the app dropped the set value and kept only the tail we posted; nobody touched
  // keyboard or mouse since it was posted: that exact tail is ours, cleared, and may be retried.
  idleNow = function () { return 999; };
  var f8 = fakeBox('.');
  var r8 = stopBeforeReturn({ request: 'do it.', ownPath: null, composer: f8.el, wrote: true, put: ['do it.', 'do it'], tailPosted: '.', tailAt: Date.now() - 2000 }, 'value_mismatch', 'x', null);
  eq('posted tail cleared when nobody typed', [f8.v, r8.done, r8.retry], ['', false, true]);
  // Quiet clock, but zero keys posted: a matching dot is not ours.
  var f9 = fakeBox('.');
  var r9 = stopBeforeReturn({ request: 'do it.', ownPath: null, composer: f9.el, wrote: true, put: ['do it.', 'do it'] }, 'focus_not_taken', 'x', null);
  eq('zero posted, matching dot left alone', [f9.v, f9.writes, r9.done], ['.', 0, true]);
  // Quiet clock, key by key only, nothing posted yet: nothing was written, nothing is cleared.
  var f9b = fakeBox('.');
  stopBeforeReturn({ request: 'do it.', ownPath: null, composer: f9b.el, wrote: false, put: [] }, 'person_busy', 'x', null);
  eq('typed-only zero posts, nothing cleared', [f9b.v, f9b.writes], ['.', 0]);
  // Quiet clock, tail posted, but the box holds another piece of the task: left alone.
  var f9c = fakeBox('o it');
  var r9c = stopBeforeReturn({ request: 'do it.', ownPath: null, composer: f9c.el, wrote: true, put: ['do it.', 'do it'], tailPosted: '.', tailAt: Date.now() - 2000 }, 'value_mismatch', 'x', null);
  eq('interior piece left alone', [f9c.v, f9c.writes, r9c.done], ['o it', 0, true]);
  // Somebody used the keyboard or mouse after the tail was posted: left alone.
  idleNow = function () { return 1; };
  var f10 = fakeBox('.');
  stopBeforeReturn({ request: 'do it.', ownPath: null, composer: f10.el, wrote: true, put: ['do it.'], tailPosted: '.', tailAt: Date.now() - 3000 }, 'value_mismatch', 'x', null);
  eq('person active, tail left alone', [f10.v, f10.writes], ['.', 0]);
  // The idle clock cannot be read: not provable, left alone.
  idleNow = function () { return null; };
  var f11 = fakeBox('.');
  stopBeforeReturn({ request: 'do it.', ownPath: null, composer: f11.el, wrote: true, put: ['do it.'], tailPosted: '.', tailAt: Date.now() - 3000 }, 'value_mismatch', 'x', null);
  eq('no clock, tail left alone', [f11.v, f11.writes], ['.', 0]);
  // A dropped set value found after typing or after the idle wait (same handler): the first switches
  // to key by key and may be retried; the second may not.
  idleNow = function () { return 999; };
  TYPED_ONLY = false; MISMATCH_RETRY_USED = false;
  var f12 = fakeBox('.');
  var r12 = afterTypedMismatch({ request: 'do it.', ownPath: null, composer: f12.el, wrote: true, put: ['do it.', 'do it'], tailPosted: '.', tailAt: Date.now() - 2000 }, {}, 'value+keys', '.', 'after the idle wait');
  eq('first mismatch: typed, retry', [TYPED_ONLY, r12.retry, f12.v], [true, true, '']);
  var f13 = fakeBox('.');
  var r13 = afterTypedMismatch({ request: 'do it.', ownPath: null, composer: f13.el, wrote: true, put: ['do it.', 'do it'], tailPosted: '.', tailAt: Date.now() - 2000 }, {}, 'value+keys', '.', 'after the idle wait');
  eq('second mismatch: no retry', r13.retry, false);
  TYPED_ONLY = false; MISMATCH_RETRY_USED = false;
  idleNow = function () { return personIdleSeconds(); };
  // A blank box that became a draft is judged on the value now.
  eq('stale blank now a draft', isRecordedRest(' hi', null) || isBlankOnly(' hi'), false);
  return emit({ ok: fails.length === 0, fails: fails });
}

// ---- type-test and value tests (probe helpers) -----------------------------
// type-test: type text with no Return, read back only lengths and the
// line-break count, and leave it in the box for a person to look at.
function typeTest(mode) {
  var text = readStdin();
  if (!text) return refuse('no_request', 'no text on stdin');
  var p = prepare(true);
  if (p.refusal) return p.refusal;
  var se = p.se, pid = p.pid, composer = p.composer;
  var frontBefore = frontApp(se), seen = [frontBefore];
  var focus = takeFocus(composer);
  if (!focus.ok) return refuse('focus_not_taken', 'AXFocused did not read true within 0.5 s' + (focus.error ? ' (' + focus.error + ')' : ''), false, { front_before: frontBefore });
  var bad;
  if (mode === '--shift-return') {
    var cut = text.indexOf('\n');
    var first = cut < 0 ? text : text.substring(0, cut);
    var second = cut < 0 ? '' : text.substring(cut + 1);
    bad = typeText(se, pid, composer, first, frontBefore, seen);
    if (!bad) {
      bad = stillSafe(se, composer, frontBefore, seen);
      if (!bad) postKey(pid, 36, FLAG_SHIFT);
      delay(0.1);
    }
    if (!bad && second) bad = typeText(se, pid, composer, second, frontBefore, seen);
  } else {
    bad = typeText(se, pid, composer, text, frontBefore, seen);
  }
  delay(0.3);
  var back = valueOf(composer);
  var out = { ok: !bad, focus_before: p.focus_before, cleared_blank: p.cleared_blank, mode: mode || '--newline', stopped: bad || null, typed_units: text.length,
              readback_units: back === null ? null : back.length,
              readback_newlines: back === null ? null : back.split('\n').length - 1,
              exact: back === text, front_before: frontBefore, front_seen: seen,
              front_after: frontApp(se) };
  return emit(out);
}

// clear-exact: expected text on stdin. Clears the box (Delete, no modifier,
// once per character) only when it holds exactly that text, Skydive is idle
// and the composer has focus. Command-A+Delete is not used: measured on a
// real machine as not working on this Skydive build.
function clearExact() {
  var expected = readStdin();
  var p = prepare(false);
  if (p.refusal) return p.refusal;
  var cur = valueOf(p.composer);
  if (cur !== expected) return refuse('draft', 'the box does not hold exactly the text we typed; left alone');
  var focus = takeFocus(p.composer);
  if (!focus.ok) return refuse('focus_not_taken', 'AXFocused did not read true within 0.5 s', true);
  var frontBefore = frontApp(p.se), seen = [frontBefore];
  var bad = stillSafe(p.se, p.composer, frontBefore, seen);
  if (bad) return refuse(bad, 'no key sent', true, { front_seen: seen });
  var del = deleteWithoutModifier(p.se, p.pid, p.composer, frontBefore, seen, 'exact', expected);
  return emit({ ok: true, cleared: boxState(p.composer).state === 'empty', delete: del, front_seen: seen });
}

// clear-box <save-file>: the explicit "clear". Whatever is in the box is first written to
// <save-file> (0600, inside the member's 0700 state folder) and read back; only then is the box
// cleared, by value first, then by Delete keys if the value did not take. The output gives
// lengths and the file, never the text.
function clearBox(savePath) {
  var p = prepare(false);
  if (p.refusal) return p.refusal;
  var cur = valueOf(p.composer);
  if (cur === null) return refuse('box_unclear', 'the input box could not be read');
  if (p.box.state === 'empty' || cur === '') return emit({ ok: true, cleared_units: 0, saved: null });
  if (!writePrivate(savePath, cur)) return refuse('not_saved', 'the text could not be saved first, so the box was left alone');
  // Read again right before clearing: only exactly what was saved is cleared.
  if (valueOf(p.composer) !== cur) return refuse('changed', 'the box changed while its text was being saved; left as it is', false, { saved: savePath });
  var sv = setValue(p.composer, '');
  var how = 'value';
  if (!(sv.ok && boxState(p.composer).state === 'empty')) {
    var now = valueOf(p.composer);
    if (now !== cur) return refuse('changed', 'the box changed while clearing; left as it is', false, { saved: savePath });
    var fz = takeFocus(p.composer);
    if (!fz.ok) return refuse('focus_not_taken', 'the box would not take the focus for clearing', false, { saved: savePath });
    var f0 = frontApp(p.se), seen0 = [f0];
    var del = deleteWithoutModifier(p.se, p.pid, p.composer, f0, seen0, 'exact', cur);
    how = 'keys';
    if (!del.ok) return refuse('not_cleared', 'clearing stopped (' + del.reason + ')', false, { saved: savePath, remaining: del.remaining });
  }
  return emit({ ok: boxState(p.composer).state === 'empty', cleared_units: cur.length, how: how, saved: savePath });
}

function valueSet() {
  var p = prepare(true);
  if (p.refusal) return p.refusal;
  var focus = takeFocus(p.composer);
  var before = attr(p.composer, 'AXFocused');
  var err = null;
  try { p.composer.value = 'agmsg'; } catch (e) { err = String(e && e.message ? e.message : e); }
  delay(0.2);
  var back = valueOf(p.composer);
  return emit({ ok: err === null, focused_when_set: before, focus_taken: focus.ok, set_error: err, readback_units: back === null ? null : back.length, readback_is_word: back === 'agmsg' });
}

function valueClear() {
  var p = prepare(false);
  if (p.refusal) return p.refusal;
  var cur = valueOf(p.composer);
  if (cur !== 'agmsg' && cur !== '') return refuse('draft', 'the box holds something other than our word; left alone');
  try { p.composer.value = ''; } catch (e) { return refuse('ui_error', String(e), true); }
  delay(0.2);
  return emit({ ok: true, cleared: boxState(p.composer).state === 'empty' });
}

// ---- list: elements, never text content --------------------------------------
function listElements() {
  var se = Application('System Events');
  var procs;
  try { procs = skydiveProcesses(se); } catch (e) { var c = classifyError(e); return refuse(c.reason, c.detail); }
  if (procs.length !== 1) return refuse('closed', 'Skydive is not running exactly once');
  var proc = procs[0];
  var out = { mode: 'list', elements: [] };
  try {
    var wins = proc.windows();
    for (var w = 0; w < wins.length; w++) {
      (function (wi) {
        walk(wins[wi], 0, function (el) {
          var role = safe(function () { return el.role(); }, null);
          var o = { window: wi, role: role, subrole: safe(function () { return el.subrole(); }, null),
                    description: safe(function () { return el.description(); }, null),
                    enabled: safe(function () { return el.enabled(); }, null),
                    focused: attr(el, 'AXFocused'),
                    actions: safe(function () { return el.actions().map(function (a) { return a.name(); }); }, []) };
          if (role === 'AXButton') o.title = safe(function () { return el.title(); }, null);
          if (role === 'AXTextArea' || role === 'AXTextField') {
            var v = valueOf(el);
            o.empty = v === null ? null : v === '';
            o.chars = v === null ? null : v.length;
            o.value_settable = safe(function () { return el.attributes.byName('AXValue').settable(); }, null);
            o.focused_settable = safe(function () { return el.attributes.byName('AXFocused').settable(); }, null);
          }
          out.elements.push(o);
        });
      })(w);
    }
  } catch (e) { var k = classifyError(e); return refuse(k.reason, k.detail); }
  return emit(out);
}

// Any error not caught further down still answers with JSON, so the adapter can say what happened
// (most often macOS Accessibility not allowed for the process that runs it). After a send was
// attempted it can only be uncertain.
function run(argv) {
  try { return runMode(argv); } catch (e) {
    var k = classifyError(e);
    if (SENT) return emit({ ok: false, state: 'uncertain', reason: 'uncertain', detail: k.detail, text_left: false });
    return refuse(k.reason, k.detail);
  }
}

function runMode(argv) {
  var mode = argv[0] || '';
  // Test only: throws the way macOS does without Accessibility, before any UI call.
  if (mode === 'throw-test') throw new Error('osascript is not allowed assistive access. (-25211)');
  if (mode === 'probe') return probe();
  if (mode === 'list') return listElements();
  if (mode === 'submit') return submit(argv[1] || null, Number(argv[2] || 0));
  if (mode === 'clear-box') return clearBox(argv[1] || null);
  if (mode === 'selftest') return selftest();
  if (mode === 'type-test') return typeTest(argv[1] || '--newline');
  if (mode === 'clear-exact') return clearExact();
  if (mode === 'value-set') return valueSet();
  if (mode === 'value-clear') return valueClear();
  return emit({ ok: false, reason: 'usage', detail: 'probe | list | submit [own-rest-file [budget-s]] | clear-box <save-file> | type-test [--newline|--shift-return] | clear-exact | value-set | value-clear' });
}
