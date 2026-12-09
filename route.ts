/**
 * Where a session's messages go. The first message of a run carries the
 * decision tag; every later message in the run follows it. `for you:` lines
 * are for the owner and never leave their own chat.
 */
export type Route = "direct" | "notes";

const TAG = /^\s*\[(send|draft)\]\s*\n?/i;

export function tagOf(text: string): "send" | "draft" | null {
  const match = TAG.exec(text);
  if (!match) return null;
  return /^send$/i.test(match[1]) ? "send" : "draft";
}

export function stripTag(text: string): string {
  return text.replace(TAG, "").trim();
}

/** Decides the run's route from its first message. Only send mode with a [send] tag goes out. */
export function routeForRun(firstText: string, sendAllowed: boolean): Route {
  return sendAllowed && tagOf(firstText) === "send" ? "direct" : "notes";
}

/** The route for one message within a run already decided. */
export function routeForMessage(run: Route, text: string): Route {
  return run === "direct" && !/^\s*for you:/i.test(stripTag(text)) ? "direct" : "notes";
}
