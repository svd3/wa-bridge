import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TOOL_TOKEN } from "./say-server";
import {
  BRIDGE_DIR,
  RUNS_DIR,
  STATE_DIR,
  ensureStateDirs,
  formatLine,
  readHistory,
  type BridgeConfig,
  type HistoryEntry,
} from "./shared";

const SESSION_FILE = join(STATE_DIR, "session.json");
const SESSIONS_FILE = join(STATE_DIR, "sessions.json");
const SYSTEM_PROMPT_FILE = join(STATE_DIR, "system-prompt.md");
const CONTEXT_WINDOW_MS = 24 * 60 * 60_000;
const CONTEXT_MAX_LINES = 60;
const CONTEXT_MAX_CHARS = 8_000;

/** The chat a run answers. */
export interface ChatContext {
  key: string;
  name: string;
  isGroup: boolean;
}

/**
 * Sessions are resumed for good, one batch at a time: one shared by every chat
 * (state/session.json), or one per chat (state/sessions.json, keyed by chat).
 * If the CLI can't find one any more, a new one takes its place.
 */
interface SessionState {
  id: string;
  createdAt: string;
}

function readJson<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function readSession(config: BridgeConfig, chat: ChatContext): SessionState | null {
  if (config.sessions === "per-chat") return readJson<Record<string, SessionState>>(SESSIONS_FILE)?.[chat.key] ?? null;
  return readJson<SessionState>(SESSION_FILE);
}

function saveSession(config: BridgeConfig, chat: ChatContext, state: SessionState): void {
  if (config.sessions === "per-chat") {
    const all = readJson<Record<string, SessionState>>(SESSIONS_FILE) ?? {};
    all[chat.key] = state;
    writeFileSync(SESSIONS_FILE, JSON.stringify(all, null, 2));
  } else {
    writeFileSync(SESSION_FILE, JSON.stringify(state));
  }
}

export interface SessionResult {
  text: string;
  sessionId: string | null;
  resumed: boolean;
  /** API-equivalent price the CLI reports; on a subscription login nothing is billed per run. */
  costUsd: number | null;
  durationMs: number;
  exitCode: number;
  logPath: string;
}

const WHATSAPP_TOOLS = ["mcp__whatsapp__send_message", "mcp__whatsapp__draft_message", "mcp__whatsapp__react"];

function allowedTools(config: BridgeConfig): string[] {
  return ["Read", "Grep", "Glob", ...WHATSAPP_TOOLS, ...config.extraTools];
}

/**
 * The session's MCP servers. Normally only the WhatsApp tools in mcp.ts. If the owner allowed a tool
 * from another server in `extraTools` (say a Notion connector's search), the servers they have set up
 * for Claude Code load too; only the tools named in `extraTools` can be called on them.
 */
const usesOtherServers = (config: BridgeConfig): boolean =>
  config.extraTools.some((t) => t.startsWith("mcp__") && !t.startsWith("mcp__whatsapp__"));

/** The WhatsApp tools in mcp.ts. */
function mcpConfig(config: BridgeConfig): string {
  return JSON.stringify({
    mcpServers: {
      whatsapp: { command: process.execPath, args: [join(BRIDGE_DIR, "mcp.ts")], env: { WA_BRIDGE_PORT: String(config.port), WA_BRIDGE_TOKEN: TOOL_TOKEN } },
    },
  });
}

/** playbook.md with the owner's name and paths filled in, plus the private playbook.local.md if present. */
function writeSystemPrompt(config: BridgeConfig): string {
  const fill = (text: string): string =>
    text.replaceAll("{{OWNER}}", config.ownerName);
  const parts = [fill(readFileSync(join(BRIDGE_DIR, "playbook.md"), "utf8"))];
  const local = join(BRIDGE_DIR, "playbook.local.md");
  if (existsSync(local)) parts.push(fill(readFileSync(local, "utf8")));
  parts.push(config.mode === "drafts"
    ? "Mode: drafts only. send_message and react are turned into drafts and suggestions for the owner; choose them as if they would really go out."
    : "Mode: send. send_message and react really go out to the chat; draft_message goes to the owner's own chat.");
  ensureStateDirs();
  writeFileSync(SYSTEM_PROMPT_FILE, parts.join("\n\n"));
  return SYSTEM_PROMPT_FILE;
}

