import { timingSafeEqual } from "node:crypto";

/**
 * Local HTTP endpoint behind the session's MCP tools (mcp.ts). Whoever holds
 * the WhatsApp link (listen.ts) or stands in for it (dry-run.ts) provides the
 * actions; each returns a short result the session sees.
 *   POST /send  {text}
 *   POST /draft {text, note?}
 *   POST /react {ref, emoji}
 * Every request must carry this process's TOOL_TOKEN (handed to mcp.ts in its
 * MCP config), so a web page or another program can't act through the port.
 */
export const TOOL_TOKEN = crypto.randomUUID();
const EXPECTED = Buffer.from(`Bearer ${TOOL_TOKEN}`);

function authorized(header: string | null): boolean {
  const got = Buffer.from(header ?? "");
  return got.length === EXPECTED.length && timingSafeEqual(got, EXPECTED);
}
export interface Actions {
  send: (text: string) => Promise<string>;
  draft: (text: string, note?: string) => Promise<string>;
  react: (ref: number, emoji: string) => Promise<string>;
}

export interface Tally {
  sent: number;
  drafted: number;
  reacted: number;
}

export interface ToolServer {
  tally: () => Tally;
  /** Anything reached WhatsApp or the owner this run. */
  acted: () => boolean;
  reset: () => void;
  stop: () => void;
}

export function startToolServer(port: number, actions: Actions): ToolServer {
  let tally: Tally = { sent: 0, drafted: 0, reacted: 0 };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request) {
      const action = new URL(request.url).pathname.slice(1);
      if (request.method !== "POST") return new Response("not found", { status: 404 });
      if (
        !authorized(request.headers.get("authorization")) ||
        request.headers.has("origin") ||
        !request.headers.get("content-type")?.startsWith("application/json")
      ) {
        return new Response("forbidden", { status: 403 });
      }
      const body = (await request.json().catch(() => ({}))) as { text?: string; note?: string; ref?: number; emoji?: string };
      try {
        if (action === "send" && body.text?.trim()) {
          const result = await actions.send(body.text.trim());
          if (result.startsWith("sent")) tally.sent += 1; else tally.drafted += 1;
          return new Response(result);
        }
        if (action === "draft" && body.text?.trim()) {
          const result = await actions.draft(body.text.trim(), body.note?.trim() || undefined);
          tally.drafted += 1;
          return new Response(result);
        }
        if (action === "react" && body.ref && body.emoji?.trim()) {
          const result = await actions.react(body.ref, body.emoji.trim());
          tally.reacted += 1;
          return new Response(result);
        }
        return new Response(`bad request for ${action}`, { status: 400 });
      } catch (error) {
        return new Response(error instanceof Error ? error.message : String(error), { status: 400 });
      }
    },
  });
  return {
    tally: () => tally,
    acted: () => tally.sent + tally.drafted + tally.reacted > 0,
    reset: () => { tally = { sent: 0, drafted: 0, reacted: 0 }; },
    stop: () => server.stop(true),
  };
}

/** Options are the owner's to choose; they never go out directly. */
export const isOption = (text: string): boolean => /^\s*option\s*\d+\s*[:.)-]/i.test(text);
