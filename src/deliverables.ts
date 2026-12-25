// Pure validation, CSP, and state-machine helpers for non-code deliverables.
// Intentionally free of cloudflare:workers imports so node --test imports it directly.

export const TASK_KINDS = ["code", "deliverable"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const DELIVERABLE_FORMATS = ["markdown", "html"] as const;
export type DeliverableFormat = (typeof DELIVERABLE_FORMATS)[number];

export const DELIVERABLE_LIMITS = {
  title: 160,
  body: 100_000,
  html: 250_000,
  feedback: 16_000,
  links: 20,
  checklist: 50,
} as const;

export const SANDBOX_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none';";

export const INLINE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none';";

export interface DeliverableLink {
  label: string;
  url: string;
}

export interface DeliverableChecklistItem {
  item: string;
  done: boolean;
  note?: string;
}

export type DeliverableStatus = "awaiting_review" | "superseded" | "approved" | "revision_requested";
export type DeliverableVerdict = "approved" | "revision_requested";

export interface ValidatedDeliverableInput {
  title: string;
  format: DeliverableFormat;
  body: string;
  html: string | null;
  surfaceAttachmentId: number | null;
  links: DeliverableLink[];
  checklist: DeliverableChecklistItem[];
  context: Record<string, unknown>;
  attachmentIds: number[];
}

export class DeliverableValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliverableValidationError";
  }
}

const encoder = new TextEncoder();

export function utf8Bytes(s: string): number {
  return encoder.encode(s).byteLength;
}

export function parseTaskKind(value: unknown): TaskKind {
  if (value === undefined || value === null || value === "") return "code";
  const k = String(value).trim().toLowerCase();
  if ((TASK_KINDS as readonly string[]).includes(k)) return k as TaskKind;
  throw new DeliverableValidationError(`kind must be one of ${TASK_KINDS.join(", ")}`);
}

const DELIVERABLE_TRANSITIONS: Record<string, readonly string[]> = {
  open: ["claimed", "closed"],
  claimed: ["open", "blocked", "awaiting_review", "closed"],
  blocked: ["claimed", "revision_requested", "closed"],
  awaiting_review: ["awaiting_review", "done", "revision_requested", "closed"],
  revision_requested: ["claimed", "awaiting_review", "open", "closed"],
  done: [],
  closed: [],
};

export function canTransitionDeliverable(from: string, to: string): boolean {
  const allowed = DELIVERABLE_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

const SAFE_URL_RE = /^https?:\/\//i;

function parsePositiveInt(value: unknown, field: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new DeliverableValidationError(`${field} must be a positive integer`);
  }
  return n;
}

