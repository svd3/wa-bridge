import { tagOf } from "./route";

/**
 * Local HTTP endpoint that say.ts posts to. Whoever holds the WhatsApp link
 * (listen.ts) or stands in for it (dry-run.ts) provides the `send` function.
 */
export interface SayServer {
  /** Number of messages sent since the last reset. */
  count: () => number;
  /** Decision tag from the first message of this run, if the session gave one. */
  decision: () => string | null;
  reset: () => void;
  stop: () => void;
}

export function startSayServer(port: number, send: (text: string) => Promise<void>): SayServer {
  let count = 0;
  let decision: string | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/say") {
        return new Response("not found", { status: 404 });
      }
      const body = (await request.json().catch(() => ({}))) as { text?: string };
      const text = body.text?.trim();
      if (!text) return new Response("text required", { status: 400 });
      try {
        await send(text);
        if (count === 0) decision = tagOf(text);
        count += 1;
        return new Response("ok");
      } catch (error) {
        return new Response(error instanceof Error ? error.message : String(error), { status: 500 });
      }
    },
  });
  return {
    count: () => count,
    decision: () => decision,
    reset: () => {
      count = 0;
      decision = null;
    },
    stop: () => server.stop(true),
  };
}
