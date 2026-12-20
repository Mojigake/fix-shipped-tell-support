import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACCESS_TOKEN,
  CLIENT_SECRET,
  COMMITS_URL,
  TOKEN,
  WEBHOOK,
  ZENDESK,
  callsTo,
  commitsReply,
  harness,
  defaultInputs,
  oauthInputs,
  mergedPullRequestEvent,
  releaseEvent,
  type Reply,
  type Router,
} from "./helpers";
import { ActionError, MAX_TICKETS_PER_RUN, run } from "../run";

const NOTE =
  "Fix merged in acme/api#123 (https://github.com/acme/api/pull/123). Let the customer know.";
const RELEASE_NOTE =
  "Fix released in v1.2.0 (https://github.com/acme/api/releases/tag/v1.2.0). Let the customer know.";

interface ZendeskState {
  commits?: string[];
  /** Comments already on a ticket, by ticket number. */
  comments?: Record<string, Record<string, unknown>[]>;
  /** Status for one ticket's comment listing, by ticket number. */
  commentStatus?: Record<string, number>;
  noteStatus?: number;
  tagStatus?: number;
  slackStatus?: number;
  /** Status for the request of an OAuth access token, when it should fail. */
  tokenStatus?: number;
  extra?: Router;
}

/** Serves GitHub, Zendesk and Slack the way the action expects, with the given variations. */
function standardRouter(state: ZendeskState): Router {
  return (call) => {
    const extra = state.extra?.(call);
    if (extra) return extra;
    if (call.url.startsWith(COMMITS_URL)) return commitsReply(state.commits ?? []);
    if (call.url === WEBHOOK) return { status: state.slackStatus ?? 200, body: "ok" };
    if (call.url === "https://acme.zendesk.com/oauth/tokens") {
      if (state.tokenStatus) return { status: state.tokenStatus, body: { error: "invalid_client" } };
      return { status: 201, body: { access_token: ACCESS_TOKEN, token_type: "bearer", expires_in: 1800 } };
    }
    const comments = /\/tickets\/(\d+)\/comments\.json/.exec(call.url);
    if (comments) {
      const status = state.commentStatus?.[comments[1] ?? ""];
      if (status) return { status, body: { error: "RecordNotFound" } };
      return { body: { comments: state.comments?.[comments[1] ?? ""] ?? [] } };
    }
    if (/\/tickets\/\d+\.json$/.test(call.url)) {
      return { status: state.noteStatus ?? 200, body: { error: "Unauthorized" } };
    }
    if (/\/tickets\/\d+\/tags\.json$/.test(call.url)) {
      return { status: state.tagStatus ?? 200, body: {} };
    }
    return undefined;
  };
}

const allLogLines = (log: { info: string[]; warn: string[]; error: string[] }): string => [
  ...log.info,
  ...log.warn,
  ...log.error,
].join("\n");

test("a merged pull request: each ticket gets an internal note and the tag, then Slack gets one message", async () => {
  const h = harness(standardRouter({ commits: ["Fix the redirect", "Handles ZD-103 as well"] }));
  await run(
    { ...defaultInputs, slackWebhookUrl: WEBHOOK },
    mergedPullRequestEvent({ title: "Fix the login loop ZD-101", body: "Also covers zendesk #102." }),
    h.context,
  );

  assert.deepEqual(h.outputs, { tickets: "101,102,103" });

  const [github] = callsTo(h.calls, "api.github.com");
  assert.equal(github.headers.authorization, "Bearer github-secret-token");

  const notes = h.calls.filter((call) => call.method === "PUT" && !call.url.endsWith("/tags.json"));
  assert.deepEqual(
    notes.map((call) => call.url),
    ["101", "102", "103"].map((id) => `${ZENDESK}/tickets/${id}.json`),
  );
  for (const call of notes) {
    assert.deepEqual(call.body, { ticket: { comment: { body: NOTE, public: false } } });
    assert.equal(
      call.headers.authorization,
      `Basic ${Buffer.from(`agent@example.com/token:${TOKEN}`).toString("base64")}`,
    );
  }
  // Every ticket is read before anything is written to it.
  assert.deepEqual(
    callsTo(h.calls, "/tickets/101").map((call) => call.method),
    ["GET", "PUT", "PUT"],
  );
  assert.deepEqual(
    callsTo(h.calls, "/tags.json").map((call) => call.body),
    [{ tags: ["fix-shipped"] }, { tags: ["fix-shipped"] }, { tags: ["fix-shipped"] }],
  );

  const slack = callsTo(h.calls, "hooks.slack.com");
  assert.equal(slack.length, 1);
  assert.equal(
    (slack[0]?.body as { text: string }).text,
    [
      "Fix shipped in acme/api",
      "Pull request <https://github.com/acme/api/pull/123|#123> merged.",
      "Internal note added to: <https://acme.zendesk.com/agent/tickets/101|101>, <https://acme.zendesk.com/agent/tickets/102|102>, <https://acme.zendesk.com/agent/tickets/103|103>",
    ].join("\n"),
  );
});

