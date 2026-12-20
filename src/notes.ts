/** The wording of the notes, fixed so that re-runs can recognise them. */

export type ShippedChange =
  | { kind: "pull_request"; repository: string; number: number; link: string }
  | { kind: "release"; tag: string; link: string };

/**
 * The start of the note, without the link. It names one pull request or one
 * release and nothing else, so the action treats a ticket that already has a
 * comment starting with it as up to date.
 */
export function noteKey(change: ShippedChange): string {
  return change.kind === "pull_request"
    ? `Fix merged in ${change.repository}#${change.number}`
    : `Fix released in ${change.tag}`;
}

/** The full text of the internal note. */
export function noteText(change: ShippedChange): string {
  return `${noteKey(change)} (${change.link}). Let the customer know.`;
}

/** Short human description, used in logs and in the Slack message. */
export function describeChange(change: ShippedChange): string {
  return change.kind === "pull_request"
    ? `pull request #${change.number} merged`
    : `release ${change.tag} published`;
}
