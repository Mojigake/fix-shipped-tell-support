/** One Slack message per run, through an incoming webhook. */

import { FetchLike, Sleep, sendJson } from "./http";
import { ShippedChange } from "./notes";

export class SlackConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SlackConfigError";
  }
}

export class SlackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SlackError";
  }
}

/** Returns the address unchanged when it is an https incoming webhook on hooks.slack.com. */
export function validateSlackWebhook(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SlackConfigError("slack_webhook_url is not a valid address.");
  }
  if (parsed.protocol !== "https:" || parsed.host !== "hooks.slack.com") {
    throw new SlackConfigError("slack_webhook_url must be an https address on hooks.slack.com.");
  }
  return parsed.toString();
}

/** The characters Slack reads as markup, written so that Slack shows them. */
function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * A link in Slack's own markup, `<address|text>`. The text cannot hold the
 * characters that end the link, so such a text is shown without a link.
 */
function link(address: string, text: string): string {
  return /[|<>]/.test(text) ? escapeText(text) : `<${address}|${text}>`;
}

function ticketLink(ticketId: string, subdomain: string): string {
  // A ticket number that starts with a zero would read as octal, so it keeps its "#".
  const label = ticketId.startsWith("0") ? `#${ticketId}` : ticketId;
  if (!subdomain) return label;
  return link(`https://${subdomain}.zendesk.com/agent/tickets/${ticketId}`, label);
}

export interface SlackMessageParts {
  change: ShippedChange;
  repository: string;
  /** Tickets that got the note in this run. */
  added: string[];
  /** Tickets that already had the note before this run. */
  alreadyNoted?: string[];
  /** Tickets this run could not update. */
  failed?: string[];
  /** Tickets whose answer from Zendesk was lost. The note may or may not be on them. */
  uncertain?: string[];
  /** Empty in a dry run without a subdomain; the tickets are then listed without links. */
  subdomain: string;
}

/** The message for one run: what shipped, and what became of each ticket. It names a ticket under one heading only. */
export function buildSlackMessage(parts: SlackMessageParts): string {
  const { change, repository, added, alreadyNoted, failed, uncertain, subdomain } = parts;
  const what =
    change.kind === "pull_request"
      ? `Pull request ${link(change.link, `#${change.number}`)} merged`
      : `Release ${link(change.link, change.tag)} published`;
  const line = (heading: string, ticketIds: string[] | undefined): string[] =>
    ticketIds?.length
      ? [`${heading} ${ticketIds.map((ticketId) => ticketLink(ticketId, subdomain)).join(", ")}`]
      : [];
  return [
    `Fix shipped in ${repository}`,
    `${what}.`,
    ...line("Internal note added to:", added),
    ...line("Already had the note:", alreadyNoted),
    ...line("Could not be updated:", failed),
    ...line("May have the note, check:", uncertain),
  ].join("\n");
}

/** Posts the message. Resolves when Slack accepts it, throws otherwise. */
export async function postSlackMessage(
  webhookUrl: string,
  text: string,
  dependencies: { fetchImpl: FetchLike; sleep: Sleep },
): Promise<void> {
  const result = await sendJson(
    webhookUrl,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    },
    dependencies,
  );
  if (result.status < 200 || result.status >= 300) {
    throw new SlackError(`Slack answered ${result.status}.`);
  }
}