export function validateDeliverableInput(raw: unknown): ValidatedDeliverableInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DeliverableValidationError("deliverable payload must be an object");
  }
  const input = raw as Record<string, unknown>;

  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title) throw new DeliverableValidationError("title is required");
  if (title.length > DELIVERABLE_LIMITS.title) {
    throw new DeliverableValidationError(`title exceeds ${DELIVERABLE_LIMITS.title} characters`);
  }

  const rawFormat = input.format === undefined || input.format === null || input.format === ""
    ? "markdown"
    : String(input.format).trim().toLowerCase();
  if (!(DELIVERABLE_FORMATS as readonly string[]).includes(rawFormat)) {
    throw new DeliverableValidationError(`format must be one of ${DELIVERABLE_FORMATS.join(", ")}`);
  }
  const format = rawFormat as DeliverableFormat;

  const body = typeof input.body === "string" ? input.body : "";
  if (!body.trim()) throw new DeliverableValidationError("body is required");
  if (utf8Bytes(body) > DELIVERABLE_LIMITS.body) {
    throw new DeliverableValidationError(`body exceeds ${DELIVERABLE_LIMITS.body} bytes`);
  }

  const hasHtml = input.html !== undefined && input.html !== null && input.html !== "";
  const hasSurfaceAttachment =
    input.surfaceAttachmentId !== undefined && input.surfaceAttachmentId !== null && input.surfaceAttachmentId !== "";

  let html: string | null = null;
  let surfaceAttachmentId: number | null = null;

  if (format === "markdown") {
    if (hasHtml || hasSurfaceAttachment) {
      throw new DeliverableValidationError("html and surfaceAttachmentId are only allowed when format is 'html'");
    }
  } else {
    if (hasHtml && hasSurfaceAttachment) {
      throw new DeliverableValidationError("html and surfaceAttachmentId are mutually exclusive");
    }
    if (!hasHtml && !hasSurfaceAttachment) {
      throw new DeliverableValidationError("format 'html' requires either html or surfaceAttachmentId");
    }
    if (hasHtml) {
      if (typeof input.html !== "string") {
        throw new DeliverableValidationError("html must be a string");
      }
      if (utf8Bytes(input.html) > DELIVERABLE_LIMITS.html) {
        throw new DeliverableValidationError(`html exceeds ${DELIVERABLE_LIMITS.html} bytes`);
      }
      html = input.html;
    } else {
      surfaceAttachmentId = parsePositiveInt(input.surfaceAttachmentId, "surfaceAttachmentId");
    }
  }

  const links: DeliverableLink[] = [];
  if (input.links !== undefined && input.links !== null) {
    if (!Array.isArray(input.links)) throw new DeliverableValidationError("links must be an array");
    if (input.links.length > DELIVERABLE_LIMITS.links) {
      throw new DeliverableValidationError(`links exceeds max ${DELIVERABLE_LIMITS.links} items`);
    }
    for (let i = 0; i < input.links.length; i++) {
      const entry = input.links[i];
      if (!entry || typeof entry !== "object") {
        throw new DeliverableValidationError(`links[${i}] must be an object with url`);
      }
      const url = typeof (entry as any).url === "string" ? (entry as any).url.trim() : "";
      if (!SAFE_URL_RE.test(url)) {
        throw new DeliverableValidationError(`links[${i}].url must use http:// or https://`);
      }
      const rawLabel = (entry as any).label;
      const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim() : url;
      links.push({ label, url });
    }
  }

  const checklist: DeliverableChecklistItem[] = [];
  if (input.checklist !== undefined && input.checklist !== null) {
    if (!Array.isArray(input.checklist)) throw new DeliverableValidationError("checklist must be an array");
    if (input.checklist.length > DELIVERABLE_LIMITS.checklist) {
      throw new DeliverableValidationError(`checklist exceeds max ${DELIVERABLE_LIMITS.checklist} items`);
    }
    for (let i = 0; i < input.checklist.length; i++) {
      const entry = input.checklist[i];
      if (!entry || typeof entry !== "object") {
        throw new DeliverableValidationError(`checklist[${i}] must be an object`);
      }
      const item = typeof (entry as any).item === "string" ? (entry as any).item.trim() : "";
      if (!item) throw new DeliverableValidationError(`checklist[${i}].item is required`);
      const done = Boolean((entry as any).done);
      const note = typeof (entry as any).note === "string" && (entry as any).note.trim()
        ? (entry as any).note.trim()
        : undefined;
      checklist.push(note !== undefined ? { item, done, note } : { item, done });
    }
  }

  let context: Record<string, unknown> = {};
  if (input.context !== undefined && input.context !== null) {
    if (typeof input.context !== "object" || Array.isArray(input.context)) {
      throw new DeliverableValidationError("context must be an object");
    }
    context = input.context as Record<string, unknown>;
  }

  const attachmentIds: number[] = [];
  if (input.attachmentIds !== undefined && input.attachmentIds !== null) {
    if (!Array.isArray(input.attachmentIds)) {
      throw new DeliverableValidationError("attachmentIds must be an array");
    }
    const seen = new Set<number>();
    for (let i = 0; i < input.attachmentIds.length; i++) {
      const id = parsePositiveInt(input.attachmentIds[i], `attachmentIds[${i}]`);
      if (!seen.has(id)) {
        seen.add(id);
        attachmentIds.push(id);
      }
    }
  }

  return { title, format, body, html, surfaceAttachmentId, links, checklist, context, attachmentIds };
}

/**
 * Inject a strict Content-Security-Policy <meta> tag into self-contained HTML
 * so iframe srcdoc rendering enforces the same offline/no-exfil policy.
 */
