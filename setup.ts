#!/usr/bin/env bun
/**
 * Setup wizard: links WhatsApp (QR), asks which chats to answer and how, writes
 * config.json, and installs the background service. Safe to re-run to change
 * any answer; the phone stays linked.
 *
 * Usage: bun setup.ts            (then starts the bridge in the background)
 *        bun setup.ts --no-start (only writes config.json)
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AUTH_DIR, BRIDGE_DIR, STATE_DIR, readChats, readConfigFile, saveConfig, toChatJid, type ChatRef, type ListenConfig } from "./shared";
import { DisconnectReason, createSocket, fetchGroups, flushChats, jidNormalizedUser, printQr, type Socket } from "./wa";

const LABEL = "com.wa-bridge.listener";
const noStart = process.argv.includes("--no-start");
const existing = readConfigFile();

const say = (text = ""): void => console.log(text);
function ask(question: string, fallback = ""): string {
  const answer = prompt(fallback ? `${question} [${fallback}]` : question)?.trim() ?? "";
  return answer || fallback;
}

// ─── 1. link the phone ──────────────────────────────────────────────
async function link(): Promise<Socket> {
  say("\nStep 1 of 5: link WhatsApp");
  for (;;) {
    const sock = await createSocket(printQr);
    const outcome = await new Promise<"open" | "restart" | "logged-out">((done) => {
      sock.ev.on("connection.update", (u) => {
        if (u.connection === "open") done("open");
        if (u.connection === "close") {
          const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
          done(code === DisconnectReason.loggedOut ? "logged-out" : "restart");
        }
      });
    });
    if (outcome === "open") {
      say(`Linked as ${sock.user?.name ?? sock.user?.id}.`);
      return sock;
    }
    if (outcome === "logged-out") {
      const aside = `${AUTH_DIR}.old-${Date.now()}`;
      if (existsSync(AUTH_DIR)) renameSync(AUTH_DIR, aside);
      say("WhatsApp ended the old link; showing a new QR code.");
    }
    // After a fresh scan WhatsApp asks for one reconnect; loop and open again.
    await Bun.sleep(1_000);
  }
}

// ─── 3. chats ───────────────────────────────────────────────────────
function chooseChats(sock: Socket): ListenConfig {
  const me = sock.user?.id ? jidNormalizedUser(sock.user.id) : "";
  const all = Object.entries(readChats()).filter(([jid]) => jid !== me && !jid.endsWith("@lid"));
  const byRecent = (isGroup: boolean): [string, string][] =>
    all.filter(([, c]) => c.isGroup === isGroup).sort((a, b) => b[1].lastAt - a[1].lastAt).map(([jid, c]) => [jid, c.name]);
  const groups = byRecent(true);
  const dms = byRecent(false);
  // Every group, and the 30 most recent direct chats; older ones are found by name.
  const options = [...groups, ...dms.slice(0, 30)];
  const searchable = [...groups, ...dms];

  say("\nStep 3 of 5: which chats should it answer?");
  let section = "";
  options.forEach(([jid, name], i) => {
    const heading = jid.endsWith("@g.us") ? `Groups (${groups.length})` : "Direct chats (30 most recent; search for others by name)";
    if (heading !== section) { section = heading; say(`\n  ${heading}`); }
    say(`  ${String(i + 1).padStart(3)}. ${name}`);
  });
  say(`
Add chats, a line at a time; press Enter on an empty line when done.
  numbers from the list   1, 4, 12   or   1 4 12
  part of a chat's name   family
  a phone number          +1 555 123 4567
  dms / groups / all      every direct chat / every group / both`);

  const listen: ListenConfig = existing.listen
    ? { ...existing.listen, chats: [...existing.listen.chats] }
    : { allDms: false, allGroups: false, chats: [] };
  const add = (c: ChatRef): void => { if (!listen.chats.some((x) => x.jid === c.jid)) listen.chats.push(c); };
  const summary = (): string =>
    [listen.allDms && "every direct chat", listen.allGroups && "every group", ...listen.chats.map((c) => c.name)].filter(Boolean).join(", ") || "nothing yet";
  if (existing.listen) say(`\nCurrently answering: ${summary()}. Type "clear" to start over.`);

  for (;;) {
    const raw = ask(">");
    if (!raw) {
      if (listen.allDms || listen.allGroups || listen.chats.length > 0) return listen;
      say("Pick at least one chat.");
      continue;
    }
    // Commas separate entries; inside one entry, spaces separate list numbers but not a phone number's digits.
    const tokens = raw.split(",").map((t) => t.trim()).filter(Boolean)
      .flatMap((t) => (/^(\d{1,3}|all|dms|groups)(\s+(\d{1,3}|all|dms|groups))+$/i.test(t) ? t.split(/\s+/) : [t]));
    for (const token of tokens) {
      const word = token.toLowerCase().replace(/^(group|chat):\s*/, "");
      if (word === "clear") { listen.allDms = false; listen.allGroups = false; listen.chats = []; }
      else if (word === "all") { listen.allDms = true; listen.allGroups = true; }
      else if (word === "dms") listen.allDms = true;
      else if (word === "groups") listen.allGroups = true;
      else if (/^\d{1,3}$/.test(word)) {
        const pick = options[Number(word) - 1];
        if (pick) add({ jid: pick[0], name: pick[1] });
        else say(`No chat number ${word}.`);
      } else if (/^\+?[\d\s()-]{7,}$/.test(word)) {
        const jid = toChatJid(word);
        add({ jid, name: readChats()[jid]?.name ?? ask(`Name for ${token}:`, token) });
      } else {
        const matches = searchable.filter(([, name]) => name.toLowerCase().includes(word));
        if (matches.length === 1) add({ jid: matches[0][0], name: matches[0][1] });
        else if (matches.length === 0) say(`No chat named like "${token}".`);
        else {
          say(`"${token}" matches ${matches.length} chats:`);
          matches.slice(0, 15).forEach(([, name], i) => say(`  ${String.fromCharCode(97 + i)}. ${name}`));
          const pick = ask("Pick a letter (or Enter to skip):").toLowerCase();
          const chosen = matches[pick.charCodeAt(0) - 97];
          if (pick && chosen) add({ jid: chosen[0], name: chosen[1] });
        }
      }
    }
    say(`Answering: ${summary()}`);
  }
}

