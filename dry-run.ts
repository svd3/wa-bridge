#!/usr/bin/env bun
/**
 * Run one session without WhatsApp. What the session sends, drafts or reacts prints here
 * instead of going to your notes chat. Nothing is written to history.
 *
 * Usage: bun dry-run.ts "first message" "second message"
 *        DRY_RUN_FROM="Alex" bun dry-run.ts "hey, free tonight?"
 *        bun dry-run.ts            (uses a built-in sample)
 */
import { isOption, startToolServer } from "./say-server";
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
  ref: i + 1,
}));

const server = startToolServer(config.port, {
  send: async (text) => {
    const as = config.mode === "drafts" || isOption(text) ? "draft (send_message held back)" : "sent";
    console.log(`\n──── ${as} ────\n${text}`);
    return as.startsWith("sent") ? "sent" : "drafted to the owner's own chat";
  },
  draft: async (text, note) => {
    console.log(`\n──── draft ────\n${text}${note ? `\nfor you: ${note}` : ""}`);
    return "drafted to the owner's own chat";
  },
  react: async (ref, emoji) => {
    if (!batch[ref - 1]) throw new Error(`no message #${ref} in this batch`);
    console.log(`\n──── reaction ────\n${emoji} on #${ref}: ${batch[ref - 1].text.slice(0, 60)}`);
    return config.mode === "drafts" ? "suggested to the owner (drafts mode)" : "reacted";
  },
});

console.error(`[dry-run] running session for ${batch.length} message(s)…`);
// Always a fresh session, and never touches the live session state.
const result = await runSession(batch, config, chat, { fresh: true });
const t = server.tally();
console.error(`\n[dry-run] ${config.mode} mode, done in ${Math.round(result.durationMs / 1000)}s, exit ${result.exitCode}, api-equiv $${result.costUsd ?? "?"}, sent ${t.sent}, drafted ${t.drafted}, reacted ${t.reacted}, log ${result.logPath}`);
if (!server.acted()) console.log(`\n──── no tool used; final text ────\n${result.text}`);
server.stop();
