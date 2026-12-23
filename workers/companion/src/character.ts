export interface Character {
  /** Who she is, as plain text. */
  description: string;
  /** A few short exchanges that show how she texts. */
  examples: { user: string; her: string }[];
}

/** Reads the format shown in CHARACTER.sample.md. Other sections are ignored. */
export function parseCharacter(markdown: string): Character {
  const sections = new Map(
    markdown.replaceAll("\r\n", "\n").split(/^## /m).slice(1).map((part) => {
      const end = part.indexOf("\n");
      return end < 0 ? [part.trim(), ""] : [part.slice(0, end).trim(), part.slice(end + 1).trim()];
    }),
  );
  const description = sections.get("Who she is")?.replaceAll("**", "");
  if (!description) throw new Error('character file needs a "## Who she is" section');

  const examples = [...(sections.get("Example chats") ?? "").matchAll(/^User: (.+)\nHer: (.+)$/gm)]
    .map(([, user, her]) => ({ user: user!.trim(), her: her!.trim() }));
  if (examples.length === 0) throw new Error('character file needs "User:" and "Her:" pairs under "## Example chats"');
  return { description, examples };
}
