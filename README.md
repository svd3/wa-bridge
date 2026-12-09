# wa-bridge: answer WhatsApp with Claude Code

Links to your WhatsApp as a linked device. Messages from the chats you choose
are answered by a Claude Code session running on your machine: as drafts in
your own "message yourself" chat, or, if you allow it, sent straight back
when the reply is clear.

```
chosen chats → WhatsApp → listen.ts (queue, short quiet wait per chat)
                               │ one batch at a time, in order
                               ▼
                 one long-running `claude -p` session (playbook.md)
                               │ say.ts
                               ▼
            your "message yourself" chat   (or the chat itself, in send mode)
```

## Setup

You need [Bun](https://bun.sh) and [Claude Code](https://claude.com/claude-code), installed and logged in.

```
git clone <this repo> ~/wa-bridge && cd ~/wa-bridge
bun install
bun setup.ts
```

The wizard:

1. shows a QR code: scan it in WhatsApp → Settings → Linked devices → Link a device;
2. asks your name and the folder Claude works in (its files and `CLAUDE.md` are what it knows);
3. lists your groups and recent chats: pick by number, add phone numbers, or say `dms`, `groups`, `all`;
4. asks how replies go out: **drafts only**, or **send when clear**;
5. saves `config.json` and, on macOS, installs a background service that starts at login.

Run `bun setup.ts` again any time to change an answer; the phone stays linked.

## How it answers

- Every chosen chat shares **one Claude session** that never ends. Batches
  are answered one at a time, in the order they arrived, each labelled with
  its chat, plus that chat's **last 24 hours** for context.
- Each reply starts with a tag: `[send]` (clear, safe to go out) or `[draft]`
  (you should look first). In drafts mode everything comes to you. In send
  mode `[send]` replies go to the chat, with a copy in your own chat.
- Nothing to answer ("thanks", 👍) gets no reply. In groups it only answers
  when you're addressed or asked something.
- Lines starting `for you:` are notes to you and never go to the chat.

## Never misses a message

- Every incoming message is written to `state/queue.jsonl` before anything
  else, and marked done only after its batch ran. A crash or restart replays
  what's left.
- Messages that arrive while the computer sleeps or is offline are delivered
  by WhatsApp on reconnect and picked up from the last sync time.
- Waking from sleep forces a fresh connection.
- Logs, the queue and the message log keep 7 days.

## Customize

- `playbook.md` is the general behaviour. Put your own rules in
  `playbook.local.md` (not committed); it's appended after the playbook.
  `{{OWNER}}` and `{{SAY}}` are filled in for you.
- `config.json` (written by setup): `model`, `batchMs` (quiet wait before
  answering, default 60s), `port`, and `extraTools` for more Claude Code
  permissions, e.g. `"Bash(bun /path/to/wa-bridge/db.ts:*)"` for read-only
  SQL against `SUPABASE_DB_URL` in your work folder's `.env.local`.
- `bun dry-run.ts "a message"` runs one turn without WhatsApp and prints
  what would be sent (`DRY_RUN_FROM="Alex"` sets the sender).

## Guardrails

- The session can only read files (Read, Grep, Glob), call `say.ts`, and
  whatever you add in `extraTools`. Edits are blocked.
- Linking through an unofficial WhatsApp client is against WhatsApp's terms;
  an account ban is possible. Use at your own risk.
- Each batch is a Claude Code turn and counts toward your plan's usage.
