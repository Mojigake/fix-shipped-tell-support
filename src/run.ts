/** What the action does on one event, written without the Actions toolkit so that it is easy to test. */

import { listCommitMessages } from "./github";
import { FetchLike, Sleep, TransportError } from "./http";
import { ShippedChange, describeChange, noteKey, noteText } from "./notes";
import { buildSlackMessage, postSlackMessage, validateSlackWebhook } from "./slack";
import { compileTicketPattern, findTicketIds } from "./tickets";
import { ZendeskError, ZendeskConfigError, createZendesk } from "./zendesk";

export const MAX_TICKETS_PER_RUN = 50;

/** The run cannot finish and the workflow should fail. */
export class ActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionError";
  }
}

export interface RunInputs {
  githubToken: string;
  zendeskSubdomain: string;
  zendeskEmail: string;
  zendeskApiToken: string;
  slackWebhookUrl: string;
  tag: string;
  dryRun: boolean;
  ticketPattern: string;
}

export interface RunEvent {
  name: string;
  payload: unknown;
}

export interface RunLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface RunContext {
  /** "owner/repo" */
  repository: string;
  apiUrl: string;
  log: RunLogger;
  setOutput(name: string, value: string): void;
  fetchImpl: FetchLike;
  sleep: Sleep;
}

interface Source {
  label: string;
  text: string;
}

