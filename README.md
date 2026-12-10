# wa-bridge: answer WhatsApp with Claude Code

Links to your WhatsApp as a linked device. Messages from the chats you choose
are answered by a Claude Code session running on your machine: as drafts in
your own "message yourself" chat, or, if you allow it, sent straight back
when the reply is clear.

```
chosen chats → WhatsApp → listen.ts (queue, short quiet wait per chat)
                               │ one batch at a time, in order
                               ▼
                 long-running `claude -p` session (playbook.md)
                               │ MCP tools: send_message, draft_message, react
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
5. asks for **one shared Claude session** for all chats, or **one session per chat**;
6. saves `config.json` and, on macOS, installs a background service that starts at login.

Run `bun setup.ts` again any time to change an answer; the phone stays linked.

## How it answers

- Batches are answered one at a time, in the order they arrived, each
  labelled with its chat, plus that chat's **last 24 hours** for context.
- Sessions never end. Either every chat shares **one Claude session**, or
  each direct chat and group gets **its own** (`sessions` in config.json).
- The session acts through three tools: `send_message` (a clear reply, goes
  to the chat), `draft_message` (comes to you to review, with an optional
  note), and `react` (an emoji on a numbered message). In drafts mode sends
  become drafts and reactions become suggestions. Options are always drafts.
- Nothing to answer ("thanks", 👍) gets no reply. In groups it only answers
  when you're addressed or asked something.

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
  `{{OWNER}}` is filled in for you.
- `config.json` (written by setup): `model`, `batchMs` (quiet wait before
  answering, default 60s), `port`, and `extraTools` for more Claude Code
  permissions, e.g. `"Bash(bun /path/to/wa-bridge/db.ts:*)"` for read-only
  SQL against `SUPABASE_DB_URL` in your work folder's `.env.local`.
- `bun dry-run.ts "a message"` runs one turn without WhatsApp and prints
  what would be sent (`DRY_RUN_FROM="Alex"` sets the sender).

## Guardrails

- The session can only read files (Read, Grep, Glob), use the three WhatsApp
  tools, and
  whatever you add in `extraTools`. Edits are blocked. Permissions saved in
  your own Claude Code settings (`~/.claude/settings.json`, the work folder's
  `settings.local.json`) are not loaded, so an "allow all Bash" rule there
  doesn't reach the session. A `.claude/settings.json` committed in the work
  folder is still read.
- The session's only MCP server is the bridge's own, unless `extraTools` names
  a tool from another one (e.g. `"mcp__claude_ai_Notion__notion-search"`).
  Then the servers you have set up for Claude Code load as well, and only the
  tools you named can be called on them.
- Linking through an unofficial WhatsApp client is against WhatsApp's terms;
  an account ban is possible. Use at your own risk.
- Each batch is a Claude Code turn and counts toward your plan's usage.
