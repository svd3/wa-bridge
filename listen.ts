#!/usr/bin/env bun
/**
 * WhatsApp → Claude Code bridge.
 *
 * Links to your WhatsApp as a companion device (setup.ts does the QR scan and
 * writes config.json). Messages from the chosen chats are batched per chat for
 * a short quiet period, then handed one batch at a time, in order, to a single
 * long-running Claude Code session. The session answers through say.ts: to
 * your own "message yourself" chat, or, in send mode, straight to the chat
 * when the reply is clear.
 *
 * Nothing is lost across a crash, restart or sleep:
 * 1. Every message is appended to state/queue.jsonl before anything else, and
 *    a batch is marked in state/done.log only after its run; startup replays
 *    whatever is queued but not done.
 * 2. Messages WhatsApp delivers on reconnect (sent while offline) are taken
 *    like live ones, back to the last sync time; ids already queued are skipped.
 * 3. A wake from sleep drops the connection and opens a fresh one.
 */
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSession, type ChatContext } from "./session";
import { isOption, startToolServer } from "./say-server";
import { BRIDGE_DIR, HISTORY_FILE, RUNS_DIR, STATE_DIR, appendHistory, ensureStateDirs, isConfigured, listens, loadConfig, readHistory, type HistoryEntry } from "./shared";
import { DisconnectReason, chatName as knownChatName, createSocket, fetchGroups, isGroupJid, isIgnoredJid, jidNormalizedUser, printQr, type Socket, type WAMessage } from "./wa";

if (!isConfigured()) {
  if (!process.stdin.isTTY) {
    console.error("wa-bridge is not set up yet. Run `bun setup.ts` in a terminal.");
    process.exit(1);
  }
  const setup = Bun.spawn(["bun", `${BRIDGE_DIR}/setup.ts`, "--no-start"], { stdio: ["inherit", "inherit", "inherit"] });
  if ((await setup.exited) !== 0 || !isConfigured()) process.exit(1);
}

const config = loadConfig();
const log = (...parts: unknown[]): void => console.error(`[wa-bridge ${new Date().toLocaleString()}]`, ...parts);

const QUEUE = join(STATE_DIR, "queue.jsonl");
const DONE = join(STATE_DIR, "done.log");
const SYNC = join(STATE_DIR, "last-sync.json");
const RETENTION_MS = 7 * 24 * 60 * 60_000;
const COMPACT_EVERY_MS = 6 * 60 * 60_000;
const SYNC_EVERY_MS = 60_000;
const SYNC_OVERLAP_S = 600;
const TICK_MS = 30_000;
const SLEEP_GAP_MS = 90_000;

ensureStateDirs();

let sock: Socket | null = null;
let connected = false;
let reconnectDelay = 2_000;
/** Ids of messages the bridge sent itself, so their echo isn't recorded as the owner's. */
const ownSent = new Set<string>();

/** Your own "message yourself" chat. WhatsApp refuses it at the phone address on accounts moved to hidden ids (lid). */
function notesJid(): string {
  const user = sock?.user as { id?: string; lid?: string } | undefined;
  const me = user?.lid ?? user?.id;
  if (!me) throw new Error("not connected yet");
  return jidNormalizedUser(me);
}

function ownAddresses(): string[] {
  const user = sock?.user as { id?: string; lid?: string } | undefined;
  return [user?.id, user?.lid].filter((v): v is string => Boolean(v)).map((j) => jidNormalizedUser(j));
}

async function send(jid: string, text: string): Promise<void> {
  if (!sock) throw new Error("WhatsApp not connected");
  const sent = await sock.sendMessage(jid, { text });
  if (sent?.key.id) ownSent.add(sent.key.id);
}

// ─── write-ahead log ────────────────────────────────────────────────
interface Incoming {
  id: string;
  chat: string;
  chatName: string;
  isGroup: boolean;
  fromName: string;
  text: string;
  at: string;
  /** The message's own WhatsApp address and author, needed to react to it. */
  remoteJid?: string;
  participant?: string;
}
/** A line per message: done (answered or skipped), or one failed attempt. */
interface DoneLine { id: string; at: string; attempt?: true; detail?: string }
const MAX_ATTEMPTS = 3;

const readLines = <T>(file: string): T[] =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : [];

const seen = new Set(readLines<Incoming>(QUEUE).map((m) => m.id));

function attemptsOf(id: string): number {
  return readLines<DoneLine>(DONE).filter((d) => d.id === id && d.attempt).length;
}

function pendingByChat(): Map<string, Incoming[]> {
  const done = new Set(readLines<DoneLine>(DONE).filter((d) => !d.attempt).map((d) => d.id));
  const out = new Map<string, Incoming[]>();
  for (const m of readLines<Incoming>(QUEUE)) {
    if (done.has(m.id)) continue;
    out.set(m.chat, [...(out.get(m.chat) ?? []), m]);
  }
  return out;
}

