/**
 * The WhatsApp link: one Baileys socket on the login kept in ./auth.
 * Shared by setup.ts (links the phone, lists chats) and listen.ts.
 */
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  useMultiFileAuthState,
  type WAMessage,
} from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import { AUTH_DIR, readChats, writeChats, type ChatInfo } from "./shared";

export type Socket = ReturnType<typeof makeWASocket>;
export { DisconnectReason, jidNormalizedUser, type WAMessage };

export async function createSocket(onQr: (qr: string) => void): Promise<Socket> {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    auth: state,
    logger: refusalLogger,
    browser: ["wa-bridge", "Desktop", "1.0"],
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });
  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("connection.update", (u) => { if (u.qr) onQr(u.qr); });
  trackChats(sock);
  return sock;
}

/**
 * Baileys' logger, used only to name a request WhatsApp refuses. At "trace" Baileys hands over every
 * frame as text; the last ones sent are kept by id, and an error reply is logged beside the request it
 * answers. The error Baileys throws for it names neither. Nothing else Baileys logs is printed.
 */
const SENT_KEPT = 300;
const FRAME_CHARS = 800;
const sent = new Map<string, string>();
const idOf = (xml: string): string | undefined => /^<[^>]*?\bid='([^']+)'/.exec(xml)?.[1];
const clip = (xml: string): string => (xml.length > FRAME_CHARS ? `${xml.slice(0, FRAME_CHARS)}…` : xml);

function onFrame(entry: unknown): void {
  const { xml, msg } = (entry ?? {}) as { xml?: unknown; msg?: unknown };
  if (typeof xml !== "string") return;
  const id = idOf(xml);
  if (msg === "xml send") {
    if (!id) return;
    sent.set(id, clip(xml));
    if (sent.size > SENT_KEPT) sent.delete(sent.keys().next().value as string);
    return;
  }
  if (msg !== "recv xml" || !/^<iq [^>]*\btype='error'/.test(xml)) return;
  const request = id ? sent.get(id) : undefined;
  console.error(`[wa-bridge ${new Date().toLocaleString()}] WhatsApp refused a request.\nrequest: ${request ?? "(not kept)"}\nreply: ${clip(xml)}`);
}

const quiet = (): void => undefined;
type BaileysLogger = NonNullable<Parameters<typeof makeWASocket>[0]["logger"]>;
const refusalLogger: BaileysLogger = { level: "trace", child: () => refusalLogger, trace: onFrame, debug: quiet, info: quiet, warn: quiet, error: quiet };

export function printQr(qr: string): void {
  console.error("\nScan this in WhatsApp → Settings → Linked devices → Link a device:\n");
  qrcode.generate(qr, { small: true });
}

export const isGroupJid = (jid: string): boolean => jid.endsWith("@g.us");
export const isIgnoredJid = (jid: string): boolean =>
  !jid || jid === "status@broadcast" || jid.endsWith("@newsletter") || jid.endsWith("@broadcast");

// state/chats.json: names and last activity only, no message text. Feeds the setup list.
const chats: Record<string, ChatInfo> = readChats();
let dirty = false;

function note(jid: string | null | undefined, name: string | null | undefined, at: number, isGroup?: boolean): void {
  if (!jid || isIgnoredJid(jid)) return;
  const key = jidNormalizedUser(jid);
  const prev: ChatInfo | undefined = chats[key];
  const next: ChatInfo = {
    name: name || prev?.name || key.split("@")[0],
    isGroup: isGroup ?? isGroupJid(key),
    lastAt: Math.max(prev?.lastAt ?? 0, at),
  };
  if (!prev || prev.name !== next.name || prev.lastAt !== next.lastAt) { chats[key] = next; dirty = true; }
}

export function flushChats(): void {
  if (!dirty) return;
  dirty = false;
  writeChats(chats);
}
setInterval(flushChats, 5_000).unref();

function trackChats(sock: Socket): void {
  sock.ev.on("messaging-history.set", ({ chats: list, contacts }) => {
    for (const c of contacts ?? []) note(c.id, c.notify ?? c.name, 0);
    for (const c of list ?? []) note(c.id, c.name, Number(c.conversationTimestamp ?? 0));
  });
  // A contact's id may be a hidden id (@lid); its phone address, when known, is what a chat is chosen by.
  sock.ev.on("contacts.upsert", (list) => { for (const c of list) note(c.phoneNumber ?? c.id, c.notify ?? c.name, 0); });
  sock.ev.on("messages.upsert", ({ messages }) => {
    for (const m of messages) {
      const alt = m.key.remoteJidAlt;
      const jid = alt?.endsWith("@s.whatsapp.net") ? alt : m.key.remoteJid;
      // In a group the sender's name is not the chat's name.
      const name = jid && !isGroupJid(jid) && !m.key.fromMe ? m.pushName : undefined;
      note(jid, name, Number(m.messageTimestamp ?? 0));
    }
  });
}

/** Group names, straight from WhatsApp. */
export async function fetchGroups(sock: Socket): Promise<Record<string, string>> {
  const groups = await sock.groupFetchAllParticipating();
  const out: Record<string, string> = {};
  for (const [jid, meta] of Object.entries(groups)) { out[jid] = meta.subject; note(jid, meta.subject, 0, true); }
  flushChats();
  return out;
}

export const chatName = (jid: string): string | undefined => chats[jid]?.name;
