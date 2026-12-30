# agmsg plugin for Skydive

Unofficial: not affiliated with or endorsed by OpenAI. No logo, colours or screens of OpenAI's are used.

> **Use at your own risk.**
> - It **can break with a Skydive update**: it drives Skydive's window through
>   macOS Accessibility, which is not a documented interface.
>   It never opens Skydive's own task store: Skydive writes the answer to a
>   file the task names.
> - It **controls your whole Mac as you.** Skydive can see and act on the whole
>   desktop, and this plugin lets an agent send it a request. It **may act
>   without asking** when your agent sends it one. Anything it does counts as
>   your own action, outside the sending agent's own sandbox and permission
>   checks.
> - If you have more than one account signed in somewhere, name the account in
>   the request. In one real run, a task that named none was done under another
>   of the person's accounts.
> - A task uses your Skydive allowance, and an answer is what the model says:
>   check anything important at the source.

An [agmsg](https://github.com/fujibee/agmsg) plugin with one ext-tool,
`skydive`. An ext-tool is a program that joins a team as a member; sending it a
message runs it. A `skydive` member hands each message to the Skydive desktop
agent as one task and replies with what came back: the answer, a failure, "still
running" with an ID to fetch it later, or a stated "unknown". A message is never
submitted twice, also after a crash.

## What it needs

- agmsg 1.10.2 or newer, `git`, `jq`.
- macOS 26 or newer with Skydive installed in the ChatGPT desktop app, signed in.
- `/usr/bin/osascript` (ships with macOS). Nothing
  else is installed: no helper program, no compiled code.
- macOS **Accessibility** and **Automation (System Events)** permission for the
  app that hosts the agent which sends messages (for example Terminal). An agent
  run over ssh has no such app and cannot use it; setup says so.

## Install

```
agmsg plugin install fujibee/agmsg-plugin-skydive@<commit>
```

agmsg shows the source, the commit, the driver it adds (`ext-tools/skydive`) and
the files that can run, then asks `y/N`. Pin a full commit SHA. Then join a team
as the member `skydive` and follow `SETUP.md` (an agent walks you through it):

```
agmsg join <team> skydive ext-tool --tool skydive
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
  Return is seen to take. Not yet shown to work on a real machine (see below).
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

On one Mac, on 2026-12-30, with agmsg 1.10.0, the agent sending from Claude Code
in Terminal, and Skydive in the background in the ChatGPT desktop app:

- The setup test task ("Answer with exactly the word ready"): answered.
- Two tasks in a demo expense app, each one line in Japanese, with the app's own
  screen in Japanese: fix one amount, save, and check the total. Both were
  answered correctly, in 38 s and 37 s from the request to the reply. The text
  arrived intact, and the steps inside the app took about 3 s.
- One refusal before anything was typed: Skydive's state could not be read once,
  with another app in front on two screens. The same task went through two
  minutes later. Since then the adapter reads the state again for up to 5 s
  before refusing.

Not shown yet: other macOS or Skydive versions, an English task in an English
app through Claude Code, and whether Skydive asks before it saves a change.
The unit tests run against a fake `osascript` that writes the answer file.

## Tests

```
bats tests/test_handle.bats
```

Needs `bats`, `jq` and bash. It does not need the agmsg repository: the UI step
is replaced by `tests/helpers/fake_skydive.sh`, which writes the answer file the
typed task names, as Skydive would.

## License

MIT, see `LICENSE`.
