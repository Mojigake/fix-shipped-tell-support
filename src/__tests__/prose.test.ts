import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

// lib/__tests__ → lib → the repository root.
const root = resolve(__dirname, "..", "..");
const FOOTER =
  "Made by IO Spoke (https://iospoke.com), escalation management for support and CS teams.";

function read(relative: string): string {
  return readFileSync(join(root, relative), "utf8");
}

function filesUnder(relative: string): string[] {
  const absolute = join(root, relative);
  if (!statSync(absolute).isDirectory()) return [relative];
  return readdirSync(absolute).flatMap((entry) => filesUnder(`${relative}/${entry}`));
}

test("everything people read is free of the three words the author does not use", () => {
  const prose = [
    "README.md",
    "CHANGELOG.md",
    "action.yml",
    "LICENSE",
    "package.json",
    ...filesUnder(".github"),
    ...filesUnder("examples"),
    ...filesUnder("fixtures"),
    ...filesUnder("scripts"),
  ];
  for (const file of prose) {
    const contents = read(file).toLowerCase();
    for (const word of ["promise", "promised", "promises"]) {
      assert.ok(!contents.includes(word), `${file} must not contain "${word}"`);
    }
  }
});

test("the README mentions IO Spoke in the footer line only", () => {
  const readme = read("README.md");
  assert.equal(readme.split("\n").filter((line) => line === FOOTER).length, 1);
  const mentions = readme.split("\n").filter((line) => /io ?spoke/i.test(line));
  assert.deepEqual(mentions, [FOOTER]);
});

test("the README keeps its footer as its last line", () => {
  const lines = read("README.md").trimEnd().split("\n");
  assert.equal(lines.at(-1), FOOTER);
});

test("the action metadata matches the inputs the code reads", () => {
  const metadata = read("action.yml");
  for (const input of [
    "github_token",
    "zendesk_subdomain",
    "zendesk_client_id",
    "zendesk_client_secret",
    "zendesk_email",
    "zendesk_api_token",
    "slack_webhook_url",
    "tag",
    "dry_run",
    "ticket_pattern",
  ]) {
    assert.match(metadata, new RegExp(`^  ${input}:\\n`, "m"), `action.yml must declare ${input}`);
  }
  assert.match(metadata, /using: node24/);
});
