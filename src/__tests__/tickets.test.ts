import assert from "node:assert/strict";
import { test } from "node:test";
import { compileTicketPattern, findTicketIds } from "../tickets";

const ids = (texts: string[], custom?: string): string[] =>
  findTicketIds(texts, compileTicketPattern(custom));

test("the default pattern finds the three supported ways of writing a ticket", () => {
  assert.deepEqual(
    ids([
      "Fix login loop ZD-12345",
      "Also seen in zendesk #77",
      "Full link: https://acme.zendesk.com/agent/tickets/9182 and https://acme.zendesk.com/hc/requests/9183",
    ]),
    ["12345", "77", "9182", "9183"],
  );
});

test("the default pattern ignores letter case and optional spacing", () => {
  assert.deepEqual(ids(["Zendesk#5150", "zd #42", "ZD 7", "zd99"]), ["5150", "42", "7", "99"]);
});

test("a ticket mentioned twice is listed once, in order of first appearance", () => {
  assert.deepEqual(ids(["ZD-2 then ZD-1", "zendesk #2 again, ZD-3"]), ["2", "1", "3"]);
});

test("leading zeros are dropped", () => {
  assert.deepEqual(ids(["ZD-007", "zendesk #0"]), ["7", "0"]);
});

test("the default pattern leaves ordinary issue numbers and partial numbers alone", () => {
  assert.deepEqual(
    ids(["Fixes #12345", "ticket ZD- no number", "ZD-12a3", "ZD-12345abc", "zendesk tickets 5"]),
    [],
  );
});

test("an empty text produces nothing", () => {
  assert.deepEqual(ids(["", "No tickets here."]), []);
});

test("a custom pattern uses its first capturing group", () => {
  assert.deepEqual(
    ids(["https://support.example.com/tickets/55/details", "ignore ZD-12345"], "support\\.example\\.com/tickets/(\\d+)"),
    ["55"],
  );
});

test("a custom pattern without a capturing group uses the digits in the whole match", () => {
  assert.deepEqual(ids(["ACME-31 and ACME-32"], "ACME-\\d+"), ["31", "32"]);
});

test("an invalid custom pattern is reported with a plain message", () => {
  assert.throws(() => compileTicketPattern("([\\d+)"), /not a valid regular expression/);
});
