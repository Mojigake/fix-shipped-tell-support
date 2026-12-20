import * as core from "@actions/core";
import { readFileSync } from "node:fs";
import { run } from "./run";

function parseDryRun(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false" || normalized === "") return false;
  throw new Error('dry_run must be "true" or "false".');
}

function readInputs() {
  return {
    githubToken: core.getInput("github_token"),
    zendeskSubdomain: core.getInput("zendesk_subdomain"),
    zendeskClientId: core.getInput("zendesk_client_id"),
    zendeskClientSecret: core.getInput("zendesk_client_secret"),
    zendeskEmail: core.getInput("zendesk_email"),
    zendeskApiToken: core.getInput("zendesk_api_token"),
    slackWebhookUrl: core.getInput("slack_webhook_url"),
    tag: core.getInput("tag"),
    dryRun: parseDryRun(core.getInput("dry_run")),
    ticketPattern: core.getInput("ticket_pattern"),
  };
}

async function main(): Promise<void> {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    throw new Error("GITHUB_EVENT_PATH is not set. This action only runs inside GitHub Actions.");
  }
  const inputs = readInputs();
  for (const secret of [inputs.zendeskClientSecret, inputs.zendeskApiToken, inputs.slackWebhookUrl]) {
    if (secret.trim()) core.setSecret(secret);
  }
  if (inputs.zendeskApiToken && inputs.zendeskEmail) {
    core.setSecret(
      Buffer.from(`${inputs.zendeskEmail.trim()}/token:${inputs.zendeskApiToken.trim()}`).toString("base64"),
    );
  }

  const payload: unknown = JSON.parse(readFileSync(eventPath, "utf8"));
  const repository =
    process.env.GITHUB_REPOSITORY ??
    ((payload as { repository?: { full_name?: string } } | null)?.repository?.full_name ?? "");
  if (!repository.includes("/")) {
    throw new Error("The repository is not known. Set GITHUB_REPOSITORY or run the action on a normal event.");
  }

  await run(inputs, { name: process.env.GITHUB_EVENT_NAME ?? "", payload }, {
    repository,
    apiUrl: process.env.GITHUB_API_URL ?? "https://api.github.com",
    log: { info: core.info, warn: core.warning, error: core.error },
    setOutput: core.setOutput,
    mask: core.setSecret,
    fetchImpl: (url, init) => fetch(url, init),
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  });
}

main().catch((error: unknown) => {
  core.setFailed(error instanceof Error ? error.message : String(error));
});
