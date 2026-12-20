import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACCESS_TOKEN,
  CLIENT_SECRET,
  COMMITS_URL,
  NOTE_AS_HTML,
  TOKEN,
  WEBHOOK,
  ZENDESK,
  callsTo,
  commitsReply,
  commentsUrl,
  harness,
  defaultInputs,
  noteUrl,
  oauthInputs,
  mergedPullRequestEvent,
  releaseEvent,
  tagUrl,
  type RecordedCall,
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
  /** Status for every call to the Support API, when the sign-in should be refused. */
  apiStatus?: number;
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
    if (state.apiStatus && call.url.startsWith(`${ZENDESK}/`)) {
      return { status: state.apiStatus, body: { error: "Unauthorized" } };
    }
    const comments = /\/tickets\/(\d+)\/comments\.json/.exec(call.url);
    if (comments) {
      const status = state.commentStatus?.[comments[1] ?? ""];
      if (status) return { status, body: { error: "RecordNotFound" } };
      return { body: { comments: state.comments?.[comments[1] ?? ""] ?? [] } };
    }
    if (/\/tickets\/\d+\.json$/.test(call.url)) {
      return { status: state.noteStatus ?? 200, body: {} };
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

const noteCalls = (calls: RecordedCall[]) =>
  calls.filter((call) => call.method === "PUT" && !call.url.endsWith("/tags.json"));

const slackText = (calls: RecordedCall[]): string =>
  (callsTo(calls, "hooks.slack.com")[0]?.body as { text: string }).text;

const SIGN_IN_REFUSED_TOKEN =
  "Zendesk answered 401 (Unauthorized). Zendesk did not accept the sign-in. Check zendesk_subdomain, zendesk_email and zendesk_api_token. No further ticket was tried.";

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

  assert.deepEqual(
    noteCalls(h.calls).map((call) => call.url),
    ["101", "102", "103"].map((id) => `${ZENDESK}/tickets/${id}.json`),
  );
  for (const call of noteCalls(h.calls)) {
    assert.deepEqual(call.body, { ticket: { comment: { body: NOTE, public: false } } });
    assert.equal(
      call.headers.authorization,
      `Basic ${Buffer.from(`agent@example.com/token:${TOKEN}`).toString("base64")}`,
    );
  }
  // Every ticket is read before anything is written to it.
  for (const ticketId of ["101", "102", "103"]) {
    const methods = callsTo(h.calls, `/tickets/${ticketId}`).map((call) => call.method);
    assert.equal(methods[0], "GET", `ticket ${ticketId} is read first`);
    assert.deepEqual(methods.slice(1), ["PUT", "PUT"], `ticket ${ticketId} then gets the note and the tag`);
  }
  assert.deepEqual(
    callsTo(h.calls, "/tags.json").map((call) => call.body),
    [{ tags: ["fix-shipped"] }, { tags: ["fix-shipped"] }, { tags: ["fix-shipped"] }],
  );

  const slack = callsTo(h.calls, "hooks.slack.com");
  assert.equal(slack.length, 1);
  assert.equal(
    slackText(h.calls),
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

test("a pull request event that is not a closing one says so and does nothing", async () => {
  const h = harness();
  await run(defaultInputs, mergedPullRequestEvent({ merged: false, title: "ZD-101" }, { action: "synchronize" }), h.context);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.outputs, { tickets: "" });
  assert.match(h.log.info.join("\n"), /this pull request event is "synchronize", not "closed"/);
});

test("a release event that is not a publication does nothing", async () => {
  const h = harness();
  await run(defaultInputs, releaseEvent({ body: "Fixes ZD-55" }, { action: "edited" }), h.context);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.outputs, { tickets: "" });
  assert.match(h.log.info.join("\n"), /this release event is "edited", not "published"/);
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
  for (const call of noteCalls(h.calls)) {
    assert.deepEqual(call.body, { ticket: { comment: { body: RELEASE_NOTE, public: false } } });
  }
});

