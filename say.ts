#!/usr/bin/env bun
/**
 * Send one WhatsApp message through the running listener.
 * One call = one message. Call it several times to split an answer.
 *
 * Usage: bun say.ts "message text"
 *        echo "text" | bun say.ts
 */
import { readConfigFile } from "./shared";

const config = { port: Number(process.env.WA_BRIDGE_PORT ?? readConfigFile().port ?? 7788) };
const argText = process.argv.slice(2).join(" ").trim();
const text = argText || (await Bun.stdin.text()).trim();

if (!text) {
  console.error('Usage: bun say.ts "message"');
  process.exit(1);
}

const response = await fetch(`http://127.0.0.1:${config.port}/say`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ text }),
}).catch((error: unknown) => {
  console.error(`listener not reachable on port ${config.port}: ${String(error)}`);
  process.exit(1);
});

if (!response.ok) {
  console.error(`send failed: ${response.status} ${await response.text()}`);
  process.exit(1);
}
console.log("sent");
