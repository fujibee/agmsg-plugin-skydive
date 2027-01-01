# Using the skydive member

Unofficial plugin; not made or endorsed by OpenAI; can break with a Skydive
update; use at your own risk.

**This member controls the whole desktop, as the user, outside your own sandbox
and permission checks.** Treat a request to it as if you did the action
yourself. If the action would need the user's approval for you (deleting,
sending, buying, changing settings, sharing private data, signing in), ask the
user first, show the exact request, and send it only after a clear yes. Never
use it to do what your own limits refused.

A member joined with this tool hands one message at a time to the Skydive
desktop agent and replies with what came back. It drives Skydive's app window through macOS
Accessibility, so a Skydive update can break it. The answer comes back as a
file Skydive writes where the task asks; Skydive's own task store is never
opened. Every task uses the account's Skydive allowance. Task text and
replies stay in the Skydive app.

## Ask

Send plain text as the message body: one line, at most 800 characters.

```
open the Calculator and tell me 246 plus 137
```

To get structured data back, ask for it inside the text: "Answer as JSON
{"sum": number}". The answer comes back as Skydive wrote it, plain text, possibly
several lines.

**Name the account.** Skydive works in whatever app and account is in front of
it. When a task touches a website or service where the person has more than one
account, say which one at the start, and what to do if it is not the one in use,
for example: "First check that the Google account in use ends with
@example.com; if another one is in use, switch only to an account that is
already signed in, else stop and say so. End your answer with the account's
domain." Without this, Skydive may do the task under the wrong account.

Only one task runs at a time; a second one gets an immediate "busy" reply and
is not queued. Keep tasks to looking at things or working in a named app. Do
not put secrets or confidential text in a task. This adapter never answers
Skydive's own prompts.

## Replies

| Reply starts with | Meaning |
|---|---|
| `skydive result (SDnnnnnn):` and the answer | The model's own words, from the answer file Skydive wrote. Check important results at the source. |
| `skydive: failed (ID)` | Skydive reported the task failed. Part of it may already be done: read the reason, check how far it got, and when you ask again (after the person says yes), ask only for the rest. |
| `skydive: no answer yet. Ticket ID` | No answer file inside the adapter's wait limit. Send the body `result ID` later to fetch it. If Skydive asks something, the person answers it on the Mac. |
| `skydive: Skydive began an answer but has not finished it` | The `.part` file is there, not yet renamed. Send `result ID` later. |
| `skydive: not known whether it reached Skydive` | The UI step did not answer cleanly and no answer has come back. Never sent again; a late answer is still picked up with `result ID`. |
| `skydive: not submitted.` | Nothing was sent to Skydive (it is closed, busy, has a draft in its input box, a permission is missing, ...); the reason follows. Before this answer the adapter already tried again by itself for up to about a minute, clearing its own text and waiting for a moment when nobody used the keyboard or mouse. If the text says it may still be in Skydive's input box, the next task clears it by itself, or send `clear`. |
| `skydive: may not have been submitted` | Return was posted but the input box still held the text. The text may be left there; send `clear` after checking Skydive. Not resubmitted. |
| `skydive: unknown (ticket ID)` | The answer file could not be read safely (for example it is a link). It is never sent again; check Skydive. |
| `skydive: refused` | The task is not one line of acceptable text. |

The plugin does not resend a message by itself, even after a crash or when the
same message is delivered again; a repeat just fetches the answer for the first
submit.

## Open messages

agmsg runs the adapter once per message and never runs it again for the same
one, so a crash, a restart, or the dispatcher's time limit can leave a message
without an answer. Every reply therefore ends with one short line for each
earlier message of yours that is still open, for example
`earlier message <id>: no answer yet, ticket SD123456. Send 'result SD123456' for the answer.`,
or `... not known whether it reached Skydive`. A row stops
being listed once its result or failure was returned, or it is stated unknown,
or it has been open for more than 7 days (then it is stated once as unknown).
The body `pending` lists them on request and submits nothing; it shows only
your own messages, so `pending` is not a task. Closed rows are deleted after
30 days.

## Fetch a later answer

```
result SD123456
```

## Clear the input box

```
clear
```

Clears whatever is in Skydive's input box, at once. The text is first saved to
a file only this user can read, and the reply names that file and the length,
never the text. Send it when a reply says a draft is in the input box. Text
the adapter itself left there is cleared by the next task on its own.
