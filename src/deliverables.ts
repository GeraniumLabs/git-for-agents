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
