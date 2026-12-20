# Fix shipped, tell support

A GitHub Action for teams whose engineering work is tracked in Zendesk tickets. When a pull request merges, or a release publishes, it finds the tickets the work mentions and adds an **internal note** to each one, so the agent who owns the ticket knows the fix is out and can tell the customer.

- **Pull request merged:** `Fix merged in acme/api#123 (https://github.com/acme/api/pull/123). Let the customer know.`
- **Release published:** `Fix released in v1.2.0 (https://github.com/acme/api/releases/tag/v1.2.0). Let the customer know.`

It can also tag the ticket (`fix-shipped` by default) and post one Slack message per run listing the tickets and the links. It never writes a public reply, and its logs never contain your Zendesk credentials or the contents of a ticket.

## Quick start

About two minutes, once you have an OAuth client from Zendesk.

**1. Add the workflow.** In the repository that ships the fixes, create `.github/workflows/fix-shipped.yml`:

```yaml
name: Fix shipped, tell support

on:
  pull_request:
    types: [closed]
  release:
    types: [published]

permissions:
  contents: read
  pull-requests: read

jobs:
  tell-support:
    # Runs for a merged pull request, or for a published release.
    if: github.event_name == 'release' || github.event.pull_request.merged == true
    runs-on: ubuntu-latest
    steps:
      - uses: Mojigake/fix-shipped-tell-support@v1
        with:
          zendesk_subdomain: ${{ secrets.ZENDESK_SUBDOMAIN }}
          zendesk_client_id: ${{ secrets.ZENDESK_CLIENT_ID }}
          zendesk_client_secret: ${{ secrets.ZENDESK_CLIENT_SECRET }}
          # Optional:
          # slack_webhook_url: ${{ secrets.SLACK_WEBHOOK_URL }}
          # dry_run: true
```

**2. Create an OAuth client in Zendesk.** In Zendesk, open *Admin Center → Apps and integrations → APIs → OAuth clients* and click **Add OAuth client**. Give it a name such as `fix-shipped`, set the client kind to **Confidential**, and save. If the form has *Allowed scopes*, keep `tickets:read` and `tickets:write` in it. Zendesk shows an **Identifier** and a **Secret**. Copy both; the secret is shown only once.

**3. Add three repository secrets** under *Settings → Secrets and variables → Actions*.

| Secret | Value |
| --- | --- |
| `ZENDESK_SUBDOMAIN` | `acme`, for `acme.zendesk.com` |
| `ZENDESK_CLIENT_ID` | The OAuth client's Identifier |
| `ZENDESK_CLIENT_SECRET` | The OAuth client's Secret |

**4. Merge a pull request that mentions a ticket**, for example `Fix login loop ZD-12345`. The note appears on ticket 12345 a few seconds later. For the first run, name a test ticket, so that you see the note land before it matters.

To watch it first, set `dry_run: true`. The run then prints the notes it would add and contacts neither Zendesk nor Slack, so a dry run needs no Zendesk settings.

## Signing in to Zendesk

Zendesk is removing API tokens: new accounts cannot create them, and all of them stop working on April 30, 2027. The action therefore signs in with an **OAuth client**, as described above. It asks Zendesk for a short-lived access token at the start of the run, with the scopes `tickets:read` and `tickets:write`, and for nothing else. Notes and tags are attributed to the Zendesk admin who created the client, so a dedicated service account is a good owner. See Zendesk's [guide to moving from API tokens to OAuth](https://developer.zendesk.com/documentation/authentication/oauth-migration).

**Accounts that already have an API token** can keep using it until Zendesk turns tokens off. Leave out the two client inputs and add these instead:

```yaml
          zendesk_email: ${{ secrets.ZENDESK_EMAIL }}
          zendesk_api_token: ${{ secrets.ZENDESK_API_TOKEN }}
```

When both ways are given, the OAuth client is used.

## Which references it finds

The action reads the pull request's title, body and commit messages, or the release's name and notes. It recognises three ways of writing a ticket:

| You write | Ticket |
| --- | --- |
| `ZD-12345` | 12345 |
| `zendesk #12345` (any letter case, with or without the space) | 12345 |
| `https://acme.zendesk.com/agent/tickets/12345` or `https://acme.zendesk.com/hc/requests/12345` | 12345 |

A plain `#12345` is left alone, so it does not collide with GitHub issue numbers.

**Your own pattern.** If your tickets look different, for example on a support address of your own domain, set `ticket_pattern`. Its first capturing group must return the ticket number:

```yaml
          ticket_pattern: 'support\.example\.com/tickets/(\d+)'
```

The pattern replaces the default, it does not add to it. Keep it simple: it runs over the whole text of the pull request or the release, and a pattern that backtracks heavily can take a long time. One run updates at most 50 tickets; a pattern that matches more stops the run before anything is written.