function markDone(ids: string[]): void {
  const at = new Date().toISOString();
  appendFileSync(DONE, ids.map((id) => JSON.stringify({ id, at } satisfies DoneLine)).join("\n") + "\n");
}

function markAttempt(ids: string[], detail: string): void {
  const at = new Date().toISOString();
  appendFileSync(DONE, ids.map((id) => JSON.stringify({ id, at, attempt: true, detail } satisfies DoneLine)).join("\n") + "\n");
}

function rewrite(file: string, lines: unknown[]): void {
  writeFileSync(`${file}.tmp`, lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length ? "\n" : ""));
  renameSync(`${file}.tmp`, file);
}

function compact(): void {
  const cutoff = Date.now() - RETENTION_MS;
  const doneLines = readLines<DoneLine>(DONE);
  const done = new Set(doneLines.filter((d) => !d.attempt).map((d) => d.id));
  const keep = readLines<Incoming>(QUEUE).filter((m) => !done.has(m.id) || Date.parse(m.at) >= cutoff);
  const kept = new Set(keep.map((m) => m.id));
  rewrite(QUEUE, keep);
  rewrite(DONE, doneLines.filter((d) => kept.has(d.id)));
  rewrite(HISTORY_FILE, readHistory().filter((e) => Date.parse(e.at) >= cutoff));
  let removed = 0;
  for (const dir of [RUNS_DIR, join(RUNS_DIR, "dry-run")]) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      const stat = statSync(p);
      if (stat.isFile() && stat.mtimeMs < cutoff) { unlinkSync(p); removed += 1; }
    }
  }
  log(`compacted: ${keep.length} queued kept, ${removed} run logs removed`);
}

// ─── last sync: messages older than this are history, not new ──────
const readSync = (): number | null => (existsSync(SYNC) ? (JSON.parse(readFileSync(SYNC, "utf8")) as { ts: number }).ts : null);
const writeSync = (): void => {
  const ts = Date.now() / 1000;
  writeFileSync(SYNC, JSON.stringify({ ts, at: new Date(ts * 1000).toISOString() }));
};
// Fixed at startup: a socket that silently died mid-run can't have moved it past what it missed.
const syncFloor = (readSync() ?? Date.now() / 1000) - SYNC_OVERLAP_S;
const oldestAccepted = (): number => Math.max(syncFloor, (Date.now() - RETENTION_MS + 60 * 60_000) / 1000);

// ─── the session's tools (mcp.ts → tool server → here) ──────────────
interface RunState { chat: ChatContext; batch: Incoming[] }
let current: RunState | null = null;

const quote = (text: string): string => `"${text.length > 60 ? `${text.slice(0, 57)}…` : text}"`;
const now = (): string => new Date().toISOString();

/** Reply where the chat's latest message came from: WhatsApp may address a chat by phone or by hidden id. */
function replyJid(): string {
  const { batch } = run();
  return batch[batch.length - 1].remoteJid ?? batch[batch.length - 1].chat;
}

function run(): RunState {
  if (!current) throw new Error("no batch in progress");
  return current;
}

async function draft(text: string, note?: string): Promise<string> {
  const { chat } = run();
  await send(notesJid(), `↪ ${chat.name} [draft]\n${text}${note ? `\n\nfor you: ${note}` : ""}`);
  appendHistory({ at: now(), who: "claude", text: `(draft) ${text}`, chat: chat.key });
  return "drafted to the owner's own chat";
}

async function sendReply(text: string): Promise<string> {
  const { chat } = run();
  if (config.mode === "drafts") return `${await draft(text)} (drafts mode: nothing is sent directly)`;
  if (isOption(text)) return `${await draft(text)} (options are always drafts)`;
  await send(replyJid(), text);
  appendHistory({ at: now(), who: "claude", text, chat: chat.key });
  await send(notesJid(), `↪ ${chat.name} [sent]\n${text}`);
  return "sent";
}

async function react(ref: number, emoji: string): Promise<string> {
  const { chat, batch } = run();
  const m = batch[ref - 1];
  if (!m) throw new Error(`no message #${ref} in this batch (1–${batch.length})`);
  if (config.mode === "drafts") {
    await send(notesJid(), `↪ ${chat.name} [suggested reaction]\nreact ${emoji} to ${m.fromName}: ${quote(m.text)}`);
    return "suggested to the owner (drafts mode)";
  }
  if (!sock) throw new Error("WhatsApp not connected");
  const remoteJid = m.remoteJid ?? m.chat;
  await sock.sendMessage(remoteJid, { react: { text: emoji, key: { remoteJid, id: m.id, fromMe: false, participant: m.participant } } });
  appendHistory({ at: now(), who: "claude", text: `(reacted ${emoji} to ${quote(m.text)})`, chat: chat.key });
  await send(notesJid(), `↪ ${chat.name} [reacted ${emoji}] to ${m.fromName}: ${quote(m.text)}`);
  return "reacted";
}