interface EventData {
  change: ShippedChange;
  sources: Source[];
  pullNumber?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Reads the event. Returns null when a pull request was closed without being merged. */
function readEvent(event: RunEvent, repository: string): EventData | null {
  const payload = asRecord(event.payload);

  if (event.name === "pull_request") {
    const pullRequest = payload && asRecord(payload.pull_request);
    if (!pullRequest || typeof pullRequest.number !== "number") {
      throw new ActionError("The pull_request event payload does not describe a pull request.");
    }
    if (pullRequest.merged !== true) return null;
    const number = pullRequest.number;
    const link = text(pullRequest.html_url) || `https://github.com/${repository}/pull/${number}`;
    return {
      change: { kind: "pull_request", repository, number, link },
      sources: [
        { label: "title", text: text(pullRequest.title) },
        { label: "body", text: text(pullRequest.body) },
      ],
      pullNumber: number,
    };
  }

  if (event.name === "release") {
    const release = payload && asRecord(payload.release);
    if (!release || !text(release.tag_name)) {
      throw new ActionError("The release event payload does not name a release tag.");
    }
    const tag = text(release.tag_name);
    const link =
      text(release.html_url) ||
      `https://github.com/${repository}/releases/tag/${encodeURIComponent(tag)}`;
    return {
      change: { kind: "release", tag, link },
      sources: [
        { label: "name", text: text(release.name) },
        { label: "notes", text: text(release.body) },
      ],
    };
  }

  throw new ActionError(
    `This action runs on "pull_request" (closed) and "release" (published) events. It was started by "${event.name}".`,
  );
}

function describe(message: unknown): string {
  return message instanceof Error ? message.message : "The request did not complete.";
}

export async function run(inputs: RunInputs, event: RunEvent, context: RunContext): Promise<void> {
  const { log } = context;
  const data = readEvent(event, context.repository);
  if (!data) {
    log.info("The pull request was closed without being merged. Nothing to do.");
    context.setOutput("tickets", "");
    return;
  }
  const { change } = data;
  log.info(`Reading ${describeChange(change)} in ${context.repository} for ticket references.`);

  const pattern = compileTicketPattern(inputs.ticketPattern);

  const missing = [
    !inputs.zendeskSubdomain.trim() && "zendesk_subdomain",
    !inputs.zendeskEmail.trim() && "zendesk_email",
    !inputs.zendeskApiToken.trim() && "zendesk_api_token",
  ].filter((name): name is string => name !== false);
  if (missing.length > 0 && !inputs.dryRun) {
    throw new ActionError(
      `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} required unless dry_run is true.`,
    );
  }

  if (data.pullNumber !== undefined) {
    const commits = await listCommitMessages({
      apiUrl: context.apiUrl,
      token: inputs.githubToken,
      owner: context.repository.split("/")[0] ?? "",
      repo: context.repository.split("/")[1] ?? "",
      pullNumber: data.pullNumber,
      fetchImpl: context.fetchImpl,
      sleep: context.sleep,
    });
    if (commits.failure) {
      log.warn(`${commits.failure} Reading the title and the body only.`);
    }
    for (const message of commits.messages) {
      data.sources.push({ label: "commit message", text: message });
    }
  }

  const ticketIds = findTicketIds(
    data.sources.map((source) => source.text),
    pattern,
  );
  context.setOutput("tickets", ticketIds.join(","));
  if (ticketIds.length === 0) {
    log.info("No ticket references found. Nothing to do.");
    return;
  }
  const where = Array.from(new Set(data.sources.map((source) => source.label))).join(", ");
  log.info(`Found ${ticketIds.length} ticket reference(s) in the ${where}: ${ticketIds.join(", ")}.`);
  if (ticketIds.length > MAX_TICKETS_PER_RUN) {
    throw new ActionError(
      `${ticketIds.length} tickets exceed the limit of ${MAX_TICKETS_PER_RUN} per run. Narrow ticket_pattern so that it matches fewer things.`,
    );
  }

  // Everything that can be wrong with the settings is found before the first request goes out.
  const slackWebhook = inputs.slackWebhookUrl.trim();
  if (slackWebhook) validateSlackWebhook(slackWebhook);
  const zendesk = inputs.dryRun
    ? null
    : createZendesk({
        subdomain: inputs.zendeskSubdomain,
        email: inputs.zendeskEmail,
        token: inputs.zendeskApiToken,
        fetchImpl: context.fetchImpl,
        sleep: context.sleep,
      });

  const note = noteText(change);
  const key = noteKey(change);
  const tag = inputs.tag.trim();
  const failures: string[] = [];

  for (const ticketId of ticketIds) {
    if (!zendesk) {
      const withTag = tag ? ` and the tag "${tag}"` : "";
      log.info(`[dry run] Ticket ${ticketId} would get the internal note "${note}"${withTag}.`);
      continue;
    }
    try {
      if (await zendesk.hasNote(ticketId, key)) {
        log.info(`Ticket ${ticketId} already has a note for this ${change.kind === "pull_request" ? "pull request" : "release"}. Skipped.`);
        continue;
      }
      await zendesk.addInternalNote(ticketId, note);
      log.info(`Ticket ${ticketId}: internal note added.`);
    } catch (error) {
      failures.push(ticketId);
      log.error(`Ticket ${ticketId}: ${describe(error)} The note was not added.`);
      continue;
    }
    if (tag) {
      try {
        await zendesk.addTag(ticketId, tag);
        log.info(`Ticket ${ticketId}: tag "${tag}" added.`);
      } catch (error) {
        log.warn(`Ticket ${ticketId}: ${describe(error)} The note was added, the tag "${tag}" was not.`);
      }
    }
  }

  const updated = ticketIds.filter((ticketId) => !failures.includes(ticketId));
  if (slackWebhook && updated.length > 0) {
    const subdomain = zendesk ? zendesk.subdomain : inputs.zendeskSubdomain.trim().toLowerCase();
    const message = buildSlackMessage({ change, repository: context.repository, ticketIds: updated, subdomain });
    if (inputs.dryRun) {
      log.info("[dry run] Slack would get this message:");
      for (const line of message.split("\n")) log.info(`[dry run]   ${line}`);
    } else {
      try {
        await postSlackMessage(slackWebhook, message, { fetchImpl: context.fetchImpl, sleep: context.sleep });
        log.info("Slack message sent.");
      } catch (error) {
        log.warn(`${describe(error)} The Slack message was not sent.`);
      }
    }
  }

  if (failures.length > 0) {
    throw new ActionError(
      `${failures.length} of ${ticketIds.length} ticket(s) could not be updated: ${failures.join(", ")}. See the errors above.`,
    );
  }
}

export { TransportError, ZendeskConfigError, ZendeskError };