export function withInlineCsp(html: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${INLINE_CSP}">`;
  const headOpen = html.match(/<head\b[^>]*>/i);
  if (headOpen && headOpen.index !== undefined) {
    const pos = headOpen.index + headOpen[0].length;
    return `${html.slice(0, pos)}${meta}${html.slice(pos)}`;
  }
  const doctype = html.match(/^\s*<!doctype\b[^>]*>/i);
  if (doctype && doctype.index !== undefined) {
    const pos = doctype.index + doctype[0].length;
    return `${html.slice(0, pos)}${meta}${html.slice(pos)}`;
  }
  return `${meta}${html}`;
}

// ── memory promotion: what a person's approval can leave for the agents who come after ──

export const NOTE_KINDS = ["fact", "gotcha", "convention", "howto"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

/** A note holds one statement (see remember); a decision text is kept to the same size. */
export const PROMOTE_TEXT_LIMIT = 2000;

export type PromoteTo =
  | { kind: "note"; noteKind: NoteKind; text: string; paths: string[] }
  | { kind: "decision"; question: string; decision: string; paths: string[] };

/** The text a promotion falls back to: the deliverable's title, then the start of its body. */
export function promoteDefaultText(d: { title: string; body: string }): string {
  const title = d.title.trim();
  const body = d.body.replace(/\s+/g, " ").trim();
  const room = PROMOTE_TEXT_LIMIT - title.length - 2;
  if (!body || room < 40) return title.slice(0, PROMOTE_TEXT_LIMIT);
  return `${title}: ${body.length > room ? `${body.slice(0, room - 1).trimEnd()}…` : body}`;
}

/**
 * Read review_deliverable's optional promoteTo. On approval a person can keep what the deliverable
 * settled as a note (kind "note", with noteKind fact/gotcha/convention/howto) or a decision agents
 * follow (kind "decision"). Text defaults to the deliverable's title and the start of its body.
 * Returns null when nothing is to be promoted.
 */
export function parsePromoteTo(raw: unknown, d: { title: string; body: string }): PromoteTo | null {
  if (raw === undefined || raw === null || raw === false || raw === "") return null;
  const input: Record<string, unknown> = typeof raw === "string" ? { kind: raw } : raw as Record<string, unknown>;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new DeliverableValidationError("promoteTo must be an object like {\"kind\": \"note\"} or {\"kind\": \"decision\"}");
  }
  const kind = String(input.kind ?? "").trim().toLowerCase();
  if (kind !== "note" && kind !== "decision") throw new DeliverableValidationError("promoteTo.kind must be 'note' or 'decision'");
  const paths: string[] = [];
  if (input.paths !== undefined && input.paths !== null) {
    if (!Array.isArray(input.paths) || input.paths.some((p) => typeof p !== "string")) {
      throw new DeliverableValidationError("promoteTo.paths must be a list of path patterns");
    }
    if (input.paths.length > 50) throw new DeliverableValidationError("promoteTo.paths takes at most 50 patterns");
    for (const p of input.paths as string[]) if (p.trim()) paths.push(p.trim());
  }
  const given = typeof input.text === "string" ? input.text.trim() : "";
  const text = given || promoteDefaultText(d);
  if (text.length > PROMOTE_TEXT_LIMIT) throw new DeliverableValidationError(`promoteTo.text exceeds ${PROMOTE_TEXT_LIMIT} characters; keep it to one statement`);
  if (kind === "note") {
    const nk = input.noteKind === undefined || input.noteKind === null || input.noteKind === "" ? "fact" : String(input.noteKind).trim().toLowerCase();
    if (!(NOTE_KINDS as readonly string[]).includes(nk)) throw new DeliverableValidationError(`promoteTo.noteKind must be one of ${NOTE_KINDS.join(", ")}`);
    return { kind: "note", noteKind: nk as NoteKind, text, paths };
  }
  const q = typeof input.question === "string" ? input.question.trim() : "";
  if (q.length > PROMOTE_TEXT_LIMIT) throw new DeliverableValidationError(`promoteTo.question exceeds ${PROMOTE_TEXT_LIMIT} characters`);
  return { kind: "decision", question: q || d.title.trim(), decision: text, paths };
}
