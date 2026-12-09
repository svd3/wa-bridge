import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BRIDGE_DIR = dirname(fileURLToPath(import.meta.url));
export const STATE_DIR = join(BRIDGE_DIR, "state");
export const RUNS_DIR = join(STATE_DIR, "runs");
export const HISTORY_FILE = join(STATE_DIR, "history.jsonl");
export const CHATS_FILE = join(STATE_DIR, "chats.json");
export const CONFIG_FILE = join(BRIDGE_DIR, "config.json");
export const AUTH_DIR = join(BRIDGE_DIR, "auth");

// ─── config (written by setup.ts) ───────────────────────────────────
export interface ChatRef {
  jid: string;
  name: string;
}

/** Which chats the bridge answers. */
export interface ListenConfig {
  allDms: boolean;
  allGroups: boolean;
  chats: ChatRef[];
}

export interface BridgeConfig {
  /** The person the bridge answers for; replies are written in their voice. */
  ownerName: string;
  /** Folder the Claude session runs in (its CLAUDE.md, files and memory apply). */
  workDir: string;
  listen: ListenConfig;
  /** drafts: every reply goes to your own chat. send: clear replies go straight to the chat. */
  mode: "drafts" | "send";
  /** shared: one session answers every chat. per-chat: each direct chat and group gets its own. */
  sessions: "shared" | "per-chat";
  model: string;
  batchMs: number;
  port: number;
  /** Extra Claude Code tool permissions, e.g. "Bash(bun /path/db.ts:*)". */
  extraTools: string[];
}

const DEFAULTS: Omit<BridgeConfig, "ownerName" | "workDir" | "listen" | "mode"> = {
  sessions: "shared",
  model: "claude-opus-5-5",
  batchMs: 60_000,
  port: 7788,
  extraTools: [],
};

export function readConfigFile(): Partial<BridgeConfig> {
  if (!existsSync(CONFIG_FILE)) return {};
  return JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Partial<BridgeConfig>;
}

export function isConfigured(raw = readConfigFile()): boolean {
  const l = raw.listen;
  return Boolean(raw.ownerName && raw.mode && l && (l.allDms || l.allGroups || l.chats.length > 0));
}

/** `forTest` fills the unanswered setup questions so dry-run.ts works before setup. */
export function loadConfig(options: { forTest?: boolean } = {}): BridgeConfig {
  const raw = readConfigFile();
  if (!isConfigured(raw)) {
    if (!options.forTest) throw new Error("not set up yet: run `bun setup.ts`");
    return { ...DEFAULTS, workDir: BRIDGE_DIR, ownerName: "the owner", listen: { allDms: true, allGroups: false, chats: [] }, mode: "drafts", ...raw };
  }
  return { ...DEFAULTS, workDir: BRIDGE_DIR, ...raw } as BridgeConfig;
}

export function saveConfig(patch: Partial<BridgeConfig>): void {
  const next = { ...DEFAULTS, ...readConfigFile(), ...patch };
  writeFileSync(`${CONFIG_FILE}.tmp`, JSON.stringify(next, null, 2) + "\n");
  renameSync(`${CONFIG_FILE}.tmp`, CONFIG_FILE);
}

export function listens(listen: ListenConfig, chatKeys: string[], isGroup: boolean): boolean {
  if (isGroup ? listen.allGroups : listen.allDms) return true;
  return listen.chats.some((c) => chatKeys.includes(c.jid));
}

/** Digits become a person address; anything with @ is kept as is. */
export function toChatJid(value: string): string {
  const v = value.trim();
  if (!v) return "";
  return v.includes("@") ? v : `${v.replace(/\D/g, "")}@s.whatsapp.net`;
}

/** Loads `<dir>/.env.local` into process.env without overriding existing keys. */
export function loadEnvLocal(dir: string): void {
  const path = join(dir, ".env.local");
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (process.env[key] === undefined) process.env[key] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
}

// ─── chats seen (names only, for the setup list) ────────────────────
export interface ChatInfo {
  name: string;
  isGroup: boolean;
  lastAt: number;
}

export function readChats(): Record<string, ChatInfo> {
  if (!existsSync(CHATS_FILE)) return {};
  return JSON.parse(readFileSync(CHATS_FILE, "utf8")) as Record<string, ChatInfo>;
}

export function writeChats(chats: Record<string, ChatInfo>): void {
  ensureStateDirs();
  writeFileSync(`${CHATS_FILE}.tmp`, JSON.stringify(chats));
  renameSync(`${CHATS_FILE}.tmp`, CHATS_FILE);
}

// ─── message log (context for the session) ──────────────────────────
export type Speaker = "sender" | "me" | "claude";

export interface HistoryEntry {
  at: string;
  who: Speaker;
  text: string;
  chat: string;
  /** Who wrote it (the sender's name, or the owner's). */
  name?: string;
  /** Short number for a message in the current batch, so the session can react to it. */
  ref?: number;
}

export function ensureStateDirs(): void {
  mkdirSync(RUNS_DIR, { recursive: true });
}

export function appendHistory(entry: HistoryEntry): void {
  ensureStateDirs();
  appendFileSync(HISTORY_FILE, JSON.stringify(entry) + "\n");
}

export function readHistory(): HistoryEntry[] {
  if (!existsSync(HISTORY_FILE)) return [];
  return readFileSync(HISTORY_FILE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as HistoryEntry)
    .filter((e) => typeof e.chat === "string");
}

/** "2:38 PM, 02 Nov 2026" in the machine's local time zone. */
export function stamp(date: Date): string {
  const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const day = date.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
  return `${time}, ${day}`;
}

export function formatLine(entry: HistoryEntry, ownerName: string): string {
  const who = entry.who === "me" ? ownerName : entry.who === "claude" ? "bridge reply" : (entry.name ?? "them");
  return `${entry.ref ? `[#${entry.ref}] ` : ""}${who} [${stamp(new Date(entry.at))}]: ${entry.text}`;
}