test("a ticket that already has the note is left alone, also when the note sits on a later comments page", async () => {
  const nextPage = `${commentsUrl("101")}&page=2`;
  const h = harness(
    standardRouter({
      commits: ["ZD-101 and ZD-102"],
      extra: (call) => {
        if (call.url === commentsUrl("101")) {
          return { body: { comments: [{ body: "An older reply" }], next_page: nextPage } };
        }
        if (call.url === nextPage) {
          return {
            body: {
              comments: [
                {
                  plain_body: `  Fix merged in acme/api#123 (https://github.com/acme/api/pull/123).   Let the customer know.  `,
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

  const for101 = callsTo(h.calls, "/tickets/101").map((call) => `${call.method} ${call.url}`);
  assert.deepEqual(for101, [
    `GET ${commentsUrl("101")}`,
    `GET ${nextPage}`,
    // The note is not sent again. The tag is tried, because adding a tag twice changes nothing.
    `PUT ${ZENDESK}/tickets/101/tags.json`,
  ]);
  assert.equal(callsTo(h.calls, "/tickets/102", "PUT").length, 2);
  assert.match(h.log.info.join("\n"), /Ticket 101 already has a note for this pull request\. The note was not added again\./);
});

test("a note Zendesk kept as HTML, or shows with another link text, is still recognised", async () => {
  const h = harness(
    standardRouter({
      commits: ["ZD-101 and ZD-102 and ZD-103"],
      comments: {
        "101": [{ body: NOTE_AS_HTML }],
        "102": [{ plain_body: "Fix merged in acme/api#123 (github.com/acme/api/pull/123). Let the customer know." }],
        "103": [{ body: "<p>An earlier reply</p>" }],
      },
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent(), h.context);
  assert.deepEqual(
    noteCalls(h.calls).map((call) => call.url),
    [noteUrl("103")],
  );
  assert.match(h.log.info.join("\n"), /Ticket 101 already has a note/);
  assert.match(h.log.info.join("\n"), /Ticket 102 already has a note/);
});

test("a note for another pull request, or for another tag, does not count", async () => {
  const h = harness(
    standardRouter({
      comments: {
        "101": [
          {
            plain_body:
              "Fix merged in acme/api#1234 (https://github.com/acme/api/pull/1234). Let the customer know.",
          },
        ],
        "55": [
          {
            plain_body:
              "Fix released in v1.2.0-rc1 (https://github.com/acme/api/releases/tag/v1.2.0-rc1). Let the customer know.",
          },
        ],
      },
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent({ title: "Fix ZD-101" }), h.context);
  await run(defaultInputs, releaseEvent({ body: "Fixes ZD-55" }), h.context);
  assert.deepEqual(
    noteCalls(h.calls).map((call) => call.url),
    [noteUrl("101"), noteUrl("55")],
  );
});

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
  assert.ok(
    h.log.info.includes(
      "[dry run]   Internal note added to: 101, 102, 103",
    ),
  );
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

test("one failing ticket does not stop the others, the run then fails, and Slack hears which ticket was missed", async () => {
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
  assert.equal(
    slackText(h.calls),
    [
      "Fix shipped in acme/api",
      "Pull request <https://github.com/acme/api/pull/123|#123> merged.",
      "Internal note added to: <https://acme.zendesk.com/agent/tickets/101|101>",
      "Could not be updated: <https://acme.zendesk.com/agent/tickets/102|102>",
    ].join("\n"),
  );
});

test("a re-run tells Slack which tickets were noted now, which already had the note, and which failed", async () => {
  const h = harness(
    standardRouter({
      commits: ["ZD-101 and ZD-102 and ZD-103"],
      comments: { "101": [{ plain_body: NOTE }] },
      commentStatus: { "103": 404 },
    }),
  );
  await assert.rejects(
    run({ ...defaultInputs, slackWebhookUrl: WEBHOOK }, mergedPullRequestEvent(), h.context),
    (error: unknown) =>
      error instanceof ActionError &&
      error.message === "1 of 3 ticket(s) could not be updated: 103. See the errors above.",
  );
  assert.equal(
    slackText(h.calls),
    [
      "Fix shipped in acme/api",
      "Pull request <https://github.com/acme/api/pull/123|#123> merged.",
      "Internal note added to: <https://acme.zendesk.com/agent/tickets/102|102>",
      "Already had the note: <https://acme.zendesk.com/agent/tickets/101|101>",
      "Could not be updated: <https://acme.zendesk.com/agent/tickets/103|103>",
    ].join("\n"),
  );
});

test("a run in which every ticket already has its note succeeds, and does not say a note was added", async () => {
  const h = harness(
    standardRouter({ commits: ["ZD-101"], comments: { "101": [{ plain_body: NOTE }] } }),
  );
  await run({ ...defaultInputs, slackWebhookUrl: WEBHOOK }, mergedPullRequestEvent(), h.context);
  assert.equal(noteCalls(h.calls).length, 0);
  assert.ok(!h.log.info.some((line) => /internal note added/.test(line)));
  assert.equal(
    slackText(h.calls),
    [
      "Fix shipped in acme/api",
      "Pull request <https://github.com/acme/api/pull/123|#123> merged.",
      "Already had the note: <https://acme.zendesk.com/agent/tickets/101|101>",
    ].join("\n"),
  );
});

test("a tag that could not be added in one run is tried again in the next", async () => {
  const first = harness(standardRouter({ commits: ["ZD-101"], tagStatus: 503 }));
  await run(defaultInputs, mergedPullRequestEvent(), first.context);
  assert.equal(callsTo(first.calls, "/tags.json").length, 3);
  assert.match(first.log.warn.join("\n"), /The tag "fix-shipped" was not confirmed\./);

  // The second run finds the note from the first one, and still tries the tag.
  const second = harness(
    standardRouter({ commits: ["ZD-101"], comments: { "101": [{ plain_body: NOTE }] } }),
  );
  await run(defaultInputs, mergedPullRequestEvent(), second.context);
  assert.equal(noteCalls(second.calls).length, 0);
  assert.deepEqual(
    callsTo(second.calls, "/tags.json").map((call) => call.method),
    ["PUT"],
  );
  assert.deepEqual(second.log.warn, []);
  assert.ok(second.log.info.includes('Ticket 101: tag "fix-shipped" is on the ticket.'));
});

test("a failing tag is a warning, after the retries, and does not fail the run", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101"], tagStatus: 503 }));
  await run(defaultInputs, mergedPullRequestEvent(), h.context);
  assert.equal(callsTo(h.calls, "/tags.json").length, 3);
  assert.deepEqual(h.delays, [1000, 2000]);
  assert.deepEqual(h.log.warn, [
    'Ticket 101: Zendesk answered 503. The tag "fix-shipped" was not confirmed. Running the job again adds it if it is missing.',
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

test("a rate-limited note is sent again after the wait Zendesk asks for, without reading the ticket twice", async () => {
  let noteRequests = 0;
  const h = harness(
    standardRouter({
      commits: ["ZD-101"],
      extra: (call) => {
        if (call.url !== noteUrl("101") || call.method !== "PUT") return undefined;
        noteRequests += 1;
        return noteRequests === 1 ? { status: 429, headers: { "retry-after": "3" } } : { status: 200, body: {} };
      },
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent(), h.context);
  assert.equal(noteRequests, 2);
  assert.equal(callsTo(h.calls, "/tickets/101/comments.json").length, 1);
  assert.deepEqual(h.delays, [3000]);
  assert.ok(h.log.info.includes("Ticket 101: internal note added."));
  assert.deepEqual(h.log.warn, []);
});

test("a note whose answer was lost is not sent again until the ticket has been read", async () => {
  let noteRequests = 0;
  const h = harness(
    standardRouter({
      commits: ["ZD-101"],
      extra: (call) => {
        if (call.url !== noteUrl("101") || call.method !== "PUT") return undefined;
        noteRequests += 1;
        // Zendesk never saw the first try.
        return noteRequests === 1 ? { status: 504, body: {} } : { status: 200, body: {} };
      },
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent(), h.context);
  assert.deepEqual(
    h.calls.filter((call) => call.url.includes("/tickets/101")).map((call) => call.method),
    // Read, write, read again, write again, tag.
    ["GET", "PUT", "GET", "PUT", "PUT"],
  );
  assert.deepEqual(h.delays, [2000]);
  assert.ok(h.log.info.includes("Ticket 101: internal note added."));
  assert.deepEqual(h.log.error, []);
});

test("a note that Zendesk added before its answer was lost is not added twice", async () => {
  const kept: Record<string, unknown>[] = [];
  const h = harness(
    standardRouter({
      commits: ["ZD-101"],
      extra: (call) => {
        if (/\/tickets\/101\/comments\.json/.test(call.url)) return { body: { comments: [...kept] } };
        if (call.url === noteUrl("101") && call.method === "PUT") {
          // Zendesk adds the note, and then its answer is lost.
          kept.push({ plain_body: NOTE });
          return { status: 504, body: {} };
        }
        return undefined;
      },
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent(), h.context);
  assert.equal(callsTo(h.calls, noteUrl("101"), "PUT").length, 1);
  assert.equal(callsTo(h.calls, "/tickets/101/comments.json").length, 2);
  assert.match(h.log.info.join("\n"), /Ticket 101 already has a note for this pull request/);
  assert.deepEqual(h.log.error, []);
});

test("a connection that drops while a ticket is read is retried", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101"] }));
  const inner = h.context.fetchImpl;
  let dropped = false;
  h.context.fetchImpl = async (url, init) => {
    if (url === commentsUrl("101") && !dropped) {
      dropped = true;
      throw new Error("socket hang up");
    }
    return inner(url, init);
  };
  await run(defaultInputs, mergedPullRequestEvent(), h.context);
  assert.ok(h.log.info.includes("Ticket 101: internal note added."));
  assert.deepEqual(h.delays, [1000]);
  assert.deepEqual(h.log.error, []);
});

test("a ticket with more comments than the action reads is left alone and reported", async () => {
  const h = harness(
    standardRouter({
      commits: ["ZD-101"],
      extra: (call) => {
        const page = Number(/page=(\d+)/.exec(call.url)?.[1] ?? 1);
        return call.url.startsWith(commentsUrl("101"))
          ? { body: { comments: [], next_page: `${commentsUrl("101")}&page=${page + 1}` } }
          : undefined;
      },
    }),
  );
  await assert.rejects(
    run(defaultInputs, mergedPullRequestEvent(), h.context),
    (error: unknown) =>
      error instanceof ActionError && /1 of 1 ticket\(s\) could not be updated: 101/.test(error.message),
  );
  assert.equal(callsTo(h.calls, "/tickets/101/comments.json").length, 100);
  assert.equal(callsTo(h.calls, noteUrl("101"), "PUT").length, 0);
  assert.deepEqual(h.log.error, [
    "Ticket 101: It has more comments than the action reads (10000), so the action could not check for an existing note. The note was not added.",
  ]);
});

test("a sign-in Zendesk refuses stops the run at the first ticket", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101 and ZD-102"], apiStatus: 401 }));
  await assert.rejects(
    run(defaultInputs, mergedPullRequestEvent(), h.context),
    (error: unknown) =>
      error instanceof ActionError &&
      error.message === `${SIGN_IN_REFUSED_TOKEN} 2 of 2 ticket(s) were not updated: 101, 102.`,
  );
  assert.equal(callsTo(h.calls, "/api/v2/").length, 1);
  assert.deepEqual(h.log.error, [
    "Ticket 101: Zendesk answered 401 (Unauthorized). Zendesk did not accept the sign-in. Check zendesk_subdomain, zendesk_email and zendesk_api_token. It was not updated.",
    "Ticket 102: not tried, because the run stopped at an earlier ticket.",
  ]);
});

test("a sign-in that stops being accepted after the first ticket ends the run, and Slack still hears what was done", async () => {
  let refused = false;
  const h = harness(
    standardRouter({
      commits: ["ZD-101 and ZD-102 and ZD-103"],
      extra: (call) => {
        if (refused && call.url.startsWith(`${ZENDESK}/`)) return { status: 401, body: { error: "Unauthorized" } };
        if (call.url === tagUrl("101")) refused = true;
        return undefined;
      },
    }),
  );
  await assert.rejects(
    run({ ...defaultInputs, slackWebhookUrl: WEBHOOK }, mergedPullRequestEvent(), h.context),
    (error: unknown) =>
      error instanceof ActionError &&
      error.message === `${SIGN_IN_REFUSED_TOKEN} 2 of 3 ticket(s) were not updated: 102, 103.`,
  );
  assert.deepEqual(
    noteCalls(h.calls).map((call) => call.url),
    [noteUrl("101")],
  );
  assert.equal(
    slackText(h.calls),
    [
      "Fix shipped in acme/api",
      "Pull request <https://github.com/acme/api/pull/123|#123> merged.",
      "Internal note added to: <https://acme.zendesk.com/agent/tickets/101|101>",
      "Could not be updated: <https://acme.zendesk.com/agent/tickets/102|102>, <https://acme.zendesk.com/agent/tickets/103|103>",
    ].join("\n"),
  );
});

test("a rate limit that outlasts the waiting stops the run instead of costing that wait for every ticket", async () => {
  const slow = harness(
    standardRouter({
      commits: ["ZD-101 and ZD-102 and ZD-103"],
      extra: (call) =>
        call.url === commentsUrl("102") ? { status: 429, headers: { "retry-after": "1" } } : undefined,
    }),
  );
  await assert.rejects(
    run(defaultInputs, mergedPullRequestEvent(), slow.context),
    (error: unknown) =>
      error instanceof ActionError &&
      error.message ===
        "Zendesk answered 429 again after the action waited as it was asked. No further ticket was tried. Run the job again later. 2 of 3 ticket(s) were not updated: 102, 103.",
  );
  // The waits before giving up on the second ticket, each as long as Zendesk asked, and none for the third.
  assert.deepEqual(slow.delays, [1000, 1000]);
  assert.equal(callsTo(slow.calls, "/tickets/102/comments.json").length, 3);
  assert.equal(callsTo(slow.calls, "/tickets/103").length, 0);
  assert.deepEqual(
    noteCalls(slow.calls).map((call) => call.url),
    [noteUrl("101")],
  );
  assert.ok(slow.log.error.includes("Ticket 102: Zendesk answered 429. It was not updated."));
  assert.ok(slow.log.error.includes("Ticket 103: not tried, because the run stopped at an earlier ticket."));
});

test("a note whose answer was lost three times is reported as uncertain, not as missing", async () => {
  const h = harness(
    standardRouter({
      commits: ["ZD-101 and ZD-102"],
      extra: (call) => (call.url === noteUrl("101") && call.method === "PUT" ? { status: 504, body: {} } : undefined),
    }),
  );
  await assert.rejects(
    run({ ...defaultInputs, slackWebhookUrl: WEBHOOK }, mergedPullRequestEvent(), h.context),
    (error: unknown) =>
      error instanceof ActionError &&
      error.message === "1 of 2 ticket(s) could not be updated: 101. See the errors above.",
  );
  // Three tries for the note, each after its own read of the ticket.
  assert.equal(callsTo(h.calls, noteUrl("101"), "PUT").length, 3);
  assert.equal(callsTo(h.calls, "/tickets/101/comments.json").length, 3);
  assert.deepEqual(h.delays, [2000, 4000]);
  assert.deepEqual(h.log.error, [
    "Ticket 101: Zendesk answered 504. The answer was lost, so the note may or may not be on the ticket. Run the job again to check; it adds nothing twice.",
  ]);
  assert.equal(
    slackText(h.calls),
    [
      "Fix shipped in acme/api",
      "Pull request <https://github.com/acme/api/pull/123|#123> merged.",
      "Internal note added to: <https://acme.zendesk.com/agent/tickets/102|102>",
      "May have the note, check: <https://acme.zendesk.com/agent/tickets/101|101>",
    ].join("\n"),
  );
});

test("a reply that only quotes the wording is not taken for the note", async () => {
  const h = harness(
    standardRouter({
      comments: {
        "101": [{ plain_body: "Closing for now. Fix merged in acme/api#123 was merged this morning." }],
        "102": [{ plain_body: "Closing for now. Fix released in v1.2.0 (canary only). Full release next week." }],
      },
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent({ title: "Fix ZD-101" }), h.context);
  await run(defaultInputs, releaseEvent({ body: "Fixes ZD-102" }), h.context);
  // Both tickets get the note: neither comment is one of this action's notes.
  assert.deepEqual(
    noteCalls(h.calls).map((call) => call.url),
    [noteUrl("101"), noteUrl("102")],
  );
});

test("a note with something in front of its text is still recognised", async () => {
  const h = harness(
    standardRouter({
      comments: { "101": [{ plain_body: `[internal] ${NOTE}` }] },
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent({ title: "Fix ZD-101" }), h.context);
  assert.equal(noteCalls(h.calls).length, 0);
  assert.deepEqual(
    callsTo(h.calls, "/tickets/101").map((call) => call.method),
    ["GET", "PUT"],
  );
  assert.match(h.log.info.join("\n"), /Ticket 101 already has a note for this pull request/);
});

test("a next comments page on an address the action does not know stops the ticket, instead of risking a second note", async () => {
  const elsewhere = "https://acme.zendesk.com.example.org/api/v2/tickets/101/comments.json?page=2";
  const h = harness(
    standardRouter({
      commits: ["ZD-101 and ZD-102"],
      extra: (call) =>
        call.url === commentsUrl("101") ? { body: { comments: [{ body: "An older reply" }], next_page: elsewhere } } : undefined,
    }),
  );
  await assert.rejects(
    run(defaultInputs, mergedPullRequestEvent(), h.context),
    (error: unknown) => error instanceof ActionError && /1 of 2 ticket\(s\) could not be updated: 101/.test(error.message),
  );
  assert.equal(callsTo(h.calls, "/tickets/101", "PUT").length, 0);
  assert.equal(callsTo(h.calls, "example.org").length, 0);
  // The other ticket is not held up by it.
  assert.equal(callsTo(h.calls, noteUrl("102"), "PUT").length, 1);
  assert.deepEqual(h.log.error, [
    "Ticket 101: Zendesk named the next comments page on an address this action does not know, so it could not check for an existing note. The note was not added.",
  ]);
});

test("a next comments page whose address is spelled in upper case is still followed", async () => {
  const nextPage = "https://ACME.zendesk.com/api/v2/tickets/101/comments.json?per_page=100&page=2";
  const h = harness(
    standardRouter({
      extra: (call) => {
        if (call.url === commentsUrl("101")) return { body: { comments: [], next_page: nextPage } };
        if (call.url === `${commentsUrl("101")}&page=2`) return { body: { comments: [{ plain_body: NOTE }] } };
        return undefined;
      },
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent({ title: "Fix ZD-101" }), h.context);
  assert.equal(noteCalls(h.calls).length, 0);
  assert.match(h.log.info.join("\n"), /Ticket 101 already has a note for this pull request/);
});

test("a connection that stays down while a ticket is read means the note was not added, not that it may have been", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101"] }));
  const inner = h.context.fetchImpl;
  h.context.fetchImpl = async (url, init) => {
    if (url === commentsUrl("101")) throw new Error("socket hang up");
    return inner(url, init);
  };
  await assert.rejects(
    run({ ...defaultInputs, slackWebhookUrl: WEBHOOK }, mergedPullRequestEvent(), h.context),
    (error: unknown) => error instanceof ActionError && /1 of 1 ticket\(s\) could not be updated: 101/.test(error.message),
  );
  assert.equal(callsTo(h.calls, noteUrl("101"), "PUT").length, 0);
  assert.deepEqual(h.log.error, [
    "Ticket 101: The request to acme.zendesk.com did not complete (Error). The note was not added.",
  ]);
  assert.match(slackText(h.calls), /Could not be updated: <https:\/\/acme\.zendesk\.com\/agent\/tickets\/101\|101>/);
  assert.ok(!h.log.error.some((line) => /may or may not/.test(line)));
});

test("a ticket that cannot be read after its note's answer was lost is reported as uncertain", async () => {
  let reads = 0;
  const h = harness(
    standardRouter({
      commits: ["ZD-101"],
      extra: (call) => {
        if (call.url === commentsUrl("101")) {
          reads += 1;
          return reads === 1 ? { body: { comments: [] } } : { status: 404, body: { error: "RecordNotFound" } };
        }
        if (call.url === noteUrl("101") && call.method === "PUT") return { status: 504, body: {} };
        return undefined;
      },
    }),
  );
  await assert.rejects(
    run({ ...defaultInputs, slackWebhookUrl: WEBHOOK }, mergedPullRequestEvent(), h.context),
    (error: unknown) => error instanceof ActionError && /1 of 1 ticket\(s\) could not be updated: 101/.test(error.message),
  );
  assert.equal(callsTo(h.calls, noteUrl("101"), "PUT").length, 1);
  assert.deepEqual(h.log.error, [
    "Ticket 101: Zendesk answered 404 (RecordNotFound). The answer to the note was lost, and the ticket could not be read afterwards, so the note may or may not be on the ticket. Run the job again to check; it adds nothing twice.",
  ]);
  assert.match(slackText(h.calls), /May have the note, check: <https:\/\/acme\.zendesk\.com\/agent\/tickets\/101\|101>/);
});

test("a rate limit or a server error at the access-token request says to run again, not to check the settings", async () => {
  const cases: [number, string][] = [
    [429, "Zendesk answered 429 when asked for an access token. Run the job again later. No ticket was changed."],
    [500, "Zendesk answered 500 when asked for an access token. Run the job again later. No ticket was changed."],
  ];
  for (const [status, expected] of cases) {
    const h = harness(
      standardRouter({
        extra: (call) =>
          call.url === "https://acme.zendesk.com/oauth/tokens" ? { status, body: {} } : undefined,
      }),
    );
    await assert.rejects(
      run({ ...oauthInputs, zendeskSubdomain: "acme" }, mergedPullRequestEvent({ title: "Fix ZD-101" }), h.context),
      (error: unknown) => error instanceof ActionError && error.message === expected,
    );
    assert.equal(callsTo(h.calls, "/api/v2/").length, 0);
  }
});

test("a pull request Dependabot opened gets no secrets either, and ends the same way as one from a fork", async () => {
  const noSignIn = {
    ...defaultInputs,
    zendeskEmail: "",
    zendeskApiToken: "",
    zendeskClientId: "",
    zendeskClientSecret: "",
  };
  const h = harness(standardRouter({ commits: ["ZD-101"] }));
  await run(noSignIn, mergedPullRequestEvent({ title: "Fix ZD-101" }, { author: "dependabot[bot]" }), h.context);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.log.warn, [
    "This pull request comes from Dependabot, so GitHub passed no secrets to this run. There is no way to sign in to Zendesk. Nothing was added.",
  ]);
});

test("a head that names no repository counts as a fork; no head at all does not", async () => {
  const noSignIn = {
    ...defaultInputs,
    zendeskEmail: "",
    zendeskApiToken: "",
    zendeskClientId: "",
    zendeskClientSecret: "",
  };
  const deletedFork = harness(standardRouter({ commits: ["ZD-101"] }));
  await run(noSignIn, mergedPullRequestEvent({ title: "Fix ZD-101", headRepositoryMissing: true }), deletedFork.context);
  assert.equal(deletedFork.calls.length, 0);
  assert.match(deletedFork.log.warn.join("\n"), /comes from a fork/);

  const notGithubsEvent = harness(standardRouter({ commits: ["ZD-101"] }));
  await assert.rejects(
    run(noSignIn, mergedPullRequestEvent({ title: "Fix ZD-101", withoutHead: true }), notGithubsEvent.context),
    (error: unknown) => error instanceof ActionError && /^Sign in to Zendesk with/.test(error.message),
  );
});

test("a very long comment costs little time", async () => {
  const h = harness(
    standardRouter({
      commits: ["ZD-101"],
      comments: {
        "101": [
          { body: "<".repeat(200000) },
          { body: `>><<${"<".repeat(200000)}>>` },
          { body: `>>${"a".repeat(300000)}<` },
          { plain_body: "An earlier reply" },
        ],
      },
    }),
  );
  const started = Date.now();
  await run(defaultInputs, mergedPullRequestEvent(), h.context);
  assert.ok(Date.now() - started < 5000, "reading the comments takes seconds, not minutes");
  assert.ok(h.log.info.includes("Ticket 101: internal note added."));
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

test("a pull request from a fork, in a run GitHub gave no secrets, ends with a warning and touches nothing", async () => {
  const noSignIn = {
    ...defaultInputs,
    zendeskEmail: "",
    zendeskApiToken: "",
    zendeskClientId: "",
    zendeskClientSecret: "",
  };
  const h = harness(standardRouter({ commits: ["ZD-101"] }));
  await run(noSignIn, mergedPullRequestEvent({ title: "Fix ZD-101", fromFork: true }), h.context);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.outputs, { tickets: "" });
  assert.deepEqual(h.log.warn, [
    "This pull request comes from a fork, so GitHub passed no secrets to this run. There is no way to sign in to Zendesk. Nothing was added.",
  ]);
});

test("a pull request from a fork is handled like any other when a way to sign in is given, also in a dry run", async () => {
  const real = harness(standardRouter({ commits: ["ZD-101"] }));
  await run(defaultInputs, mergedPullRequestEvent({ title: "Fix ZD-101", fromFork: true }), real.context);
  assert.deepEqual(
    noteCalls(real.calls).map((call) => call.url),
    [noteUrl("101")],
  );

  const dry = harness(standardRouter({ commits: ["ZD-101"] }));
  await run(
    {
      ...defaultInputs,
      zendeskSubdomain: "",
      zendeskEmail: "",
      zendeskApiToken: "",
      zendeskClientId: "",
      zendeskClientSecret: "",
      dryRun: true,
    },
    mergedPullRequestEvent({ title: "Fix ZD-101", fromFork: true }),
    dry.context,
  );
  // A dry run still reads the commit messages, which changes nothing.
  assert.equal(callsTo(dry.calls, "zendesk.com").length, 0);
  assert.equal(callsTo(dry.calls, "hooks.slack.com").length, 0);
  assert.match(dry.log.info.join("\n"), /\[dry run\] Ticket 101 would get the internal note/);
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

test("a refused access token stops the run before any ticket is read", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101 and ZD-102"], tokenStatus: 401 }));
  await assert.rejects(
    run(oauthInputs, mergedPullRequestEvent(), h.context),
    (error: unknown) =>
      error instanceof ActionError &&
      error.message ===
        "Zendesk answered 401 (invalid_client) when asked for an access token. Check zendesk_subdomain, zendesk_client_id and zendesk_client_secret, and that the OAuth client allows the scopes \"tickets:read\" and \"tickets:write\". No ticket was changed.",
  );
  assert.equal(callsTo(h.calls, "/api/v2/").length, 0);
  assert.equal(callsTo(h.calls, "/oauth/tokens").length, 1);
  assert.deepEqual(h.log.error, []);
});

test("an access token that runs out during a run is replaced once", async () => {
  let tokens = 0;
  const h = harness(
    standardRouter({
      commits: ["ZD-101 and ZD-102"],
      extra: (call) => {
        if (call.url === "https://acme.zendesk.com/oauth/tokens") {
          tokens += 1;
          return { status: 201, body: { access_token: `${ACCESS_TOKEN}-${tokens}` } };
        }
        // The first token is refused from the second ticket on.
        if (call.url.includes("/tickets/102/") && call.headers.authorization === `Bearer ${ACCESS_TOKEN}-1`) {
          return { status: 401, body: { error: "Unauthorized" } };
        }
        return undefined;
      },
    }),
  );
  await run(oauthInputs, mergedPullRequestEvent(), h.context);
  assert.equal(tokens, 2);
  assert.deepEqual(h.masked, [`${ACCESS_TOKEN}-1`, `${ACCESS_TOKEN}-2`]);
  assert.deepEqual(
    noteCalls(h.calls).map((call) => call.url),
    [noteUrl("101"), noteUrl("102")],
  );
  // The refused request is the only one to carry the first token.
  const for102 = callsTo(h.calls, "/tickets/102");
  assert.equal(for102.length, 4);
  assert.equal(for102[0]?.headers.authorization, `Bearer ${ACCESS_TOKEN}-1`);
  for (const call of for102.slice(1)) {
    assert.equal(call.headers.authorization, `Bearer ${ACCESS_TOKEN}-2`);
  }
  assert.deepEqual(h.log.error, []);
});

test("a sign-in that stays refused after a new access token stops the run", async () => {
  const h = harness(standardRouter({ commits: ["ZD-101 and ZD-102"], apiStatus: 401 }));
  await assert.rejects(
    run(oauthInputs, mergedPullRequestEvent(), h.context),
    (error: unknown) =>
      error instanceof ActionError &&
      error.message ===
        "Zendesk answered 401 (Unauthorized). Zendesk did not accept the sign-in. Check zendesk_subdomain, zendesk_client_id and zendesk_client_secret. No further ticket was tried. 2 of 2 ticket(s) were not updated: 101, 102.",
  );
  assert.equal(callsTo(h.calls, "/oauth/tokens").length, 2);
  // The same first request, twice.
  assert.deepEqual(
    callsTo(h.calls, "/api/v2/").map((call) => call.url),
    [commentsUrl("101"), commentsUrl("101")],
  );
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
  const h = harness(standardRouter({ commits: ["ZD-101"], commentStatus: { "101": 404 } }));
  await assert.rejects(
    run(defaultInputs, mergedPullRequestEvent(), h.context),
    (error: unknown) => error instanceof ActionError && /1 of 1 ticket\(s\) could not be updated: 101/.test(error.message),
  );
  assert.deepEqual(h.log.error, ["Ticket 101: Zendesk answered 404 (RecordNotFound). The note was not added."]);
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

test("a next page of commits on another server is not followed", async () => {
  const elsewhere = "https://other.example/repos/acme/api/pulls/123/commits?page=2";
  const h = harness(
    standardRouter({
      extra: (call) =>
        call.url.startsWith(COMMITS_URL)
          ? { ...commitsReply(["ZD-101"]), headers: { link: `<${elsewhere}>; rel="next"` } }
          : undefined,
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent(), h.context);
  assert.equal(callsTo(h.calls, "other.example").length, 0);
  assert.deepEqual(h.outputs, { tickets: "101" });
  assert.deepEqual(h.log.warn, [
    "GitHub named a next page on another server. The commits read so far are used. Reading the title and the body only.",
  ]);
});

test("a pull request with more commits than the action reads says so", async () => {
  const h = harness(
    standardRouter({
      extra: (call) => {
        if (!call.url.startsWith(COMMITS_URL)) return undefined;
        const page = Number(/page=(\d+)/.exec(call.url)?.[1] ?? 1);
        const next = `${COMMITS_URL}&page=${page + 1}`;
        return { ...commitsReply(["ZD-101"]), headers: { link: `<${next}>; rel="next"` } };
      },
    }),
  );
  await run(defaultInputs, mergedPullRequestEvent(), h.context);
  assert.equal(callsTo(h.calls, "api.github.com").length, 10);
  assert.deepEqual(h.log.warn, [
    "The pull request has more commits than the action reads (1000). The commits beyond them are not searched. Reading the title and the body only.",
  ]);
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
  const note = noteCalls(h.calls)[0];
  assert.deepEqual(note?.body, { ticket: { comment: { body: RELEASE_NOTE, public: false } } });
});

test("a Slack reply that is not a success is retried and then reported", async () => {
  const replies: Reply[] = [{ status: 502 }, { status: 200, body: "ok" }];
  const h = harness((call) => (call.url === WEBHOOK ? replies.shift() : standardRouter({ commits: ["ZD-101"] })(call)));
  await run({ ...defaultInputs, slackWebhookUrl: WEBHOOK }, mergedPullRequestEvent(), h.context);
  assert.equal(callsTo(h.calls, "hooks.slack.com").length, 2);
  assert.deepEqual(h.delays, [1000]);
  assert.ok(h.log.info.includes("Slack message sent."));
});
