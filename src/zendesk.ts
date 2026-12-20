/** The Zendesk calls the action makes. Every comment it writes is an internal note. */

import { FetchLike, HttpResult, Sleep, TransportError, sendJson } from "./http";

/**
 * How the action signs in. Zendesk is retiring API tokens (new accounts cannot
 * create them, and all of them stop working on April 30, 2027), so an OAuth
 * client is the way that lasts. The token sign-in stays for accounts that
 * already have one.
 */
export type ZendeskCredentials =
  | { kind: "oauth"; clientId: string; clientSecret: string }
  | { kind: "token"; email: string; token: string };

export interface ZendeskOptions {
  subdomain: string;
  credentials: ZendeskCredentials;
  fetchImpl: FetchLike;
  sleep: Sleep;
  /** Called with each access token, so that the caller can mask it in the log. */
  onAccessToken?: (accessToken: string) => void;
}

export interface ZendeskComment {
  /** The comment as Zendesk shows it to agents: HTML. */
  body: string;
  /** The words of the comment, with the HTML removed. */
  words: string;
  plainBody: string;
}

/** What became of a ticket in one run. */
export type NoteOutcome = "added" | "already_noted";

export interface Zendesk {
  subdomain: string;
  /** Signs in. With an OAuth client this asks for the access token; with an API token there is nothing to ask. */
  signIn(): Promise<void>;
  /** The ticket's comments, oldest first, over as many pages as Zendesk returns. */
  comments(ticketId: string): Promise<ZendeskComment[]>;
  /** True when a comment on the ticket starts with the key. */
  hasNote(ticketId: string, key: string): Promise<boolean>;
  /**
   * Adds the internal note, unless the ticket already has a comment that starts
   * with the key. When the answer to the write is lost, the ticket is read again
   * before the next try, so that a note is never added twice.
   */
  addNoteOnce(ticketId: string, key: string, text: string): Promise<NoteOutcome>;
  /** Adds a tag to the ticket and leaves its other tags in place. Adding a tag twice changes nothing. */
  addTag(ticketId: string, tag: string): Promise<void>;
}

const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const TICKET_ID = /^\d+$/;
const MAX_COMMENT_PAGES = 100;
/** Reading a ticket's comments and writing a note and a tag. */
const OAUTH_SCOPE = "tickets:read tickets:write";
/** Tries for a note whose answer was lost. Each try after the first follows a new read of the ticket. */
const NOTE_ATTEMPTS = 3;
/** Waits before the ticket is read again after a lost answer, so that Zendesk has time to show the note. */
const NOTE_RETRY_DELAYS_MS = [2000, 4000];

export class ZendeskConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZendeskConfigError";
  }
}

/** Zendesk answered with an error status. The message holds the status and Zendesk's error code only. */
export class ZendeskError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "ZendeskError";
    this.status = status;
  }
}

/** Zendesk did not accept the sign-in. Nothing else can be tried until the settings are fixed. */
export class ZendeskAuthError extends ZendeskError {
  constructor(message: string, status: number | null = null) {
    super(message, status);
    this.name = "ZendeskAuthError";
  }
}

/**
 * True when Zendesk may have applied a write without its answer coming back:
 * the connection failed, or Zendesk answered with a server error. Such a write
 * is never simply repeated.
 */
export function answerWasLost(error: unknown): boolean {
  if (error instanceof ZendeskAuthError) return false;
  if (error instanceof TransportError) return true;
  return error instanceof ZendeskError && (error.status ?? 0) >= 500;
}

function normalize(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/** Cuts the markup out of an HTML comment with plain searches, so that a long comment costs little time. */
function stripTags(html: string): string {
  let words = "";
  let from = 0;
  let open = html.indexOf("<");
  while (open !== -1) {
    const close = html.indexOf(">", open);
    // A "<" with no ">" after it is text, not markup.
    if (close === -1) break;
    words += `${html.slice(from, open)} `;
    from = close + 1;
    open = html.indexOf("<", from);
  }
  return words + html.slice(from);
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": " ",
};

/** The words of an HTML comment, without its markup, so that a link cannot hide the sentence around it. */
function wordsOf(html: string): string {
  return normalize(
    stripTags(html).replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity] ?? entity),
  );
}

