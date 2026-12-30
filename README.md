# agmsg plugin for Skydive

> Unofficial: not affiliated with or endorsed by OpenAI. It controls your Mac as
> you, through Skydive. Use at your own risk.

An [agmsg](https://github.com/fujibee/agmsg) plugin with one ext-tool,
`skydive`. An ext-tool is a program that joins a team as a member; sending it a
message runs it. A `skydive` member hands each message to the Skydive desktop
agent as one task and replies with what came back: the answer, a failure, "no
answer yet" with an ID to fetch it later, or a stated "unknown". The plugin does
not resend a message by itself, even after a crash. Name the account in a task
when more than one is signed in.

## What it needs

- agmsg 1.10.0 or newer, `git`, `jq`.
- macOS 26 or newer with Skydive installed in the ChatGPT desktop app, signed in.
- `/usr/bin/osascript` (ships with macOS). Nothing
  else is installed: no helper program, no compiled code.
- macOS **Accessibility** and **Automation (System Events)** permission for the
  app that hosts the agent which sends messages (for example Terminal). An agent
  run over ssh has no such app and cannot use it; setup says so.

## Install

The easiest way is to ask your agent in plain words, in a session where agmsg
works, for example: "Install the agmsg plugin
fujibee/agmsg-plugin-skydive@<commit> and add Skydive to my team." The agent
shows what the plugin adds and asks before anything is installed.

To install it yourself from a terminal (no `agmsg` on your PATH is needed):

```
npx agmsg plugin install fujibee/agmsg-plugin-skydive@<commit>
```

agmsg shows the source, the commit, the driver it adds (`ext-tools/skydive`) and
the files that can run, then asks `y/N`. Pin a full commit SHA. Then ask your
agent to join it to a team, for example: "Add skydive to the team <team>." The
agent follows `SETUP.md` with you. What it runs is:

```
bash ~/.agents/skills/agmsg/scripts/join.sh <team> skydive ext-tool --tool skydive
```

Setup is `check app`, `check accessibility`, `save`, and one real, harmless
`test` task that you agree to first.

## How it works

- Submit: `submit.js` (run by `osascript -l JavaScript`) checks that Skydive runs
  once and is idle, finds the input box, refuses if a draft is in it, asks for the
  keyboard focus on the box and refuses unless it reads back as taken, then types
  the task as Unicode key events posted to Skydive's own process (16 UTF-16 units
  per event, 25 ms apart; Skydive stays in the background). Before each piece it
  checks that the front app and the focus are unchanged. It reads the box back,
  and posts one Return only if the text is exact. It claims "submitted" only after
  Return is seen to take.
- Answer: the typed task asks Skydive to write its answer as plain text into
  `<answers>/<tag>.part` and rename it to `<tag>.txt` (`FAIL <reason>` if it
  cannot finish). The answers folder is the member's own (mode 0700, never a
  link). The file is read only if it is a plain file of this user, at most
  64 KB, with control characters other than tab and line break removed, and it
  is never run. Skydive's own task store is never opened. Without the file the
  reply says "no answer yet"; a late answer is picked up with `result ID`.
- Ledger: one row per message, written before anything is typed. After a crash,
  or when agmsg never runs a message again, the sender sees open messages at the
  end of every reply, and `pending` lists them. Nothing is resubmitted.
- A task is one line, at most 800 characters (constants in `_lib.sh`).

## What we measured

On one Mac, on 2026-12-30, with agmsg 1.10.0 and Skydive in the background in
the ChatGPT desktop app.

On rehearsal builds of this plugin, sending from Claude Code in Terminal: four
tasks in a demo expense app (fix one amount, save, check the total), two in
Japanese and two in English, each in an app screen of the same language.

- All four were answered correctly, 37 s to 49 s from the request to the reply.
  The text arrived intact in both languages.
- Before those, one task was refused before anything was typed, because
  Skydive's state could not be read once. The same task went through two
  minutes later. Since then the plugin reads the state again for up to 5 s
  before refusing.

On the published commit, sending from Claude Code: one browser task (pressing
one button on a signed-in web page), answered correctly in 40 s.

Not shown yet: other macOS or Skydive versions, and whether Skydive asks before
it saves a change. The unit tests run against a fake `osascript` that writes the
answer file.

## Tests

```
bats tests/test_handle.bats
```

Needs `bats`, `jq` and bash. It does not need the agmsg repository: the UI step
is replaced by `tests/helpers/fake_skydive.sh`, which writes the answer file the
typed task names, as Skydive would.

## License

MIT, see `LICENSE`.