// ─── 4. send mode ───────────────────────────────────────────────────
function chooseMode(): "drafts" | "send" {
  say(`
Step 4 of 5: how should replies go out?
  1. Drafts only: every reply comes to your own "message yourself" chat; you forward what you like.
  2. Send when clear: plain, factual replies go straight to the chat. Anything
     uncertain, personal, or needing your decision still comes to you as a draft.`);
  for (;;) {
    const pick = ask("Choose 1 or 2:", existing.mode === "send" ? "2" : "1");
    if (pick === "1") return "drafts";
    if (pick === "2") return "send";
  }
}

// ─── background service ─────────────────────────────────────────────
function claudeDir(): string | null {
  const which = Bun.spawnSync(["which", "claude"]).stdout.toString().trim();
  return which ? dirname(which) : null;
}

function installService(): void {
  if (process.platform !== "darwin") {
    say(`\nTo keep it running, start \`bun ${join(BRIDGE_DIR, "listen.ts")}\` with your service manager (systemd, pm2, …).`);
    return;
  }
  const plistDir = join(homedir(), "Library", "LaunchAgents");
  const plist = join(plistDir, `${LABEL}.plist`);
  const path = [claudeDir(), dirname(process.execPath), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"].filter(Boolean).join(":");
  const log = join(STATE_DIR, "listen.log");
  mkdirSync(plistDir, { recursive: true });
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${process.execPath}</string><string>listen.ts</string></array>
  <key>WorkingDirectory</key><string>${BRIDGE_DIR}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${path}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`);
  const domain = `gui/${process.getuid?.() ?? 501}`;
  Bun.spawnSync(["launchctl", "bootout", `${domain}/${LABEL}`]);
  const boot = Bun.spawnSync(["launchctl", "bootstrap", domain, plist]);
  if (boot.exitCode !== 0) {
    say(`Could not start the service: ${boot.stderr.toString().trim()}`);
    return;
  }
  say(`\nRunning in the background (starts at login, restarts if it stops).
  logs:  tail -f ${log}
  stop:  launchctl bootout ${domain}/${LABEL}`);
}

// ─── run ────────────────────────────────────────────────────────────
say("wa-bridge setup: answers your WhatsApp messages with Claude Code.");
if (!claudeDir()) say("\nNote: the `claude` command was not found. Install Claude Code and log in before starting the bridge.");

// ─── 5. sessions ────────────────────────────────────────────────────
function chooseSessions(): "shared" | "per-chat" {
  say(`
Step 5 of 5: Claude sessions
  1. One shared session: every chat is answered in one Claude session, in order.
     It can connect things across chats; your Claude chat list gets one entry.
  2. One session per chat: each direct chat and group gets its own session,
     so nothing from one chat is ever in another's context.`);
  for (;;) {
    const pick = ask("Choose 1 or 2:", existing.sessions === "per-chat" ? "2" : "1");
    if (pick === "1") return "shared";
    if (pick === "2") return "per-chat";
  }
}

const sock = await link();
say("Reading your chats…");
await Bun.sleep(existing.listen ? 1_500 : 8_000); // a fresh link delivers recent chats shortly after opening
await fetchGroups(sock).catch(() => undefined);
flushChats();

say("\nStep 2 of 5: about you");
const ownerName = ask("Your name (replies are written as you):", existing.ownerName ?? sock.user?.name ?? "");
let workDir = "";
for (;;) {
  workDir = resolve(ask("Folder Claude works in when answering (its files and CLAUDE.md are what it knows):", existing.workDir ?? BRIDGE_DIR).replace(/^~/, homedir()));
  if (existsSync(workDir)) break;
  say("That folder doesn't exist.");
}

const listen = chooseChats(sock);
const mode = chooseMode();
const sessions = chooseSessions();
saveConfig({ ownerName, workDir, listen, mode, sessions });
sock.end(undefined);
flushChats();
say(`\nSaved ${join(BRIDGE_DIR, "config.json")}.`);

if (!noStart) installService();
process.exit(0);