/** Zendesk's error code, when it sent a plain one, such as "Unauthorized" or "invalid_client". */
function errorCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("error" in body)) return null;
  const code = (body as { error?: unknown }).error;
  return typeof code === "string" && /^[A-Za-z_]+$/.test(code) ? code : null;
}

function answered(result: HttpResult): string {
  const code = errorCode(result.body);
  return `Zendesk answered ${result.status}${code ? ` (${code})` : ""}`;
}

function failure(result: HttpResult): ZendeskError {
  return new ZendeskError(`${answered(result)}.`, result.status);
}

function requireTicketId(ticketId: string): void {
  if (!TICKET_ID.test(ticketId)) {
    throw new ZendeskConfigError("A ticket number must contain digits only.");
  }
}

export function createZendesk(options: ZendeskOptions): Zendesk {
  const subdomain = options.subdomain.trim().toLowerCase();
  if (!SUBDOMAIN.test(subdomain)) {
    throw new ZendeskConfigError(
      "zendesk_subdomain must contain letters, digits and hyphens only, for example \"acme\" for acme.zendesk.com.",
    );
  }
  const base = `https://${subdomain}.zendesk.com`;
  const { credentials } = options;
  // Signed in once per run: with an OAuth client, a request for an access token is made the first time it is needed.
  let authorization: string | null = null;

  async function requestAccessToken(clientId: string, clientSecret: string): Promise<void> {
    const result = await sendJson(
      `${base}/oauth/tokens`,
      {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "client_credentials",
          client_id: clientId,
          client_secret: clientSecret,
          scope: OAUTH_SCOPE,
        }),
      },
      // Asking twice is harmless: Zendesk then gives out a second token.
      { fetchImpl: options.fetchImpl, sleep: options.sleep, retryTransportErrors: true },
    );
    if (result.status < 200 || result.status >= 300) {
      throw new ZendeskAuthError(
        `${answered(result)} when asked for an access token. Check zendesk_subdomain, zendesk_client_id and zendesk_client_secret, and that the OAuth client allows the scopes "tickets:read" and "tickets:write".`,
        result.status,
      );
    }
    const accessToken = (result.body as { access_token?: unknown } | null)?.access_token;
    if (typeof accessToken !== "string" || !accessToken) {
      throw new ZendeskAuthError("Zendesk did not return an access token.");
    }
    options.onAccessToken?.(accessToken);
    authorization = `Bearer ${accessToken}`;
  }

  async function signIn(): Promise<void> {
    if (authorization) return;
    if (credentials.kind === "token") {
      // Zendesk takes an API token as the password of "email/token".
      authorization = `Basic ${Buffer.from(`${credentials.email}/token:${credentials.token}`).toString("base64")}`;
      return;
    }
    await requestAccessToken(credentials.clientId, credentials.clientSecret);
  }

  interface RetryRules {
    retryTransportErrors?: boolean;
    retryServerErrors?: boolean;
  }

  /** One request to the Support API. Throws for every answer that is not a success. */
  async function call(path: string, init: RequestInit = {}, retry: RetryRules = {}): Promise<HttpResult> {
    const send = async (): Promise<HttpResult> =>
      sendJson(
        `${base}/api/v2${path}`,
        {
          ...init,
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: authorization!,
            ...(init.headers as Record<string, string> | undefined),
          },
        },
        { fetchImpl: options.fetchImpl, sleep: options.sleep, ...retry },
      );
    await signIn();
    let result = await send();
    // An access token can run out during a long run. A refused request was not applied, so it is safe to send again.
    if (result.status === 401 && credentials.kind === "oauth") {
      authorization = null;
      await signIn();
      result = await send();
    }
    if (result.status === 401) {
      const check =
        credentials.kind === "oauth"
          ? "zendesk_client_id and zendesk_client_secret"
          : "zendesk_email and zendesk_api_token";
      throw new ZendeskAuthError(
        `${answered(result)}. Zendesk did not accept the sign-in. Check zendesk_subdomain, ${check}.`,
        result.status,
      );
    }
    if (result.status < 200 || result.status >= 300) {
      throw failure(result);
    }
    return result;
  }

  async function comments(ticketId: string): Promise<ZendeskComment[]> {
    requireTicketId(ticketId);
    const found: ZendeskComment[] = [];
    let page = 1;
    let url: string | null = `/tickets/${ticketId}/comments.json?per_page=100`;
    while (url) {
      if (page > MAX_COMMENT_PAGES) {
        // The newest comments, where this action's note would be, are the ones not read.
        throw new ZendeskError(
          `It has more comments than the action reads (${MAX_COMMENT_PAGES * 100}), so the action could not check for an existing note.`,
        );
      }
      const result = await call(url, {}, { retryTransportErrors: true });
      const list = (result.body as { comments?: unknown } | null)?.comments;
      if (Array.isArray(list)) {
        for (const entry of list as { body?: unknown; plain_body?: unknown }[]) {
          const body = typeof entry?.body === "string" ? entry.body : "";
          found.push({ body: normalize(body), words: wordsOf(body), plainBody: normalize(entry?.plain_body) });
        }
      }
      // Zendesk's next_page is an absolute address on the same account; anything else is ignored.
      const next = (result.body as { next_page?: unknown } | null)?.next_page;
      url =
        typeof next === "string" && next.startsWith(`${base}/`)
          ? next.slice(base.length + "/api/v2".length)
          : null;
      page += 1;
    }
    return found;
  }

  async function hasNote(ticketId: string, key: string): Promise<boolean> {
    // A note of this action always starts with the key and a bracket, so a comment counts only when it
    // starts that way. An agent's reply that quotes the wording does not count. A tag or a pull request
    // number cannot be extended by a space and a bracket, so that start names one change only.
    const opening = `${normalize(key)} (`;
    const all = await comments(ticketId);
    return all.some((comment) => [comment.plainBody, comment.words].some((text) => text.startsWith(opening)));
  }

  async function addNoteOnce(ticketId: string, key: string, text: string): Promise<NoteOutcome> {
    requireTicketId(ticketId);
    for (let attempt = 1; ; attempt += 1) {
      if (await hasNote(ticketId, key)) return "already_noted";
      try {
        // A note is never sent twice on the word of a failed request alone: the answer may be lost after
        // Zendesk added it. A rate limit is retried inside the request, because a refused request was not applied.
        await call(
          `/tickets/${ticketId}.json`,
          {
            method: "PUT",
            body: JSON.stringify({ ticket: { comment: { body: text, public: false } } }),
          },
          { retryTransportErrors: false, retryServerErrors: false },
        );
        return "added";
      } catch (error) {
        if (!answerWasLost(error) || attempt >= NOTE_ATTEMPTS) throw error;
        // The ticket is read again before the next try, after a moment in which Zendesk can show the note.
        await options.sleep(NOTE_RETRY_DELAYS_MS[Math.min(attempt - 1, NOTE_RETRY_DELAYS_MS.length - 1)]!);
      }
    }
  }

  async function addTag(ticketId: string, tag: string): Promise<void> {
    requireTicketId(ticketId);
    // This endpoint adds to the ticket's tags and leaves the existing ones in place. Adding a tag that is
    // already there changes nothing, so this request is safe to repeat.
    await call(`/tickets/${ticketId}/tags.json`, {
      method: "PUT",
      body: JSON.stringify({ tags: [tag] }),
    });
  }

  return { subdomain, signIn, comments, hasNote, addNoteOnce, addTag };
}

export { TransportError };
