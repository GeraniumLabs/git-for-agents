/**
 * A change's working context as an object of named parts. The tool schema asks
 * for an object, but some agents send one markdown string; that becomes
 * { notes }. Spreading a string would store one key per character.
 */
export function contextOf(v: unknown): Record<string, unknown> {
  if (v == null) return {};
  if (typeof v === "string") return v.trim() ? { notes: v } : {};
  if (Array.isArray(v)) return v.length ? { notes: v } : {};
  if (typeof v === "object") return v as Record<string, unknown>;
  return { notes: String(v) };
}

/**
 * A change's summary as the reviewer will read it. Agents that build JSON by
 * hand often send "\n" as two characters, so the whole description arrives as
 * one line; those become real line breaks. Windows line ends become plain ones.
 */
export function summaryOf(v: unknown): string | undefined {
  if (v == null) return undefined;
  let s = String(v).replace(/\r\n?/g, "\n");
  if (!s.includes("\n") && /\\n/.test(s)) s = s.replace(/\\r\\n|\\n/g, "\n").replace(/\\t/g, "  ");
  return s.trim();
}

/** Above this, a summary with no line breaks is a wall of text for a person. */
export const LONG_FLAT_SUMMARY = 400;

/**
 * What to tell the author when their summary will be hard for a person to
 * read: one long paragraph, or no short lead before the details.
 */
export function summaryHint(s: string | undefined): string | null {
  if (!s || s.length <= LONG_FLAT_SUMMARY) return null;
  const lead = s.split(/\n\s*\n/)[0];
  if (!s.includes("\n") || lead.length > 600)
    return "Your summary reaches reviewers as one long block. Start with one to three sentences on what changed and why (that's what a person sees first), then a blank line and a markdown body with real line breaks: ## What changed, ## Why, ## Risks, ## Tests, with - bullets. Fix it with update_change {changeId, summary}.";
  return null;
}