test("the log never shows the token, the pull request text or the commit messages", async () => {
  const h = harness(standardRouter({ commits: ["Handles ZD-103 in the session refresh code"] }));
  await run(
    { ...defaultInputs, zendeskApiToken: TOKEN },
    mergedPullRequestEvent({ title: "Secret customer wording ZD-101", body: "Confidential detail zendesk #102." }),
    h.context,
  );
  const logged = allLogLines(h.log);
  for (const hidden of [
    TOKEN,
    "Secret customer wording",
    "Confidential detail",
    "session refresh code",
    "agent@example.com",
    Buffer.from(`agent@example.com/token:${TOKEN}`).toString("base64"),
  ]) {
    assert.ok(!logged.includes(hidden), `the log must not contain: ${hidden}`);
  }
  assert.match(logged, /Found 3 ticket reference\(s\) in the title, body, commit message: 101, 102, 103\./);
});

test("a pull request that was closed without merging does nothing", async () => {
  const h = harness();
  await run(defaultInputs, mergedPullRequestEvent({ merged: false, title: "ZD-101" }), h.context);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.outputs, { tickets: "" });
  assert.match(h.log.info.join("\n"), /closed without being merged/);
});

test("an event the action does not handle fails with a plain explanation", async () => {
  const h = harness();
  await assert.rejects(
    run(defaultInputs, { name: "push", payload: {} }, h.context),
    (error: unknown) => error instanceof ActionError && /started by "push"/.test(error.message),
  );
});

test("a release: the note names the tag and the release link, and no commit messages are read", async () => {
  const h = harness(standardRouter({}));
  await run(
    defaultInputs,
    releaseEvent({ name: "Release 1.2", body: "Fixes ZD-55 and zendesk #56." }),
    h.context,
  );
  assert.deepEqual(h.outputs, { tickets: "55,56" });
  assert.equal(callsTo(h.calls, "api.github.com").length, 0);
  const notes = h.calls.filter((call) => call.method === "PUT" && !call.url.endsWith("/tags.json"));
  for (const call of notes) {
    assert.deepEqual(call.body, { ticket: { comment: { body: RELEASE_NOTE, public: false } } });
  }
});

