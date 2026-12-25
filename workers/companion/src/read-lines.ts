import { ModelUnavailable } from "@companion/shared";

/** Reads a streamed answer line by line. Lines and letters can be split between two chunks. */
export async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = rest.split("\n");
      rest = done ? "" : lines.pop()!;
      for (const line of lines) if (line.trim()) yield line.trim();
      if (done) return;
    }
  } catch {
    // The connection dropped. The original error is left out: it could hold an address.
    throw new ModelUnavailable("offline");
  } finally {
    // Also runs when the caller stops early, so the model stops working.
    await reader.cancel().catch(() => {});
  }
}
