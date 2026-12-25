/** The few Node APIs `store.ts` uses, so the repo does not need all of Node's types. */
declare module "node:sqlite" {
  type Value = string | number | null | Uint8Array;
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): {
      run(...values: Value[]): { changes: number | bigint };
      get(...values: Value[]): Record<string, Value> | undefined;
      all(...values: Value[]): Record<string, Value>[];
    };
    close(): void;
  }
}
declare module "node:http" {
  export interface Incoming extends AsyncIterable<Uint8Array> { method: string; url: string; headers: Record<string, string | undefined> }
  export interface Outgoing { writeHead(status: number, headers: Record<string, string>): Outgoing; end(text: string): void }
  export interface Server {
    listen(port: number, host: string, ready: () => void): Server;
    on(event: "error", handler: (error: Error & { code?: string }) => void): Server;
    address(): { port: number };
    close(): void;
  }
  export function createServer(handler: (req: Incoming, res: Outgoing) => void): Server;
}
declare module "node:crypto" {
  export function createHash(name: "sha256"): { update(text: string): { digest(): Uint8Array } };
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
}
declare module "node:fs" { export function mkdirSync(path: string, options: { recursive: true }): void }
declare module "node:os" { export function homedir(): string }
declare module "node:path" {
  export function dirname(path: string): string;
  export function join(...parts: string[]): string;
}
interface ImportMeta { main?: boolean }
declare const process: { env: Record<string, string | undefined>; exit(code: number): never };
