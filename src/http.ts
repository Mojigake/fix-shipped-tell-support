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
  /**
   * False for a request that must not be repeated when its answer is lost, such
   * as adding a comment. Default true.
   */
  retryTransportErrors?: boolean;
  /**
   * False for a request that may have been applied before Zendesk answered with
   * an error, such as adding a comment. A rate limit is always retried, because
   * a refused request was not applied. Default true.
   */
  retryServerErrors?: boolean;
}

/** A request that did not complete. The message never contains the full address. */
export class TransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransportError";
  }
}

/** Zendesk asks for at most a minute of waiting in Retry-After; this leaves room for more. */
const DEFAULT_MAX_RETRY_DELAY_MS = 120000;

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

function retryDelayMs(headers: Headers | null, attempt: number, maximumMs: number): number {
  const retryAfter = Number(headers?.get("retry-after"));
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
  const maximumDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  for (let attempt = 1; ; attempt += 1) {
    let response: Response;
    let text: string;
    try {
      response = await options.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(options.timeoutMs ?? 15000),
      });
      text = await response.text();
    } catch (error) {
      if (options.retryTransportErrors !== false && attempt < attempts) {
        await options.sleep(retryDelayMs(null, attempt, maximumDelayMs));
        continue;
      }
      throw new TransportError(`The request to ${hostOf(url)} did not complete (${reasonOf(error)}).`);
    }
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    const retryable =
      response.status === 429 || (options.retryServerErrors !== false && response.status >= 500);
    if (retryable && attempt < attempts) {
      await options.sleep(retryDelayMs(response.headers, attempt, maximumDelayMs));
      continue;
    }
    return { status: response.status, headers: response.headers, body };
  }
}
