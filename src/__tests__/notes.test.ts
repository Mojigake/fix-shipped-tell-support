import assert from "node:assert/strict";
import { test } from "node:test";
import { describeChange, noteKey, noteText } from "../notes";

test("the merged note names the repository, the pull request and its link", () => {
  const change = {
    kind: "pull_request" as const,
    repository: "acme/api",
    number: 123,
    link: "https://github.com/acme/api/pull/123",
  };
  assert.equal(
    noteText(change),
    "Fix merged in acme/api#123 (https://github.com/acme/api/pull/123). Let the customer know.",
  );
  assert.equal(noteKey(change), "Fix merged in acme/api#123 (https://github.com/acme/api/pull/123)");
  assert.equal(describeChange(change), "pull request #123 merged");
});

test("the released note names the tag and the release link", () => {
  const change = { kind: "release" as const, tag: "v1.2.0", link: "https://github.com/acme/api/releases/tag/v1.2.0" };
  assert.equal(
    noteText(change),
    "Fix released in v1.2.0 (https://github.com/acme/api/releases/tag/v1.2.0). Let the customer know.",
  );
  assert.equal(noteKey(change), "Fix released in v1.2.0 (https://github.com/acme/api/releases/tag/v1.2.0)");
  assert.equal(describeChange(change), "release v1.2.0 published");
});

test("the key is the first sentence, so a note is recognisable by it", () => {
  const change = { kind: "release" as const, tag: "v2", link: "https://github.com/acme/api/releases/tag/v2" };
  assert.ok(noteText(change).startsWith(`${noteKey(change)}. `));
});
