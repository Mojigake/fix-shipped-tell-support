import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

// The entry point, run the way a runner runs it: as a process, with the inputs
// and the event in the environment. lib/__tests__ → lib.
const entry = resolve(__dirname, "..", "index.js");

const CLIENT_SECRET = "zd-oauth-client-secret";
const TOKEN = "zd-secret-token";
const WEBHOOK = "https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXXXXXXXXXX";
const NOTE =
  "Fix merged in acme/api#123 (https://github.com/acme/api/pull/123). Let the customer know.";

/** Stands in for the GitHub API. It answers the commit listing with nothing, and remembers what it was asked. */
const asked: { url: string; authorization: string | undefined }[] = [];
const server = createServer((request, response) => {
  asked.push({ url: request.url ?? "", authorization: request.headers.authorization });
  response.writeHead(200, { "content-type": "application/json" });
  response.end("[]");
});
const apiOrigin = new Promise<string>((done) => {
  server.listen(0, "127.0.0.1", () => {
    done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  });
});
after(() => new Promise<void>((done) => server.close(() => done())));

// One folder for the event files; it is removed when the tests are over.
const events = mkdtempSync(join(tmpdir(), "fix-shipped-"));
after(() => {
  rmSync(events, { recursive: true, force: true });
  return new Promise<void>((done) => server.close(() => done()));
});

/** A "pull request closed" event. The head is in the repository itself, or in a fork. */
function writeEvent(headRepository: string): string {
  const event = {
    action: "closed",
    pull_request: {
      number: 123,
      title: "Fix the login loop ZD-101",
      body: "",
      merged: true,
      html_url: "https://github.com/acme/api/pull/123",
      head: { repo: { full_name: headRepository, fork: headRepository !== "acme/api" } },
    },
    repository: { full_name: "acme/api" },
  };
  const file = join(events, `event-${++written}.json`);
  writeFileSync(file, JSON.stringify(event));
  return file;
}
let written = 0;

async function runAction(env: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  const child = spawn(process.execPath, [entry], { env: { PATH: process.env.PATH, ...env } });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    out += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    err += chunk;
  });
  const [code] = await once(child, "exit");
  return { code: code ?? 1, out, err };
}

/** What the run prints, without the lines that register a secret for masking. They carry the secret by design. */
function shown(out: string): string {
  return out
    .split("\n")
    .filter((line) => !line.startsWith("::add-mask::"))
    .join("\n");
}

test("a dry run, run the way a runner runs it: prints its notes, masks the secrets and sets the output", async () => {
  const result = await runAction({
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: writeEvent("acme/api"),
    GITHUB_REPOSITORY: "acme/api",
    GITHUB_API_URL: await apiOrigin,
    INPUT_GITHUB_TOKEN: "github-secret-token",
    // A runner fills these in from the defaults in action.yml.
    INPUT_TAG: "fix-shipped",
    INPUT_DRY_RUN: "true",
    INPUT_ZENDESK_SUBDOMAIN: "acme",
    INPUT_ZENDESK_CLIENT_ID: "zd-oauth-client-id",
    INPUT_ZENDESK_CLIENT_SECRET: CLIENT_SECRET,
    INPUT_SLACK_WEBHOOK_URL: WEBHOOK,
  });
  assert.equal(result.code, 0, result.out + result.err);
  assert.ok(
    result.out.includes(
      `[dry run] Ticket 101 would get the internal note "${NOTE}" and the tag "fix-shipped".`,
    ),
  );
  assert.ok(result.out.includes("::set-output name=tickets::101"));
  for (const secret of [CLIENT_SECRET, WEBHOOK]) {
    assert.ok(result.out.includes(`::add-mask::${secret}`), "the secret is registered for masking");
    assert.ok(!shown(result.out).includes(secret), "the secret is not printed");
  }
  assert.ok(!shown(result.out).includes("zd-oauth-client-id"));
  // The commit listing was asked for from the given API address, with the workflow's token.
  assert.equal(asked.length, 1);
  assert.match(asked[0]?.url ?? "", /^\/repos\/acme\/api\/pulls\/123\/commits\?per_page=100$/);
  assert.equal(asked[0]?.authorization, "Bearer github-secret-token");
});

test("with an API token, the token and the coded sign-in header are masked, and the email is not printed", async () => {
  const email = "agent@example.com";
  const coded = Buffer.from(`${email}/token:${TOKEN}`).toString("base64");
  const result = await runAction({
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: writeEvent("acme/api"),
    GITHUB_REPOSITORY: "acme/api",
    GITHUB_API_URL: await apiOrigin,
    INPUT_TAG: "fix-shipped",
    INPUT_DRY_RUN: "true",
    INPUT_ZENDESK_SUBDOMAIN: "acme",
    INPUT_ZENDESK_EMAIL: email,
    INPUT_ZENDESK_API_TOKEN: TOKEN,
  });
  assert.equal(result.code, 0, result.out + result.err);
  for (const secret of [TOKEN, coded]) {
    assert.ok(result.out.includes(`::add-mask::${secret}`));
    assert.ok(!shown(result.out).includes(secret));
  }
  assert.ok(!shown(result.out).includes(email));
});

test("a real run without Zendesk settings fails with the reason", async () => {
  const result = await runAction({
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: writeEvent("acme/api"),
    GITHUB_REPOSITORY: "acme/api",
    GITHUB_API_URL: await apiOrigin,
    INPUT_TAG: "fix-shipped",
    INPUT_DRY_RUN: "false",
  });
  assert.equal(result.code, 1);
  assert.ok(result.out.includes("::error::zendesk_subdomain is required unless dry_run is true."));
});

test("a real run of the repository's own pull request, without a way to sign in, fails with the reason", async () => {
  const result = await runAction({
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: writeEvent("acme/api"),
    GITHUB_REPOSITORY: "acme/api",
    GITHUB_API_URL: await apiOrigin,
    INPUT_TAG: "fix-shipped",
    INPUT_DRY_RUN: "false",
    INPUT_ZENDESK_SUBDOMAIN: "acme",
  });
  assert.equal(result.code, 1);
  assert.ok(
    result.out.includes(
      "::error::Sign in to Zendesk with zendesk_client_id and zendesk_client_secret, or with zendesk_email and zendesk_api_token, unless dry_run is true.",
    ),
  );
});

test("a merged pull request from a fork, in a run GitHub gave no secrets, ends well and says why", async () => {
  const askedBefore = asked.length;
  const result = await runAction({
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: writeEvent("someone/api"),
    GITHUB_REPOSITORY: "acme/api",
    GITHUB_API_URL: await apiOrigin,
    INPUT_TAG: "fix-shipped",
    INPUT_DRY_RUN: "false",
    INPUT_ZENDESK_SUBDOMAIN: "acme",
  });
  assert.equal(result.code, 0, result.out + result.err);
  assert.ok(result.out.includes("::warning::This pull request comes from a fork,"));
  assert.ok(result.out.includes("::set-output name=tickets::"));
  // It stops before asking GitHub for anything.
  assert.equal(asked.length, askedBefore);
});

test("a dry_run that is neither true nor false fails before anything else", async () => {
  const result = await runAction({
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: writeEvent("acme/api"),
    GITHUB_REPOSITORY: "acme/api",
    GITHUB_API_URL: await apiOrigin,
    INPUT_TAG: "fix-shipped",
    INPUT_DRY_RUN: "yes",
  });
  assert.equal(result.code, 1);
  assert.ok(result.out.includes('::error::dry_run must be "true" or "false".'));
});
