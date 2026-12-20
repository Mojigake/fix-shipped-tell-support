/** One JSON request with a timeout and a little retry, shared by all three services. */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type Sleep = (milliseconds: number) => Promise<void>;

export interface HttpResult {
  status: number;
  headers: Headers;
  /** The parsed JSON body, or the raw text when the body is not JSON. */
  body: unknown;
}

export interface SendOptions {
  fetchImpl: FetchLike;
  sleep: Sleep;
  /** Total attempts, including the first one. */
  attempts?: number;
  timeoutMs?: number;
  /** Longest wait between attempts; Retry-After is capped at this. */
  maxRetryDelayMs?: number;
}

/** A request that did not complete. The message never contains the full address. */
export class TransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransportError";
  }
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "the server";
  }
}

function reasonOf(error: unknown): string {
  const name = error instanceof Error ? error.name : "Error";
  return /^[A-Za-z]+$/.test(name) ? name : "Error";
}

function retryDelayMs(headers: Headers, attempt: number, maximumMs: number): number {
  const retryAfter = Number(headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, maximumMs);
  }
  return Math.min(1000 * attempt, maximumMs);
}

export async function sendJson(
  url: string,
  init: RequestInit,
  options: SendOptions,
): Promise<HttpResult> {
  const attempts = options.attempts ?? 3;
  for (let attempt = 1; ; attempt += 1) {
    let response: Response;
    try {
      response = await options.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(options.timeoutMs ?? 15000),
      });
    } catch (error) {
      throw new TransportError(`The request to ${hostOf(url)} did not complete (${reasonOf(error)}).`);
    }
    const text = await response.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (RETRYABLE_STATUSES.has(response.status) && attempt < attempts) {
      await options.sleep(retryDelayMs(response.headers, attempt, options.maxRetryDelayMs ?? 30000));
      continue;
    }
    return { status: response.status, headers: response.headers, body };
  }
}
