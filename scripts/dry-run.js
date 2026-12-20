// Runs the built action on a sample "pull request merged" event and a sample
// "release published" event, in dry-run mode. A small local server stands in
// for the commit listing, so nothing here contacts GitHub, Zendesk or Slack.
"use strict";

const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const entry = path.join(root, "dist", "index.js");

if (!fs.existsSync(entry)) {
  console.error("dist/index.js is missing. Run \"npm run bundle\" first.");
  process.exit(1);
}

const commits = [
  { commit: { message: "Handle the expired session, ZD-104" } },
  { commit: { message: "Add a regression test for the redirect" } },
];

const server = http.createServer((request, response) => {
  if (request.url.startsWith("/repos/octo/widgets/pulls/123/commits")) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(commits));
    return;
  }
  response.writeHead(404, { "content-type": "application/json" });
  response.end("[]");
});

/** Runs the action once with the given environment and returns its exit code. */
async function runAction(env) {
  const child = spawn(process.execPath, [entry], {
    env: { PATH: process.env.PATH, ...env },
    stdio: "inherit",
  });
  const [code] = await once(child, "exit");
  return code ?? 1;
}

async function main() {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();

  const common = {
    GITHUB_REPOSITORY: "octo/widgets",
    GITHUB_API_URL: `http://127.0.0.1:${port}`,
    INPUT_GITHUB_TOKEN: "not-a-real-token",
    INPUT_DRY_RUN: "true",
    INPUT_ZENDESK_SUBDOMAIN: "octo",
    // Never used in a dry run. It only makes the message preview complete.
    INPUT_SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T000/B000/EXAMPLE",
  };

  console.log("=== Sample: pull request #123 merged ===");
  const pullRequestCode = await runAction({
    ...common,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: path.join(root, "fixtures", "pull_request.merged.json"),
  });

  console.log("\n=== Sample: release v1.2.0 published ===");
  const releaseCode = await runAction({
    ...common,
    GITHUB_EVENT_NAME: "release",
    GITHUB_EVENT_PATH: path.join(root, "fixtures", "release.published.json"),
  });

  server.close();
  process.exit(Math.max(pullRequestCode, releaseCode));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