## Inputs

| Input | Description |
| --- | --- |
| `zendesk_subdomain` | **Required.** The part before `.zendesk.com`. |
| `zendesk_client_id` | The Identifier of a confidential OAuth client. Recommended. |
| `zendesk_client_secret` | The Secret of that OAuth client. Pass it from a secret. |
| `zendesk_email` | Only for an API token: the email address of an agent or an admin. |
| `zendesk_api_token` | Only for an API token: the token for that address. Pass it from a secret. |
| `slack_webhook_url` | Optional. A Slack incoming webhook. When set, one message per run lists the tickets and the links. |
| `tag` | Optional. Tag to add to each ticket. Default: `fix-shipped`. Leave it empty to add no tag. |
| `dry_run` | Optional. `true` prints the notes without calling Zendesk or Slack. Default: `false`. |
| `ticket_pattern` | Optional. A regular expression that replaces the default ways of writing a ticket. |
| `github_token` | Optional. Used to read the commit messages. The workflow's own token is enough, with the `pull-requests: read` permission the example grants. |

A real run needs the subdomain and one complete way of signing in. If either is missing, the run stops before it contacts anyone and says what to add.

## Output

| Output | Description |
| --- | --- |
| `tickets` | The ticket numbers found in this run, separated by commas. |

## Re-running is safe

Before writing to a ticket, the action reads the ticket's comments. If one already starts with `Fix merged in acme/api#123 (…)` for this pull request, or `Fix released in v1.2.0 (…)` for this release, the ticket is left alone. Its tag is sent anyway, so that a ticket which missed it earlier gets it. So you can re-run a failed job without leaving duplicate notes. A release always gets its own note, because "merged" and "released" are different news.

A re-run reads the same pull request title and body as the first run, because GitHub keeps the event from the moment of the merge. It adds notes only for tickets it could not add the first time.

## Slack

With `slack_webhook_url` set, each run that finds tickets posts one message to that channel, saying what became of each:

```
Fix shipped in acme/api
Pull request #123 merged.
Internal note added to: 101, 103
Already had the note: 102
Could not be updated: 104
May have the note, check: 105
```

The last three lines appear only when they apply. The last one is for a ticket whose answer from Zendesk was lost. Each ticket number links to the ticket, and the pull request or release links to GitHub. A run that finds no tickets posts nothing. The address must be an `https` incoming webhook on `hooks.slack.com`.

## If nothing happens

- **The pull request came from a fork, or Dependabot opened it.** GitHub gives such a run no secrets, so the action ends with a warning and adds nothing. A dry run works there.
- **A workflow published the release.** An event caused by the default `GITHUB_TOKEN` does not start another workflow. Publish the release yourself, or with a token that is not the default one, or add the action as a step of the workflow that creates the release.
- **`dry_run` is on.** The run's log shows the notes it would have added.

## What it will not do

- **Write a public reply.** Every note is sent as internal. There is no input that can change that.
- **Log credentials or ticket contents.** The client secret, the token and the webhook address are masked in the log. The log names ticket numbers and the text of the note it added, and nothing else from the ticket. The pull request's text and commit messages are read and not logged.
- **Ask Zendesk to change a ticket's status.** The action sends nothing but the internal comment and the tag. What Zendesk then does with a solved or closed ticket is its own rule for a new comment.
- **Tag a closed ticket.** Zendesk's tag endpoints do not change the tags of a closed ticket. The note is still attempted, and the run reports what Zendesk did.
- **Run for a pull request from a fork.** GitHub passes no secrets to those runs, and to no run Dependabot caused, so the action adds nothing and says why in its log. Keep the workflow on `pull_request`, not on `pull_request_target`: with that event GitHub does pass secrets to runs from forks, and a stranger's pull request title could then put a note on your tickets.

## Development

```bash
npm install
npm test          # compile, then run the unit tests against fake Zendesk, Slack and GitHub endpoints
npm run bundle    # rebuild dist/index.js; commit the result
npm run dry-run   # run the built action on sample events, without contacting any service
```

The action itself is TypeScript in `src/`, bundled into `dist/index.js` so that workflows do not need an install step.

## Why

When a fix ships, the customer who reported it often hears about it late, or not at all. The people who know, engineering, and the people who talk to the customer, support, work in different tools. The question comes up regularly in support communities, for example [*How do you notify customers when fixes are released (or deployed)?*](https://community.atlassian.com/forums/Jira-Service-Management/How-do-you-notify-customers-when-fixes-are-released-or-deployed/qaq-p/2179451) on the Atlassian Community.

This action closes that gap where it is cheapest: at the moment of the merge or the release, it leaves a note on the ticket the agent already has open. Nothing new to remember, nothing to forward.

## License

[MIT](LICENSE)

---

Made by IO Spoke (https://iospoke.com), escalation management for support and CS teams.