/** The chat's last day from the log, minus the new messages, capped so a busy group can't flood the prompt. */
function recentContext(chat: ChatContext, batch: HistoryEntry[], ownerName: string): string[] {
  const fresh = new Set(batch.map((m) => m.at + m.text));
  const since = Date.now() - CONTEXT_WINDOW_MS;
  const lines = readHistory()
    .filter((e) => e.chat === chat.key && Date.parse(e.at) >= since && !fresh.has(e.at + e.text))
    .slice(-CONTEXT_MAX_LINES)
    .map((e) => formatLine(e, ownerName));
  let total = 0;
  const kept: string[] = [];
  for (const line of lines.reverse()) {
    total += line.length;
    if (total > CONTEXT_MAX_CHARS) break;
    kept.unshift(line);
  }
  return kept;
}

export function buildPrompt(batch: HistoryEntry[], config: BridgeConfig, chat: ChatContext): string {
  const where = chat.isGroup ? `the group "${chat.name}"` : `a direct chat with ${chat.name}`;
  const lines = [
    `=== New WhatsApp messages in ${where} ===`,
    ...batch.map((m) => formatLine(m, config.ownerName)),
  ];
  const context = recentContext(chat, batch, config.ownerName);
  if (context.length > 0) {
    lines.push("", "This chat's last 24 hours, for context (oldest first; earlier \"bridge reply\" lines are your own drafts, not facts):");
    lines.push(...context);
  }
  lines.push(
    "",
    `${config.sessions === "shared" ? "Earlier turns in this session may be about other chats; answer only these new messages, in this chat. " : ""}Act only through the whatsapp tools (send_message, draft_message, react); this turn's final text is only a log.`,
  );
  return lines.join("\n");
}

export async function runSession(
  batch: HistoryEntry[],
  config: BridgeConfig,
  chat: ChatContext,
  options: { fresh?: boolean } = {},
): Promise<SessionResult> {
  const previous = options.fresh ? null : readSession(config, chat);
  const result = await runOnce(batch, config, chat, previous, options);
  // A session the CLI can't find any more (pruned, different machine): start a new one.
  if (previous && result.exitCode !== 0 && /conversation|session/i.test(result.text)) {
    return runOnce(batch, config, chat, null, options);
  }
  return result;
}

async function runOnce(
  batch: HistoryEntry[],
  config: BridgeConfig,
  chat: ChatContext,
  previous: SessionState | null,
  options: { fresh?: boolean },
): Promise<SessionResult> {
  ensureStateDirs();
  const startedAt = Date.now();
  const prompt = buildPrompt(batch, config, chat);
  // Test runs log apart, so nothing can mistake them for real replies.
  const logDir = options.fresh ? join(RUNS_DIR, "dry-run") : RUNS_DIR;
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, `${new Date(startedAt).toISOString().replace(/[:.]/g, "-")}.json`);

  const proc = Bun.spawn(
    [
      "claude",
      "-p",
      ...(previous ? ["--resume", previous.id] : ["--name", config.sessions === "per-chat" ? `[WHATSAPP] ${chat.name}` : "[WHATSAPP BRIDGE]"]),
      "--model",
      config.model,
      "--output-format",
      "json",
      "--append-system-prompt-file",
      writeSystemPrompt(config),
      "--mcp-config",
      mcpConfig(config),
      ...(usesOtherServers(config) ? [] : ["--strict-mcp-config"]),
      // The owner's saved permissions (user and local settings, often "allow all Bash") must not widen
      // what a WhatsApp message can reach. Project settings stay: they carry the work folder's CLAUDE.md.
      "--setting-sources",
      "project",
      "--allowedTools",
      ...allowedTools(config),
      "--disallowedTools",
      "Edit",
      "Write",
      "NotebookEdit",
    ],
    {
      cwd: config.workDir,
      stdin: new TextEncoder().encode(prompt),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, WA_BRIDGE_PORT: String(config.port) },
    },
  );

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  let text = stdout.trim();
  let costUsd: number | null = null;
  let sessionId: string | null = null;
  try {
    // The CLI may print a log line before the JSON; parse from the first brace.
    const parsed = JSON.parse(stdout.slice(stdout.indexOf("{"))) as { result?: string; total_cost_usd?: number; session_id?: string };
    text = parsed.result ?? text;
    costUsd = parsed.total_cost_usd ?? null;
    sessionId = parsed.session_id ?? null;
  } catch {
    // Non-JSON output (crash or auth prompt): keep the raw text.
  }

  if (sessionId && exitCode === 0 && !options.fresh && sessionId !== previous?.id) {
    saveSession(config, chat, { id: sessionId, createdAt: new Date(startedAt).toISOString() });
  }

  const durationMs = Date.now() - startedAt;
  writeFileSync(
    logPath,
    JSON.stringify({ chat, startedAt: new Date(startedAt).toISOString(), durationMs, exitCode, costUsd, sessionId, resumed: Boolean(previous), prompt, stdout, stderr }, null, 2),
  );
  return { text, sessionId, resumed: Boolean(previous), costUsd, durationMs, exitCode, logPath };
}
