/** Ticket reference detection. */

/**
 * The default pattern finds "ZD-12345", "zendesk #12345" (with or without the
 * space, in any letter case) and Zendesk ticket links such as
 * https://example.zendesk.com/agent/tickets/12345 or
 * https://example.zendesk.com/hc/requests/12345. Each alternative keeps the
 * ticket number in its own capturing group.
 */
export const DEFAULT_TICKET_PATTERN = String.raw`\bZD[-\s]?#?(\d+)\b|\bzendesk\s*#(\d+)\b|zendesk\.com/(?:agent/)?(?:tickets|hc/requests)/(\d+)`;

export class InvalidTicketPatternError extends Error {
  constructor() {
    super(
      "ticket_pattern is not a valid regular expression. Check the escaping in your workflow file.",
    );
    this.name = "InvalidTicketPatternError";
  }
}

/** Compiles the custom pattern, or the default one when no custom pattern is given. */
export function compileTicketPattern(custom?: string): RegExp {
  const source = custom?.trim() || DEFAULT_TICKET_PATTERN;
  try {
    return new RegExp(source, "gi");
  } catch {
    throw new InvalidTicketPatternError();
  }
}

/**
 * The ticket numbers found in the given texts, in order of first appearance
 * and without duplicates. A match yields its first capturing group, or the
 * whole match when the pattern has none; the first run of digits in that value
 * is the ticket number.
 */
export function findTicketIds(texts: string[], pattern: RegExp): string[] {
  const found: string[] = [];
  for (const text of texts) {
    for (const match of text.matchAll(pattern)) {
      const captured = match.slice(1).find((group) => group !== undefined) ?? match[0];
      const digits = /\d+/.exec(captured)?.[0];
      if (!digits) continue;
      const ticketId = digits.replace(/^0+(?=\d)/, "");
      if (!found.includes(ticketId)) found.push(ticketId);
    }
  }
  return found;
}
