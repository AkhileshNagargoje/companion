import { ModelUnavailable } from "@companion/shared";

/** How to reach a program on the owner's PC. */
export interface PcConfig {
  /** `http://localhost:<port>`. A Workers VPC binding ignores the host and port. */
  url: string;
  headers?: Record<string, string>;
  /** In the Worker: `(url, init) => env.LOCAL_NODE.fetch(url, init)`, the Workers VPC binding. */
  fetch?: typeof fetch;
}

/** Cloudflare's own errors for a tunnel whose PC is off. */
const OFFLINE_STATUS = new Set([502, 503, 504, 521, 522, 523, 524, 530]);

/** Posts JSON to the PC. Throws `ModelUnavailable` without any text or address in it. */
export function createPcPost(config: PcConfig, timeoutMs: number) {
  const send = config.fetch ?? fetch;

  return async function post(path: string, body: object): Promise<Response> {
    let response: Response;
    try {
      response = await send(new URL(path, config.url).toString(), {
        method: "POST",
        headers: { "content-type": "application/json", ...config.headers },
        body: JSON.stringify(body),
        // Nothing on the PC redirects, so a redirect is not an answer.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      // The original error is dropped on purpose: it could hold an address.
      throw new ModelUnavailable("offline");
    }
    if (response.ok && response.body) return response;
    // Workers VPC reports an unreachable PC as a 500 such as "ProxyError: destination_not_found".
    const unreachable = response.status === 500 && (await response.text().catch(() => "")).startsWith("ProxyError:");
    if (!response.bodyUsed) await response.body?.cancel();
    throw new ModelUnavailable(unreachable || OFFLINE_STATUS.has(response.status) ? "offline" : "error");
  };
}
