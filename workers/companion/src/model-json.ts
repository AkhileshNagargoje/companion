/** Helpers for asking a model for JSON and reading its answer without trusting it. */

export const keysOf = <T extends object>(table: T) => Object.keys(table) as (keyof T & string)[];

/**
 * A strict object schema. Ollama writes the properties in alphabetical order, so name them in
 * the order the model should think.
 */
export const objectSchema = (properties: Record<string, unknown>) =>
  ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

export const choice = (table: object) => ({ type: "string", enum: keysOf(table) });

/** Looks up a word the model chose. Anything that is not in the table gives undefined. */
export function pick<T extends object>(table: T, key: unknown): T[keyof T] | undefined {
  return typeof key === "string" && Object.hasOwn(table, key) ? table[key as keyof T] : undefined;
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const records = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord) : []);

/** Models sometimes wrap JSON in a code fence or a sentence. */
export function readJson(answer: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}
