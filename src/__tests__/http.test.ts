import assert from "node:assert/strict";
import { test } from "node:test";
import { FetchLike, TransportError, sendJson } from "../http";
import { recordingSleep } from "./helpers";

// The path and the query hold things that must not reach the log.
const ADDRESS = "https://acme.zendesk.com/api/v2/tickets/101/comments.json?token=hush";
const HOST = "acme.zendesk.com";

type Reply = { status?: number; body?: string; headers?: Record<string, string> };

/** A fetch that answers with the given replies in turn, and repeats the last one. */
function fetchSequence(replies: Reply[]) {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    const reply = replies[Math.min(calls, replies.length - 1)] ?? {};
    calls += 1;
    return new Response(reply.body ?? "", { status: reply.status ?? 200, headers: reply.headers });
  };
  return { fetchImpl, count: () => calls };
}

/** A fetch that cannot connect. Its error message holds the full address. */
function failingFetch() {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    throw new TypeError(`fetch failed for ${ADDRESS}`);
  };
  return { fetchImpl, count: () => calls };
}

const noWait = async (): Promise<void> => {};
const ok: Reply = { status: 200, body: "{}" };

test("a connection that fails is retried, and is then reported by host and reason only", async () => {
  const fetch = failingFetch();
  const { sleep, delays } = recordingSleep();
  await assert.rejects(
    sendJson(ADDRESS, { method: "GET" }, { fetchImpl: fetch.fetchImpl, sleep }),
    (error: unknown) =>
      error instanceof TransportError && error.message === `The request to ${HOST} did not complete (TypeError).`,
  );
  assert.equal(fetch.count(), 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test("an error whose name is not a plain word is reported as Error", async () => {
  const fetchImpl: FetchLike = async () => {
    throw Object.assign(new Error(ADDRESS), { name: "<not a word>" });
  };
  await assert.rejects(
    sendJson(ADDRESS, { method: "GET" }, { fetchImpl, sleep: noWait, attempts: 1 }),
    (error: unknown) =>
      error instanceof TransportError && error.message === `The request to ${HOST} did not complete (Error).`,
  );
});

test("a request that must not be repeated when its answer is lost is sent once", async () => {
  const fetch = failingFetch();
  const { sleep, delays } = recordingSleep();
  await assert.rejects(
    sendJson(ADDRESS, { method: "PUT" }, { fetchImpl: fetch.fetchImpl, sleep, retryTransportErrors: false }),
    TransportError,
  );
  assert.equal(fetch.count(), 1);
  assert.deepEqual(delays, []);
});

test("a body that cannot be read is reported the same way, without what the read threw", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    return {
      status: 200,
      headers: new Headers(),
      text: async () => {
        throw new Error(`stream broken for ${ADDRESS}`);
      },
    } as unknown as Response;
  };
  await assert.rejects(
    sendJson(ADDRESS, { method: "GET" }, { fetchImpl, sleep: noWait, attempts: 1 }),
    (error: unknown) =>
      error instanceof TransportError && error.message === `The request to ${HOST} did not complete (Error).`,
  );
  assert.equal(calls, 1);
});

test("Retry-After decides the wait, up to two minutes", async () => {
  const cases: { reply: Record<string, string>; maximum?: number; expected: number }[] = [
    { reply: { "retry-after": "90" }, expected: 90000 },
    { reply: { "retry-after": "600" }, expected: 120000 },
    { reply: { "retry-after": "90" }, maximum: 5000, expected: 5000 },
    { reply: {}, expected: 1000 },
  ];
  for (const { reply, maximum, expected } of cases) {
    const fetch = fetchSequence([{ status: 429, headers: reply }, ok]);
    const { sleep, delays } = recordingSleep();
    const result = await sendJson(
      ADDRESS,
      { method: "GET" },
      { fetchImpl: fetch.fetchImpl, sleep, maxRetryDelayMs: maximum },
    );
    assert.equal(result.status, 200);
    assert.equal(fetch.count(), 2);
    assert.deepEqual(delays, [expected]);
  }
});

test("a server error is retried, unless the caller says the request may have been applied", async () => {
  const retried = fetchSequence([{ status: 503 }, ok]);
  const result = await sendJson(ADDRESS, { method: "GET" }, { fetchImpl: retried.fetchImpl, sleep: noWait });
  assert.equal(result.status, 200);
  assert.equal(retried.count(), 2);

  for (const status of [500, 502, 503, 504]) {
    const once = fetchSequence([{ status }, ok]);
    const single = await sendJson(
      ADDRESS,
      { method: "PUT" },
      { fetchImpl: once.fetchImpl, sleep: noWait, retryServerErrors: false },
    );
    assert.equal(single.status, status);
    assert.equal(once.count(), 1, `status ${status} is not retried`);
  }
});

test("a rate limit is retried even for a request that is otherwise sent once", async () => {
  const fetch = fetchSequence([{ status: 429, headers: { "retry-after": "1" } }, ok]);
  const { sleep, delays } = recordingSleep();
  const result = await sendJson(
    ADDRESS,
    { method: "PUT" },
    { fetchImpl: fetch.fetchImpl, sleep, retryTransportErrors: false, retryServerErrors: false },
  );
  assert.equal(result.status, 200);
  assert.equal(fetch.count(), 2);
  assert.deepEqual(delays, [1000]);
});

test("every other error status is returned at once", async () => {
  for (const status of [400, 401, 403, 404, 422]) {
    const fetch = fetchSequence([{ status, body: '{"error":"Unauthorized"}' }]);
    const result = await sendJson(ADDRESS, { method: "PUT" }, { fetchImpl: fetch.fetchImpl, sleep: noWait });
    assert.equal(result.status, status);
    assert.equal(fetch.count(), 1, `status ${status} is not retried`);
    assert.deepEqual(result.body, { error: "Unauthorized" });
  }
});

test("a body that is not JSON comes back as text, and an empty one as null", async () => {
  const text = fetchSequence([{ status: 200, body: "<html>Maintenance</html>" }]);
  const page = await sendJson(ADDRESS, { method: "GET" }, { fetchImpl: text.fetchImpl, sleep: noWait });
  assert.equal(page.status, 200);
  assert.equal(page.body, "<html>Maintenance</html>");

  const empty = fetchSequence([{ status: 201 }]);
  const created = await sendJson(ADDRESS, { method: "POST" }, { fetchImpl: empty.fetchImpl, sleep: noWait });
  assert.equal(created.status, 201);
  assert.equal(created.body, null);
});
