import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSlackMessage, validateSlackWebhook } from "../slack";

const pullRequest = {
  kind: "pull_request" as const,
  repository: "acme/api",
  number: 123,
  link: "https://github.com/acme/api/pull/123",
};
const subdomain = "acme";

test("each group of tickets gets one heading, and only when it has tickets", () => {
  const message = buildSlackMessage({
    change: pullRequest,
    repository: "acme/api",
    added: ["102"],
    alreadyNoted: ["101"],
    failed: ["103"],
    uncertain: ["104"],
    subdomain,
  });
  assert.equal(
    message,
    [
      "Fix shipped in acme/api",
      "Pull request <https://github.com/acme/api/pull/123|#123> merged.",
      "Internal note added to: <https://acme.zendesk.com/agent/tickets/102|102>",
      "Already had the note: <https://acme.zendesk.com/agent/tickets/101|101>",
      "Could not be updated: <https://acme.zendesk.com/agent/tickets/103|103>",
      "May have the note, check: <https://acme.zendesk.com/agent/tickets/104|104>",
    ].join("\n"),
  );
  assert.equal(
    buildSlackMessage({ change: pullRequest, repository: "acme/api", added: ["101"], subdomain }),
    [
      "Fix shipped in acme/api",
      "Pull request <https://github.com/acme/api/pull/123|#123> merged.",
      "Internal note added to: <https://acme.zendesk.com/agent/tickets/101|101>",
    ].join("\n"),
  );
});

test("without a subdomain the tickets are listed as plain numbers", () => {
  assert.equal(
    buildSlackMessage({ change: pullRequest, repository: "acme/api", added: ["7", "08"], subdomain: "" }),
    [
      "Fix shipped in acme/api",
      "Pull request <https://github.com/acme/api/pull/123|#123> merged.",
      "Internal note added to: 7, #08",
    ].join("\n"),
  );
});

test("a tag name with the characters that end a link is shown as text, not as a broken link", () => {
  const link = "https://github.com/acme/api/releases/tag/v1%7C2";
  for (const tag of ["v1|2", "v1<x", "v1>x"]) {
    const message = buildSlackMessage({ change: { kind: "release", tag, link }, repository: "acme/api", added: ["1"], subdomain });
    const second = message.split("\n")[1];
    assert.ok(!/[<>]\S*[<>]/.test(second ?? ""), `${tag}: no link markup around the tag`);
    assert.ok(second?.startsWith("Release ") && second.endsWith(" published."), `${tag}: the line still reads well`);
  }
  assert.equal(
    buildSlackMessage({
      change: { kind: "release", tag: "v1|2", link },
      repository: "acme/api",
      added: ["1"],
      subdomain,
    }).split("\n")[1],
    "Release v1|2 published.",
  );
  assert.equal(
    buildSlackMessage({
      change: { kind: "release", tag: "v1<x", link },
      repository: "acme/api",
      added: ["1"],
      subdomain,
    }).split("\n")[1],
    "Release v1&lt;x published.",
  );
});

test("an ordinary tag and pull request stay links", () => {
  const message = buildSlackMessage({
    change: { kind: "release", tag: "v1.2.0", link: "https://github.com/acme/api/releases/tag/v1.2.0" },
    repository: "acme/api",
    added: ["1"],
    subdomain,
  });
  assert.equal(
    message.split("\n")[1],
    "Release <https://github.com/acme/api/releases/tag/v1.2.0|v1.2.0> published.",
  );
});

test("the webhook address has to be an https one on hooks.slack.com", () => {
  assert.equal(validateSlackWebhook("https://hooks.slack.com/services/T000/B000/EXAMPLE"), "https://hooks.slack.com/services/T000/B000/EXAMPLE");
  for (const bad of ["http://hooks.slack.com/services/T000/B000/EXAMPLE", "https://hooks.slack.com.evil.example/x", "https://example.com/webhook", "not an address"]) {
    assert.throws(() => validateSlackWebhook(bad));
  }
});
