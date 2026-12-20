import { FetchLike, Sleep } from "../http";
import { RunContext, RunEvent, RunInputs, RunLogger } from "../run";

/** One request the action made, with its parsed body. */
export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface Reply {
  /** Defaults to 200. */
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export type Router = (call: RecordedCall) => Reply | undefined;

/** A fetch stand-in that records every request and answers from the router. */
export function fakeFetch(router: Router = () => undefined): { fetchImpl: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    let body: unknown = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call = { url, method: init?.method ?? "GET", headers, body };
    calls.push(call);
    const reply = router(call) ?? {};
    const payload =
      reply.body === undefined ? "" : typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return new Response(payload, { status: reply.status ?? 200, headers: reply.headers });
  };
  return { fetchImpl, calls };
}

/** A sleep that waits for nothing and records what was asked of it. */
export function recordingSleep(): { sleep: Sleep; delays: number[] } {
  const delays: number[] = [];
  const sleep: Sleep = async (milliseconds) => {
    delays.push(milliseconds);
  };
  return { sleep, delays };
}

export interface LogLines {
  info: string[];
  warn: string[];
  error: string[];
}

/** A logger that writes each line into a list the test can read. */
export function recordingLogger(): { lines: LogLines; logger: RunLogger } {
  const lines: LogLines = { info: [], warn: [], error: [] };
  const logger: RunLogger = {
    info: (message) => {
      lines.info.push(message);
    },
    warn: (message) => {
      lines.warn.push(message);
    },
    error: (message) => {
      lines.error.push(message);
    },
  };
  return { lines, logger };
}

export const TOKEN = "zd-secret-token";
export const CLIENT_SECRET = "zd-oauth-client-secret";
export const ACCESS_TOKEN = "zd-oauth-access-token";
export const WEBHOOK = "https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXXXXXXXXXX";

export const defaultInputs: RunInputs = {
  githubToken: "github-secret-token",
  zendeskSubdomain: "acme",
  zendeskClientId: "",
  zendeskClientSecret: "",
  zendeskEmail: "agent@example.com",
  zendeskApiToken: TOKEN,
  slackWebhookUrl: "",
  tag: "fix-shipped",
  dryRun: false,
  ticketPattern: "",
};

/** The same inputs, signed in with an OAuth client instead of an API token. */
export const oauthInputs: RunInputs = {
  ...defaultInputs,
  zendeskClientId: "zd-oauth-client-id",
  zendeskClientSecret: CLIENT_SECRET,
  zendeskEmail: "",
  zendeskApiToken: "",
};

export interface Harness {
  context: RunContext;
  calls: RecordedCall[];
  log: LogLines;
  outputs: Record<string, string>;
  delays: number[];
  /** Every value the action asked to keep out of the log. */
  masked: string[];
}

export function harness(router: Router = () => undefined): Harness {
  const { fetchImpl, calls } = fakeFetch(router);
  const { sleep, delays } = recordingSleep();
  const { lines: log, logger } = recordingLogger();
  const outputs: Record<string, string> = {};
  const masked: string[] = [];
  const context: RunContext = {
    repository: "acme/api",
    apiUrl: "https://api.github.com",
    log: logger,
    mask: (value) => {
      masked.push(value);
    },
    setOutput: (name, value) => {
      outputs[name] = value;
    },
    fetchImpl,
    sleep,
  };
  return { context, calls, log, outputs, delays, masked };
}

export function mergedPullRequestEvent(
  pullRequest: Partial<{
    title: string;
    body: string;
    merged: boolean;
    number: number;
    html_url: string;
    /** True for a pull request whose commits live in another repository. */
    fromFork: boolean;
    /** True for a pull request whose head names no repository, which is what a deleted fork looks like. */
    headRepositoryMissing: boolean;
    /** True for a payload without a head at all, which is not what GitHub sends. */
    withoutHead: boolean;
  }> = {},
  event: { action?: string; author?: string } = {},
): RunEvent {
  const rest: Record<string, unknown> = { ...pullRequest };
  for (const option of ["fromFork", "headRepositoryMissing", "withoutHead"]) delete rest[option];
  const full_name = pullRequest.fromFork ? "someone/api" : "acme/api";
  // The part of the payload that tells a fork apart.
  const head = pullRequest.withoutHead
    ? {}
    : { ref: "fix/login" };
  const withRepository = { ...head, repo: { full_name, fork: pullRequest.fromFork === true } };
  return {
    name: "pull_request",
    payload: {
      action: event.action ?? "closed",
      pull_request: {
        number: 123,
        title: "Fix the login loop",
        body: "",
        merged: true,
        html_url: "https://github.com/acme/api/pull/123",
        ...(pullRequest.withoutHead ? {} : { head: pullRequest.headRepositoryMissing ? head : withRepository }),
        ...(event.author ? { user: { login: event.author } } : {}),
        ...rest,
      },
    },
  };
}

export function releaseEvent(
  release: Partial<{ tag_name: string; name: string; body: string; html_url: string }> = {},
  event: { action?: string } = {},
): RunEvent {
  return {
    name: "release",
    payload: {
      action: event.action ?? "published",
      release: {
        tag_name: "v1.2.0",
        name: "",
        body: "",
        html_url: "https://github.com/acme/api/releases/tag/v1.2.0",
        ...release,
      },
    },
  };
}

export const COMMITS_URL = "https://api.github.com/repos/acme/api/pulls/123/commits?per_page=100";
export const ZENDESK = "https://acme.zendesk.com/api/v2";

export function commentsUrl(ticketId: string): string {
  return `${ZENDESK}/tickets/${ticketId}/comments.json?per_page=100`;
}

export function noteUrl(ticketId: string): string {
  return `${ZENDESK}/tickets/${ticketId}.json`;
}

export function tagUrl(ticketId: string): string {
  return `${ZENDESK}/tickets/${ticketId}/tags.json`;
}

/** The note the action writes for pull request 123 of acme/api, as Zendesk keeps it when it stores HTML. */
export const NOTE_AS_HTML =
  '<p>Fix merged in acme/api#123 (<a href="https://github.com/acme/api/pull/123" rel="nofollow">https://github.com/acme/api/pull/123</a>). Let the customer know.</p>';

/** Serves the pull request's commit messages, as many as the list has. */
export function commitsReply(messages: string[]): Reply {
  return { body: messages.map((message) => ({ commit: { message } })) };
}

/** The recorded requests whose address contains the given text and, if given, whose method matches. */
export function callsTo(calls: RecordedCall[], urlPart: string, method?: string): RecordedCall[] {
  return calls.filter((call) => call.url.includes(urlPart) && (method === undefined || call.method === method));
}