test("a ticket that already has the note is skipped, also when the note sits on a later comments page", async () => {
  const nextPage = `${ZENDESK}/tickets/101/comments.json?per_page=100&page=2`;
  const h = harness(
    standardRouter({
      commits: ["ZD-101 and ZD-102"],
      extra: (call) => {
        if (call.url === commentsPageOne()) {
          return { body: { comments: [{ body: "An older reply" }], next_page: nextPage } };
        }
        if (call.url === nextPage) {
          return {
            body: {
              comments: [
                {
                  plain_body: `  ${"Fix merged in acme/api#123 (https://github.com/acme/api/pull/123)."}   Let the customer know.  `,
                },
              ],
            },
          };
        }
        return undefined;
      },
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent(), h.context);

  assert.deepEqual(
    callsTo(h.calls, "/tickets/101").map((call) => `${call.method} ${call.url}`),
    [`GET ${commentsPageOne()}`, `GET ${nextPage}`],
  );
  assert.equal(callsTo(h.calls, "/tickets/102", "PUT").length, 2);
  assert.match(h.log.info.join("\n"), /Ticket 101 already has a note for this pull request\. Skipped\./);
});

function commentsPageOne(): string {
  return `${ZENDESK}/tickets/101/comments.json?per_page=100`;
}

test("a dry run prints the notes it would add and sends nothing anywhere it could change something", async () => {
  const h = harness(standardRouter({ commits: ["Handles ZD-103"], slackStatus: 200 }));
  await run(
    {
      ...defaultInputs,
      zendeskSubdomain: "",
      zendeskEmail: "",
      zendeskApiToken: "",
      slackWebhookUrl: WEBHOOK,
      dryRun: true,
    },
    mergedPullRequestEvent({ title: "Fix the login loop ZD-101", body: "zendesk #102" }),
    h.context,
  );

  assert.deepEqual(h.outputs, { tickets: "101,102,103" });
  assert.equal(callsTo(h.calls, "zendesk.com").length, 0);
  assert.equal(callsTo(h.calls, "hooks.slack.com").length, 0);
  for (const ticketId of ["101", "102", "103"]) {
    assert.ok(
      h.log.info.includes(
        `[dry run] Ticket ${ticketId} would get the internal note "${NOTE}" and the tag "fix-shipped".`,
      ),
    );
  }
  assert.ok(h.log.info.includes("[dry run] Slack would get this message:"));
});

test("when no ticket is referenced nothing is sent, even with a webhook configured", async () => {
  const h = harness(standardRouter({}));
  await run(
    { ...defaultInputs, slackWebhookUrl: WEBHOOK },
    mergedPullRequestEvent({ title: "Tidy the imports" }),
    h.context,
  );
  assert.deepEqual(h.outputs, { tickets: "" });
  assert.equal(callsTo(h.calls, "zendesk.com").length, 0);
  assert.equal(callsTo(h.calls, "hooks.slack.com").length, 0);
});

test("an empty tag turns tagging off", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101"] }));
  await run({ ...defaultInputs, tag: "" }, mergedPullRequestEvent(), h.context);
  assert.equal(callsTo(h.calls, "/tags.json").length, 0);
  assert.equal(h.calls.filter((call) => call.method === "PUT").length, 1);
});

test("one failing ticket does not stop the others, and the run then fails", async () => {
  const h = harness(
    standardRouter({
      commits: ["ZD-101 and ZD-102"],
      commentStatus: { "102": 404 },
    }),
  );
  await assert.rejects(
    run({ ...defaultInputs, slackWebhookUrl: WEBHOOK }, mergedPullRequestEvent(), h.context),
    (error: unknown) =>
      error instanceof ActionError &&
      error.message === "1 of 2 ticket(s) could not be updated: 102. See the errors above.",
  );
  assert.deepEqual(h.log.error, ["Ticket 102: Zendesk answered 404 (RecordNotFound). The note was not added."]);
  assert.equal(callsTo(h.calls, "/tickets/101", "PUT").length, 2);
  assert.equal(callsTo(h.calls, "/tickets/102", "PUT").length, 0);
  // Slack hears about the tickets that were updated only.
  const slackText = (callsTo(h.calls, "hooks.slack.com")[0]?.body as { text: string }).text;
  assert.match(slackText, /tickets\/101\|101>$/);
  assert.ok(!slackText.includes("102"));
});

test("a failing tag is a warning, after the retries, and does not fail the run", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101"], tagStatus: 503 }));
  await run(defaultInputs, mergedPullRequestEvent(), h.context);
  assert.equal(callsTo(h.calls, "/tags.json").length, 3);
  assert.deepEqual(h.delays, [1000, 2000]);
  assert.deepEqual(h.log.warn, [
    'Ticket 101: Zendesk answered 503. The note was added, the tag "fix-shipped" was not.',
  ]);
});

test("a failing Slack message is a warning and does not fail the run", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101"], slackStatus: 500 }));
  await run({ ...defaultInputs, slackWebhookUrl: WEBHOOK }, mergedPullRequestEvent(), h.context);
  assert.deepEqual(h.log.warn, ["Slack answered 500. The Slack message was not sent."]);
});

