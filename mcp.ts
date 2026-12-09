#!/usr/bin/env bun
/**
 * MCP server the Claude session uses to answer. Each tool is one action; the
 * listener (or dry-run.ts) behind WA_BRIDGE_PORT carries it out for the chat
 * of the batch in progress.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const port = Number(process.env.WA_BRIDGE_PORT ?? 7788);
const token = process.env.WA_BRIDGE_TOKEN ?? "";

async function call(action: string, body: Record<string, unknown>): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { content: [{ type: "text", text }], isError: !res.ok };
  } catch (error) {
    return { content: [{ type: "text", text: `bridge not reachable: ${String(error)}` }], isError: true };
  }
}

const server = new McpServer({ name: "whatsapp", version: "1.0.0" });

server.registerTool(
  "send_message",
  {
    description:
      "Send one WhatsApp message to the chat you are answering, as the owner. Only for a plain, clear reply that needs nothing from the owner. " +
      "If the bridge is in drafts mode, or the text is a set of options, it is kept as a draft for the owner instead. Messages can't be edited or recalled.",
    inputSchema: { text: z.string().min(1).describe("The message, exactly as it should appear in WhatsApp.") },
  },
  ({ text }) => call("send", { text }),
);

server.registerTool(
  "draft_message",
  {
    description:
      "Put a reply in the owner's own \"message yourself\" chat for them to review, edit, or forward. Use when the reply commits the owner to something, " +
      "is personal, is uncertain, or is one of several options (one call per option). Optional note is shown to the owner only.",
    inputSchema: {
      text: z.string().min(1).describe("The suggested reply, as the owner would send it."),
      note: z.string().optional().describe("A short note to the owner only, e.g. why it needs their look."),
    },
  },
  ({ text, note }) => call("draft", { text, note }),
);

server.registerTool(
  "react",
  {
    description:
      "React to one of the new messages with an emoji, the way the owner would (👍 ❤️ 😂 🙏 🎉). At most one reaction per message. " +
      "In drafts mode it is suggested to the owner instead of sent.",
    inputSchema: {
      message_number: z.number().int().min(1).describe("The [#n] number of the message in this batch."),
      emoji: z.string().min(1).describe("A single emoji."),
    },
  },
  ({ message_number, emoji }) => call("react", { ref: message_number, emoji }),
);

await server.connect(new StdioServerTransport());
