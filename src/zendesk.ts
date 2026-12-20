/** The Zendesk calls the action makes. Every comment it writes is an internal note. */

import { FetchLike, HttpResult, Sleep, TransportError, sendJson } from "./http";

export interface ZendeskOptions {
  subdomain: string;
  email: string;
  token: string;
  fetchImpl: FetchLike;
  sleep: Sleep;
}

export interface ZendeskComment {
  body: string;
  plainBody: string;
}

export class ZendeskConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZendeskConfigError";
  }
}

/** Zendesk answered with an error status. The message holds the status and Zendesk's error code only. */
export class ZendeskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZendeskError";
  }
}

export interface Zendesk {
  subdomain: string;
  /** The ticket's comments, oldest first, over as many pages as Zendesk returns. */
  comments(ticketId: string): Promise<ZendeskComment[]>;
  /** True when a comment on the ticket contains the given sentence. */
  hasNote(ticketId: string, sentence: string): Promise<boolean>;
  addInternalNote(ticketId: string, text: string): Promise<void>;
  addTag(ticketId: string, tag: string): Promise<void>;
}

const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const TICKET_ID = /^\d+$/;
const MAX_COMMENT_PAGES = 20;

function normalize(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/** Zendesk's error code, when it sent a plain one, such as "Unauthorized". */
function errorCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("error" in body)) return null;
  const code = (body as { error?: unknown }).error;
  return typeof code === "string" && /^[A-Za-z]+$/.test(code) ? code : null;
}

function failureMessage(result: HttpResult): string {
  const code = errorCode(result.body);
  return `Zendesk answered ${result.status}${code ? ` (${code})` : ""}.`;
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
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    // Zendesk authenticates an API token as the password of "email/token".
    Authorization: `Basic ${Buffer.from(`${options.email}/token:${options.token}`).toString("base64")}`,
  };

  async function call(path: string, init: RequestInit = {}): Promise<HttpResult> {
    const result = await sendJson(
      `${base}/api/v2${path}`,
      { ...init, headers: { ...headers, ...(init.headers as Record<string, string> | undefined) } },
      { fetchImpl: options.fetchImpl, sleep: options.sleep },
    );
    if (result.status < 200 || result.status >= 300) {
      throw new ZendeskError(failureMessage(result));
    }
    return result;
  }

  return {
    subdomain,

    async comments(ticketId: string): Promise<ZendeskComment[]> {
      requireTicketId(ticketId);
      const comments: ZendeskComment[] = [];
      let page = 1;
      let url: string | null = `/tickets/${ticketId}/comments.json?per_page=100`;
      while (url && page <= MAX_COMMENT_PAGES) {
        const result = await call(url);
        const list = (result.body as { comments?: unknown } | null)?.comments;
        if (Array.isArray(list)) {
          for (const entry of list as { body?: unknown; plain_body?: unknown }[]) {
            comments.push({
              body: normalize(entry?.body),
              plainBody: normalize(entry?.plain_body),
            });
          }
        }
        // Zendesk's next_page is an absolute address on the same account; anything else is ignored.
        const next = (result.body as { next_page?: unknown } | null)?.next_page;
        url = typeof next === "string" && next.startsWith(`${base}/`) ? next.slice(base.length + "/api/v2".length) : null;
        page += 1;
      }
      return comments;
    },

    async hasNote(ticketId: string, sentence: string): Promise<boolean> {
      const wanted = normalize(sentence);
      const comments = await this.comments(ticketId);
      return comments.some(
        (comment) =>
          (comment.plainBody && comment.plainBody.includes(wanted)) ||
          (comment.body && comment.body.includes(wanted)),
      );
    },

    async addInternalNote(ticketId: string, text: string): Promise<void> {
      requireTicketId(ticketId);
      await call(`/tickets/${ticketId}.json`, {
        method: "PUT",
        body: JSON.stringify({ ticket: { comment: { body: text, public: false } } }),
      });
    },

    async addTag(ticketId: string, tag: string): Promise<void> {
      requireTicketId(ticketId);
      // This endpoint adds to the ticket's tags and leaves the existing ones in place.
      await call(`/tickets/${ticketId}/tags.json`, {
        method: "PUT",
        body: JSON.stringify({ tags: [tag] }),
      });
    },
  };
}

export { TransportError };