test("a rate-limited request is retried after the wait Zendesk asks for", async () => {
  let tagRequests = 0;
  const h = harness(
    standardRouter({
      commits: ["ZD-101"],
      extra: (call) => {
        if (!call.url.endsWith("/tags.json")) return undefined;
        tagRequests += 1;
        return tagRequests === 1
          ? { status: 429, headers: { "retry-after": "2" } }
          : { status: 200, body: {} };
      },
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent(), h.context);
  assert.equal(tagRequests, 2);
  assert.deepEqual(h.delays, [2000]);
  assert.deepEqual(h.log.warn, []);
});

test("more tickets than the limit stop the run before Zendesk is contacted", async () => {
  const many = Array.from({ length: MAX_TICKETS_PER_RUN + 1 }, (_, index) => `ZD-${200 + index}`);
  const h = harness(standardRouter({}));
  await assert.rejects(
    run(defaultInputs, mergedPullRequestEvent({ body: many.join(", ") }), h.context),
    (error: unknown) => error instanceof ActionError && /exceed the limit of 50 per run/.test(error.message),
  );
  assert.equal(callsTo(h.calls, "zendesk.com").length, 0);
});

test("a broken ticket pattern stops the run before any request", async () => {
  const h = harness(standardRouter({}));
  await assert.rejects(
    run({ ...defaultInputs, ticketPattern: "([0-9+" }, mergedPullRequestEvent(), h.context),
    /not a valid regular expression/,
  );
  assert.equal(h.calls.length, 0);
});

test("a real run without a subdomain is refused before any request", async () => {
  const h = harness(standardRouter({}));
  await assert.rejects(
    run({ ...defaultInputs, zendeskSubdomain: "" }, mergedPullRequestEvent(), h.context),
    (error: unknown) =>
      error instanceof ActionError && error.message === "zendesk_subdomain is required unless dry_run is true.",
  );
  assert.equal(h.calls.length, 0);
});

test("a real run without a complete way of signing in is refused before any request", async () => {
  const withoutSignIn = { zendeskEmail: "", zendeskApiToken: "", zendeskClientId: "", zendeskClientSecret: "" };
  const incomplete = [
    withoutSignIn,
    // One half of a pair is not enough.
    { ...withoutSignIn, zendeskApiToken: TOKEN },
    { ...withoutSignIn, zendeskClientId: oauthInputs.zendeskClientId },
    { ...withoutSignIn, zendeskClientSecret: CLIENT_SECRET },
  ];
  for (const inputs of incomplete) {
    const h = harness(standardRouter({}));
    await assert.rejects(
      run({ ...defaultInputs, ...inputs }, mergedPullRequestEvent(), h.context),
      (error: unknown) =>
        error instanceof ActionError &&
        error.message ===
          "Sign in to Zendesk with zendesk_client_id and zendesk_client_secret, or with zendesk_email and zendesk_api_token, unless dry_run is true.",
    );
    assert.equal(h.calls.length, 0);
  }
});

test("with an OAuth client: one access-token request per run, then that token on every Zendesk request", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101 and ZD-102"] }));
  await run(oauthInputs, mergedPullRequestEvent(), h.context);

  const tokenRequests = callsTo(h.calls, "/oauth/tokens");
  assert.equal(tokenRequests.length, 1);
  assert.equal(tokenRequests[0]?.method, "POST");
  assert.deepEqual(tokenRequests[0]?.body, {
    grant_type: "client_credentials",
    client_id: "zd-oauth-client-id",
    client_secret: CLIENT_SECRET,
    scope: "tickets:read tickets:write",
  });

  const zendeskRequests = callsTo(h.calls, "/api/v2/");
  assert.equal(zendeskRequests.length, 6);
  for (const request of zendeskRequests) {
    assert.equal(request.headers.authorization, `Bearer ${ACCESS_TOKEN}`);
  }
  assert.ok(h.calls.indexOf(tokenRequests[0]!) < h.calls.indexOf(zendeskRequests[0]!));
  assert.deepEqual(h.masked, [ACCESS_TOKEN]);

  const logged = allLogLines(h.log);
  assert.ok(!logged.includes(CLIENT_SECRET));
  assert.ok(!logged.includes(ACCESS_TOKEN));
});

test("when both ways of signing in are given, the OAuth client is used", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101"] }));
  await run({ ...oauthInputs, zendeskEmail: "agent@example.com", zendeskApiToken: TOKEN }, mergedPullRequestEvent(), h.context);
  assert.equal(callsTo(h.calls, "/oauth/tokens").length, 1);
  assert.ok(!h.calls.some((call) => String(call.headers.authorization).startsWith("Basic ")));
});

test("a refused access token is reported by status and code, and no ticket is touched", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101"], tokenStatus: 401 }));
  await assert.rejects(
    run(oauthInputs, mergedPullRequestEvent(), h.context),
    (error: unknown) =>
      error instanceof ActionError && /1 of 1 ticket\(s\) could not be updated: 101/.test(error.message),
  );
  assert.deepEqual(h.log.error, [
    "Ticket 101: Zendesk answered 401 (invalid_client) when asked for an access token. The note was not added.",
  ]);
  assert.equal(callsTo(h.calls, "/api/v2/").length, 0);
  assert.equal(callsTo(h.calls, "/oauth/tokens").length, 1);
});

