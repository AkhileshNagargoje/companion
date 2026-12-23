import { expect, test } from "vitest";
import sample from "../../../CHARACTER.sample.md?raw";
import { parseCharacter } from "./character.ts";

test("reads the sample character", () => {
  const c = parseCharacter(sample);
  expect(c.description).toContain("plant shop");
  expect(c.examples).toHaveLength(2);
  expect(c.examples[0]).toEqual({ user: "I finally watered my cactus", her: "Bold move. How is it taking the news?" });
});

test("reads Windows line endings", () => {
  const c = parseCharacter("# X\r\n\r\n## Who she is\r\n- calm\r\n\r\n## Example chats\r\n\r\nUser: hi\r\nHer: hey\r\n");
  expect(c).toEqual({ description: "- calm", examples: [{ user: "hi", her: "hey" }] });
});

test("says what is missing", () => {
  expect(() => parseCharacter("# X")).toThrow("Who she is");
  expect(() => parseCharacter("## Who she is\ncalm")).toThrow("Example chats");
});
