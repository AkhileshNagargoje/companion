import type { ChatTurn } from "@companion/shared";
import { holdsSecret } from "./memory.ts";
import { estimateTokens } from "./prompt.ts";

/**
 * A chat as text for the background jobs. One line per turn, so a message cannot fake a line
 * from the other person. Messages holding a PIN, password or long number are left out, so no
 * job can store them. If the chat is too long, the oldest turns go first.
 */
export function transcript(turns: ChatTurn[], maxTokens = 5000): string {
  const lines: string[] = [];
  let tokens = 0;
  for (const { role, text } of [...turns].reverse()) {
    const said = holdsSecret(text) ? "(shared something private)" : text.replace(/<\s*\/?\s*chat\b[^>]*>/gi, "").replace(/\s+/g, " ").trim();
    const line = `${role === "user" ? "USER" : "HER"}: ${said}`;
    tokens += estimateTokens(line);
    if (tokens > maxTokens && lines.length > 0) break;
    lines.unshift(line);
  }
  return `<chat>\n${lines.join("\n")}\n</chat>`;
}
