#!/usr/bin/env bun
/**
 * Run one session without WhatsApp. Messages the session "says" print here
 * instead of going to your notes chat. Nothing is written to history.
 *
 * Usage: bun dry-run.ts "first message" "second message"
 *        DRY_RUN_FROM="Alex" bun dry-run.ts "hey, free tonight?"
 *        bun dry-run.ts            (uses a built-in sample)
 */
import { startSayServer } from "./say-server";
import { runSession } from "./session";
import { loadConfig, type HistoryEntry } from "./shared";

const SAMPLE = ["hey, are you around this weekend?"];

// One above the listener's port, so a dry run works while the listener is up.
const base = loadConfig({ forTest: true });
const config = { ...base, port: base.port + 1 };
const texts = process.argv.slice(2).length > 0 ? process.argv.slice(2) : SAMPLE;
const now = Date.now();
const chat = { key: "dry-run@s.whatsapp.net", name: process.env.DRY_RUN_FROM ?? "Alex", isGroup: false };
const batch: HistoryEntry[] = texts.map((text, i) => ({
  at: new Date(now - (texts.length - i) * 30_000).toISOString(),
  who: "sender",
  text,
  chat: chat.key,
  name: chat.name,
}));

const server = startSayServer(config.port, async (text) => {
  console.log(`\n──── notes message ${server.count() + 1} ────\n${text}`);
});

console.error(`[dry-run] running session for ${batch.length} message(s)…`);
// Always a fresh session, and never touches the live session state.
const result = await runSession(batch, config, chat, { fresh: true });
console.error(
  `\n[dry-run] ${result.resumed ? "resumed" : "new"} session, done in ${Math.round(result.durationMs / 1000)}s, exit ${result.exitCode}, api-equiv $${result.costUsd ?? "?"}, said ${server.count()}, decision=${server.decision() ?? (/^\s*\[skip\]/.test(result.text) ? "skip" : "none")}, log ${result.logPath}`,
);
if (server.count() === 0 && !/^\s*\[skip\]/.test(result.text)) console.log(`\n──── final text (no say calls) ────\n${result.text}`);
server.stop();
