/** What the action does on one event, written without the Actions toolkit so that it is easy to test. */

import { listCommitMessages } from "./github";
import { FetchLike, Sleep, TransportError } from "./http";
import { ShippedChange, describeChange, noteKey, noteText } from "./notes";
import { buildSlackMessage, postSlackMessage, validateSlackWebhook } from "./slack";
import { compileTicketPattern, findTicketIds } from "./tickets";
import {
  NoteOutcome,
  Zendesk,
  ZendeskAuthError,
  ZendeskConfigError,
  ZendeskCredentials,
  ZendeskError,
  ZendeskUnconfirmedError,
  answerWasLost,
  createZendesk,
} from "./zendesk";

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
  zendeskClientId: string;
  zendeskClientSecret: string;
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
  /** Keeps a value out of the log. */
  mask(value: string): void;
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
  /** Why GitHub gave this run no secrets, when it gave it none. Null when it may have. */
  noSecretsBecause: NoSecretsReason | null;
}

type NoSecretsReason = "a fork" | "Dependabot";

type EventOutcome = { data: EventData } | { nothingToDo: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Why GitHub gave a run for this pull request no secrets, or null when it may
 * have. GitHub passes no secrets to the run of a pull request from a fork, nor
 * to a run that Dependabot caused.
 */
function whyNoSecrets(pullRequest: Record<string, unknown>, repository: string): NoSecretsReason | null {
  if (text(asRecord(pullRequest.user)?.login).toLowerCase() === "dependabot[bot]") return "Dependabot";
  const head = asRecord(pullRequest.head);
  // Without a head this is not the event GitHub sends. The settings then get the blame, loudly.
  if (!head) return null;
  const repo = asRecord(head.repo);
  // The repository the changes came from is gone, which is what a deleted fork looks like.
  if (!repo) return "a fork";
  // The name tells a fork apart even when the repository that runs the action is a fork itself.
  const name = text(repo.full_name);
  return name ? (name.toLowerCase() !== repository.toLowerCase() ? "a fork" : null) : repo.fork === true ? "a fork" : null;
}

/** Reads the event. The outcome says why there is nothing to do when the event is not a merged pull request or a published release. */
function readEvent(event: RunEvent, repository: string): EventOutcome {
  const payload = asRecord(event.payload);

  if (event.name === "pull_request") {
    const pullRequest = payload && asRecord(payload.pull_request);
    if (!pullRequest || typeof pullRequest.number !== "number") {
      throw new ActionError("The pull_request event payload does not describe a pull request.");
    }
    const action = text(payload?.action);
    if (action && action !== "closed") {
      return { nothingToDo: `Nothing to do: this pull request event is "${action}", not "closed".` };
    }
    if (pullRequest.merged !== true) {
      return { nothingToDo: "The pull request was closed without being merged. Nothing to do." };
    }
    const number = pullRequest.number;
    const link = text(pullRequest.html_url) || `https://github.com/${repository}/pull/${number}`;
    return {
      data: {
        change: { kind: "pull_request", repository, number, link },
        sources: [
          { label: "title", text: text(pullRequest.title) },
          { label: "body", text: text(pullRequest.body) },
        ],
        pullNumber: number,
        noSecretsBecause: whyNoSecrets(pullRequest, repository),
      },
    };
  }

  if (event.name === "release") {
    const action = text(payload?.action);
    if (action !== "published") {
      return { nothingToDo: `Nothing to do: this release event is "${action}", not "published".` };
    }
    const release = payload && asRecord(payload.release);
    if (!release || !text(release.tag_name)) {
      throw new ActionError("The release event payload does not name a release tag.");
    }
    const tag = text(release.tag_name);
    const link =
      text(release.html_url) ||
      `https://github.com/${repository}/releases/tag/${encodeURIComponent(tag)}`;
    return {
      data: {
        change: { kind: "release", tag, link },
        sources: [
          { label: "name", text: text(release.name) },
          { label: "notes", text: text(release.body) },
        ],
        noSecretsBecause: null,
      },
    };
  }

  throw new ActionError(
    `This action runs on "pull_request" (closed) and "release" (published) events. It was started by "${event.name}".`,
  );
}

function describe(message: unknown): string {
  return message instanceof Error ? message.message : "The request did not complete.";
}

/**
 * Why the run must stop at this ticket, or null when the other tickets can
 * still be tried. A sign-in that is refused will be refused for every ticket
 * after it. So will a rate limit that outlasted the waiting.
 */
function reasonToStop(error: unknown): string | null {
  if (error instanceof ZendeskAuthError) {
    return `${describe(error)} No further ticket was tried.`;
  }
  if (error instanceof ZendeskError && error.status === 429) {
    return "Zendesk answered 429 again after the action waited as it was asked. No further ticket was tried. Run the job again later.";
  }
  return null;
}

/** One complete way of signing in, or null. The OAuth client is used when both are given, because it is the one that lasts. */
function completeSignIn(inputs: RunInputs): ZendeskCredentials | null {
  const oauth =
    inputs.zendeskClientId.trim() && inputs.zendeskClientSecret.trim()
      ? { kind: "oauth" as const, clientId: inputs.zendeskClientId.trim(), clientSecret: inputs.zendeskClientSecret.trim() }
      : null;
  const token =
    inputs.zendeskEmail.trim() && inputs.zendeskApiToken.trim()
      ? { kind: "token" as const, email: inputs.zendeskEmail.trim(), token: inputs.zendeskApiToken.trim() }
      : null;
  return oauth ?? token;
}

interface Services {
  /** Null in a dry run. */
  zendesk: Zendesk | null;
  slackWebhook: string;
}

/** Checks the settings and builds what the run needs. Throws before any request is made when something is missing. */
function prepareServices(inputs: RunInputs, context: RunContext): Services {
  const slackWebhook = inputs.slackWebhookUrl.trim();
  if (slackWebhook) validateSlackWebhook(slackWebhook);
  if (inputs.dryRun) return { zendesk: null, slackWebhook };

  if (!inputs.zendeskSubdomain.trim()) {
    throw new ActionError("zendesk_subdomain is required unless dry_run is true.");
  }
  const credentials = completeSignIn(inputs);
  if (!credentials) {
    throw new ActionError(
      "Sign in to Zendesk with zendesk_client_id and zendesk_client_secret, or with zendesk_email and zendesk_api_token, unless dry_run is true.",
    );
  }
  return {
    zendesk: createZendesk({
      subdomain: inputs.zendeskSubdomain,
      credentials,
      fetchImpl: context.fetchImpl,
      sleep: context.sleep,
      onAccessToken: context.mask,
    }),
    slackWebhook,
  };
}

export async function run(inputs: RunInputs, event: RunEvent, context: RunContext): Promise<void> {
  const { log } = context;
  const outcome = readEvent(event, context.repository);
  if ("nothingToDo" in outcome) {
    log.info(outcome.nothingToDo);
    context.setOutput("tickets", "");
    return;
  }
  const { data } = outcome;
  const { change } = data;
  log.info(`Reading ${describeChange(change)} in ${context.repository} for ticket references.`);

  const pattern = compileTicketPattern(inputs.ticketPattern);
  // A run without secrets has no way to sign in. That is how GitHub works, not a mistake in the settings.
  if (data.noSecretsBecause && !inputs.dryRun && !completeSignIn(inputs)) {
    log.warn(
      `This pull request comes from ${data.noSecretsBecause}, so GitHub passed no secrets to this run. There is no way to sign in to Zendesk. Nothing was added.`,
    );
    context.setOutput("tickets", "");
    return;
  }
  // Everything else that can be wrong with the settings is found before the first request goes out.
  const { zendesk, slackWebhook } = prepareServices(inputs, context);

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

  const note = noteText(change);
  const key = noteKey(change);
  const tag = inputs.tag.trim();
  const thing = change.kind === "pull_request" ? "pull request" : "release";
  const added: string[] = [];
  const alreadyNoted: string[] = [];
  /** Tickets Zendesk refused to update. */
  const failed: string[] = [];
  /** Tickets whose answer from Zendesk was lost. The note may or may not be on them. */
  const uncertain: string[] = [];
  /** Set when the run must stop, with the reason. The tickets after it are then not tried. */
  let stopped: string | null = null;

  if (zendesk) {
    // A refused sign-in is the same for every ticket, so it is found once, before any ticket is read.
    try {
      await zendesk.signIn();
    } catch (error) {
      throw new ActionError(`${describe(error)} No ticket was changed.`);
    }
  }

  for (const ticketId of ticketIds) {
    if (stopped) {
      log.error(`Ticket ${ticketId}: not tried, because the run stopped at an earlier ticket.`);
      continue;
    }
    if (!zendesk) {
      const withTag = tag ? ` and the tag "${tag}"` : "";
      log.info(`[dry run] Ticket ${ticketId} would get the internal note "${note}"${withTag}.`);
      added.push(ticketId);
      continue;
    }
    let result: NoteOutcome;
    try {
      result = await zendesk.addNoteOnce(ticketId, key, note);
    } catch (error) {
      stopped = reasonToStop(error);
      if (stopped) {
        log.error(`Ticket ${ticketId}: ${describe(error)} It was not updated.`);
      } else if (error instanceof ZendeskUnconfirmedError) {
        // The message says itself that the note may or may not be on the ticket.
        uncertain.push(ticketId);
        log.error(`Ticket ${ticketId}: ${describe(error)}`);
      } else {
        failed.push(ticketId);
        log.error(`Ticket ${ticketId}: ${describe(error)} The note was not added.`);
      }
      continue;
    }
    if (result === "already_noted") {
      alreadyNoted.push(ticketId);
      log.info(`Ticket ${ticketId} already has a note for this ${thing}. The note was not added again.`);
    } else {
      added.push(ticketId);
      log.info(`Ticket ${ticketId}: internal note added.`);
    }
    if (!tag) continue;
    // Adding a tag twice changes nothing, so a ticket whose note was already there gets its tag tried too.
    try {
      await zendesk.addTag(ticketId, tag);
      log.info(`Ticket ${ticketId}: tag "${tag}" is on the ticket.`);
    } catch (error) {
      stopped = reasonToStop(error);
      if (stopped) {
        log.warn(`Ticket ${ticketId}: ${describe(error)} The tag "${tag}" was not added.`);
      } else if (answerWasLost(error)) {
        log.warn(
          `Ticket ${ticketId}: ${describe(error)} The tag "${tag}" was not confirmed. Running the job again adds it if it is missing.`,
        );
      } else {
        log.warn(`Ticket ${ticketId}: ${describe(error)} The tag "${tag}" was not added.`);
      }
    }
  }

  // What is left to tell: Slack hears of every ticket that was not settled in this run, also when the run stops here.
  const notUpdated = ticketIds.filter((ticketId) => !added.includes(ticketId) && !alreadyNoted.includes(ticketId));
  if (slackWebhook) {
    const subdomain = zendesk ? zendesk.subdomain : inputs.zendeskSubdomain.trim().toLowerCase();
    const message = buildSlackMessage({
      change,
      repository: context.repository,
      added: inputs.dryRun ? ticketIds : added,
      alreadyNoted: inputs.dryRun ? [] : alreadyNoted,
      failed: inputs.dryRun ? [] : notUpdated.filter((ticketId) => !uncertain.includes(ticketId)),
      uncertain,
      subdomain,
    });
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

  if (stopped) {
    throw new ActionError(
      notUpdated.length > 0
        ? `${stopped} ${notUpdated.length} of ${ticketIds.length} ticket(s) were not updated: ${notUpdated.join(", ")}.`
        : stopped,
    );
  }
  if (notUpdated.length > 0) {
    throw new ActionError(
      `${notUpdated.length} of ${ticketIds.length} ticket(s) could not be updated: ${notUpdated.join(", ")}. See the errors above.`,
    );
  }
}

export { TransportError, ZendeskAuthError, ZendeskConfigError, ZendeskError, ZendeskUnconfirmedError };
