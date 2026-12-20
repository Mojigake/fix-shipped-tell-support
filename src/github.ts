/** The commit messages of a pull request, from the GitHub REST API. */

import { FetchLike, Sleep, TransportError, sendJson } from "./http";

export interface GithubOptions {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  pullNumber: number;
  fetchImpl: FetchLike;
  sleep: Sleep;
}

export interface CommitListResult {
  messages: string[];
  /** Set when the messages could not be read. The action then continues with the title and the body. */
  failure?: string;
}

const MAX_PAGES = 10;

function nextPageLink(header: string | null): string | null {
  const match = header ? /<([^>]+)>;\s*rel="next"/.exec(header) : null;
  return match?.[1] ?? null;
}

export async function listCommitMessages(options: GithubOptions): Promise<CommitListResult> {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${options.token}`,
    "User-Agent": "fix-shipped-tell-support",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const messages: string[] = [];
  let url: string | null =
    `${options.apiUrl}/repos/${options.owner}/${options.repo}/pulls/${options.pullNumber}/commits?per_page=100`;
  for (let page = 1; url && page <= MAX_PAGES; page += 1) {
    let result;
    try {
      result = await sendJson(url, { headers }, { fetchImpl: options.fetchImpl, sleep: options.sleep });
    } catch (error) {
      return { messages, failure: error instanceof TransportError ? error.message : "GitHub could not be reached." };
    }
    if (result.status < 200 || result.status >= 300) {
      return { messages, failure: `GitHub answered ${result.status} when asked for the pull request's commits.` };
    }
    if (Array.isArray(result.body)) {
      for (const entry of result.body as { commit?: { message?: unknown } }[]) {
        const message = entry?.commit?.message;
        if (typeof message === "string" && message.trim()) messages.push(message);
      }
    }
    url = nextPageLink(result.headers.get("link"));
  }
  return { messages };
}