const tools = startToolServer(config.port, { send: sendReply, draft, react });

// ─── batching: per chat, one run at a time ──────────────────────────
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const ready = new Set<string>();
let running = false;

function schedule(chat: string, lastAt: number): void {
  const existing = timers.get(chat);
  if (existing) clearTimeout(existing);
  const wait = Math.max(0, lastAt + config.batchMs - Date.now());
  timers.set(chat, setTimeout(() => { timers.delete(chat); ready.add(chat); void work(); }, wait));
}

async function work(): Promise<void> {
  if (running || !connected) return;
  running = true;
  try {
    for (const chat of ready) {
      ready.delete(chat);
      const batch = pendingByChat().get(chat);
      if (batch?.length) await runBatch(batch);
    }
  } finally {
    running = false;
  }
  if (ready.size > 0 && connected) void work();
}

async function runBatch(batch: Incoming[]): Promise<void> {
  const first = batch[0];
  const chat: ChatContext = { key: first.chat, name: first.chatName, isGroup: first.isGroup };
  const entries: HistoryEntry[] = batch.map((m, i) => ({ at: m.at, who: "sender", text: m.text, chat: m.chat, name: m.fromName, ref: i + 1 }));
  const ids = batch.map((m) => m.id);
  tools.reset();
  current = { chat, batch };
  log(`starting session for ${chat.name}: ${batch.length} message(s)`);
  let failure: string | null = null;
  try {
    const result = await runSession(entries, config, chat);
    const t = tools.tally();
    const skipped = !tools.acted() && /^\s*\[skip\]/.test(result.text);
    log(`${chat.name}: session ${result.resumed ? "resumed" : "new"}, ${Math.round(result.durationMs / 1000)}s, api-equiv $${result.costUsd ?? "?"}, sent ${t.sent}, drafted ${t.drafted}, reacted ${t.reacted}${skipped ? ", skipped" : ""}, log ${result.logPath}`);
    if (result.exitCode !== 0 && !tools.acted()) {
      failure = `session exited ${result.exitCode}`;
    } else if (!tools.acted() && !skipped) {
      const fallback = result.text.trim() || `(session gave no output; see ${result.logPath})`;
      await send(notesJid(), `↪ ${chat.name} [bridge fallback: the session used no tool]\n${fallback}`);
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    log(`${chat.name}: batch failed: ${failure}`);
  } finally {
    current = null;
  }

  if (!failure) {
    markDone(ids);
    return;
  }
  markAttempt(ids, failure);
  const attempts = Math.max(...ids.map(attemptsOf));
  if (attempts < MAX_ATTEMPTS) {
    log(`${chat.name}: will retry (attempt ${attempts} of ${MAX_ATTEMPTS} failed)`);
    schedule(chat.key, Date.now());
    return;
  }
  markDone(ids);
  log(`${chat.name}: gave up after ${MAX_ATTEMPTS} attempts: ${failure}`);
  await send(notesJid(), `↪ ${chat.name} [bridge gave up after ${MAX_ATTEMPTS} tries: ${failure}]\n${batch.map((m) => `${m.fromName}: ${m.text}`).join("\n")}`).catch(() => undefined);
}

// ─── message handling ───────────────────────────────────────────────
function textOf(message: WAMessage): string | null {
  const m = message.message;
  if (!m) return null;
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage) return `[image] ${m.imageMessage.caption ?? ""}`.trim();
  if (m.videoMessage) return `[video] ${m.videoMessage.caption ?? ""}`.trim();
  if (m.documentMessage) return `[file] ${m.documentMessage.fileName ?? ""}`.trim();
  if (m.audioMessage) return "[voice note]";
  if (m.stickerMessage) return "[sticker]";
  return null;
}

interface Key { remoteJid?: string | null; remoteJidAlt?: string | null; participant?: string | null; participantAlt?: string | null; fromMe?: boolean | null; id?: string | null }

/**
 * WhatsApp names a person by phone address, by hidden id (@lid), or both: one in the key's main
 * field and the other in its "Alt" field, in either order. The phone address goes first, because
 * that is what config.json and the history are keyed by.
 */
const isPhoneJid = (jid: string): boolean => jid.endsWith("@s.whatsapp.net");
function phoneFirst(...jids: (string | null | undefined)[]): string[] {
  const all = [...new Set(jids.filter((v): v is string => Boolean(v)).map((j) => jidNormalizedUser(j)))];
  return [...all.filter(isPhoneJid), ...all.filter((j) => !isPhoneJid(j))];
}