test("a wrong subdomain or webhook is refused before Zendesk or Slack is contacted", async () => {
  const badSubdomain = harness(standardRouter({ commits: ["ZD-101"] }));
  await assert.rejects(
    run({ ...defaultInputs, zendeskSubdomain: "acme.example.com" }, mergedPullRequestEvent(), badSubdomain.context),
    /zendesk_subdomain must contain letters, digits and hyphens only/,
  );
  assert.equal(callsTo(badSubdomain.calls, "zendesk.com").length, 0);

  const badWebhook = harness(standardRouter({ commits: ["ZD-101"] }));
  await assert.rejects(
    run(
      { ...defaultInputs, slackWebhookUrl: "https://example.com/webhook" },
      mergedPullRequestEvent(),
      badWebhook.context,
    ),
    /must be an https address on hooks\.slack\.com/,
  );
  assert.equal(callsTo(badWebhook.calls, "zendesk.com").length, 0);
  assert.equal(callsTo(badWebhook.calls, "example.com").length, 0);
});

test("an error answer from Zendesk is reported by status and code only", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101"], commentStatus: { "101": 401 } }));
  await assert.rejects(
    run(defaultInputs, mergedPullRequestEvent(), h.context),
    (error: unknown) => error instanceof ActionError && /1 of 1 ticket\(s\) could not be updated: 101/.test(error.message),
  );
  assert.deepEqual(h.log.error, ["Ticket 101: Zendesk answered 401 (RecordNotFound). The note was not added."]);
});

test("commit messages that cannot be read are a warning; the title and the body still count", async () => {
  const h = harness(
    standardRouter({
      extra: (call) => (call.url.startsWith(COMMITS_URL) ? { status: 403, body: { message: "Resource not accessible" } } : undefined),
    }),
  );
  await run(
    defaultInputs,
    mergedPullRequestEvent({ title: "Fix ZD-101", body: "And zendesk #102" }),
    h.context,
  );
  assert.deepEqual(h.outputs, { tickets: "101,102" });
  assert.deepEqual(h.log.warn, [
    "GitHub answered 403 when asked for the pull request's commits. Reading the title and the body only.",
  ]);
});

test("commit messages are read over more than one page", async () => {
  const secondPage = "https://api.github.com/repos/acme/api/pulls/123/commits?per_page=100&page=2";
  const h = harness(
    standardRouter({
      extra: (call) => {
        if (call.url.startsWith(COMMITS_URL) && !call.url.includes("page=2")) {
          return {
            ...commitsReply(["ZD-101"]),
            headers: { link: `<${secondPage}>; rel="next"` },
          };
        }
        if (call.url === secondPage) return commitsReply(["ZD-102"]);
        return undefined;
      },
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent(), h.context);
  assert.deepEqual(h.outputs, { tickets: "101,102" });
});

test("a custom pattern finds tickets on a company's own support address and ignores the default forms", async () => {
  const h = harness(standardRouter({}));
  await run(
    { ...defaultInputs, ticketPattern: "support\\.example\\.com/tickets/(\\d+)" },
    releaseEvent({ body: "https://support.example.com/tickets/55/details fixes ZD-999" }),
    h.context,
  );
  assert.deepEqual(h.outputs, { tickets: "55" });
});

test("the release link is built from the tag when the event has none", async () => {
  const h = harness(standardRouter({}));
  await run(defaultInputs, releaseEvent({ body: "ZD-55", html_url: "" }), h.context);
  const note = h.calls.find((call) => call.method === "PUT" && !call.url.endsWith("/tags.json"));
  const expected =
    "Fix released in v1.2.0 (https://github.com/acme/api/releases/tag/v1.2.0). Let the customer know.";
  assert.deepEqual(note?.body, { ticket: { comment: { body: expected, public: false } } });
});

test("a Slack reply that is not a success is retried and then reported", async () => {
  const replies: Reply[] = [{ status: 502 }, { status: 200, body: "ok" }];
  const h = harness((call) => (call.url === WEBHOOK ? replies.shift() : standardRouter({ commits: ["ZD-101"] })(call)));
  await run({ ...defaultInputs, slackWebhookUrl: WEBHOOK }, mergedPullRequestEvent(), h.context);
  assert.equal(callsTo(h.calls, "hooks.slack.com").length, 2);
  assert.deepEqual(h.delays, [1000]);
  assert.ok(h.log.info.includes("Slack message sent."));
});