function onMessage(message: WAMessage): void {
  const key = message.key as Key;
  const remote = key.remoteJid ?? "";
  if (isIgnoredJid(remote)) return;
  if (key.id && ownSent.has(key.id)) return;
  const text = textOf(message);
  if (!text) return;

  const isGroup = isGroupJid(remote);
  const chatKeys = isGroup ? [remote] : phoneFirst(key.remoteJidAlt, remote);
  const chat = chatKeys[0];
  if (!isGroup && chatKeys.some((k) => ownAddresses().includes(k))) return; // the notes chat
  if (!listens(config.listen, chatKeys, isGroup)) return;

  const ts = Number(message.messageTimestamp ?? Date.now() / 1000);
  const at = new Date(ts * 1000).toISOString();
  if (key.fromMe) {
    appendHistory({ at, who: "me", text, chat, name: config.ownerName });
    return;
  }
  const id = key.id ?? `${chat}:${ts}`;
  if (seen.has(id) || ts < oldestAccepted()) return;

  const chosen = config.listen.chats.find((c) => chatKeys.includes(c.jid))?.name;
  const chatName = chosen ?? knownChatName(chat) ?? (isGroup ? "a group" : (message.pushName ?? chat.split("@")[0]));
  const fromNumber = (phoneFirst(key.participantAlt, key.participant)[0] ?? chat).split("@")[0];
  const fromName = isGroup ? (message.pushName ?? fromNumber) : chatName;
  const incoming: Incoming = { id, chat, chatName, isGroup, fromName, text, at, remoteJid: remote, participant: key.participant ?? undefined };

  appendFileSync(QUEUE, JSON.stringify(incoming) + "\n"); // on disk before anything else
  seen.add(id);
  appendHistory({ at, who: "sender", text, chat, name: fromName });
  log(`queued from ${chatName}${isGroup ? ` (${fromName})` : ""}: ${text.slice(0, 256)}`);
  schedule(chat, Date.now());
}

// ─── connection ─────────────────────────────────────────────────────
async function connect(): Promise<void> {
  const socket = await createSocket((qr) => {
    log("WhatsApp wants the phone linked again. Run `bun setup.ts` in a terminal, or scan this:");
    printQr(qr);
  });
  sock = socket;

  socket.ev.on("connection.update", (update) => {
    if (sock !== socket) return; // a replaced socket's late events
    if (update.connection === "open") {
      connected = true;
      reconnectDelay = 2_000;
      writeSync();
      void fetchGroups(socket).catch(() => undefined);
      const l = config.listen;
      const listen = [l.allDms && "all direct chats", l.allGroups && "all groups", ...l.chats.map((c) => c.name)].filter(Boolean).join(", ");
      log(`connected as ${socket.user?.id}; mode ${config.mode}; notes → ${notesJid()}; listening to ${listen}; say server on :${config.port}`);
      void work();
    }
    if (update.connection === "close") {
      connected = false;
      const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        log("logged out by WhatsApp. Run `bun setup.ts` to link the phone again.");
        process.exit(1);
      }
      log(`connection closed (${code ?? "unknown"}); reconnecting in ${reconnectDelay / 1000}s`);
      setTimeout(() => void connect(), reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 60_000);
    }
  });

  socket.ev.on("messages.upsert", ({ messages, type }) => {
    if (sock !== socket) return;
    // "append" carries messages that arrived while this device was offline.
    if (type !== "notify" && type !== "append") return;
    for (const message of messages) onMessage(message);
  });
}

// Baileys makes requests of its own that nothing here awaits; one refused by WhatsApp must not end the process.
process.on("unhandledRejection", (reason) => {
  log("unhandled rejection (kept running):", reason);
});

process.on("SIGINT", () => {
  tools.stop();
  process.exit(0);
});
process.on("SIGTERM", () => {
  tools.stop();
  process.exit(0);
});

compact();
setInterval(() => { try { compact(); } catch (error) { log("compact failed:", error); } }, COMPACT_EVERY_MS);
setInterval(() => { if (connected) writeSync(); }, SYNC_EVERY_MS);

let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const gap = now - lastTick;
  lastTick = now;
  if (gap > SLEEP_GAP_MS && sock) {
    log(`woke after ${Math.round(gap / 1000)}s asleep; reconnecting`);
    sock.end(new Error("woke from sleep"));
  }
}, TICK_MS);

// Replay anything queued before a restart, keeping each chat's quiet period.
for (const [chat, batch] of pendingByChat()) schedule(chat, Date.parse(batch[batch.length - 1].at));

await connect();
