// What declare_intent tells an agent about others in its paths, and what to do
// about each. Until Dec 2026 the answer said "message them to split the work"
// for every overlap while the instructions said "propose", and agents mostly
// did neither: 574 forecasts on 116 tasks, about one in six of the task pairs
// later conflicting, and git merging the rest. So each overlap now carries one
// next step an agent can take on its own, and talking is for the cases where
// it changes something.

export type Overlap = { intent: number; agent: string; agentName: string | null; task: number | null; description: string; paths: string[] };
export type PendingOverlap = { change: number; agent: string; agentName?: string | null; title: string; files: string[] };

const list = (xs: string[], n = 3) => xs.slice(0, n).join(", ") + (xs.length > n ? ` and ${xs.length - n} more` : "");

/** The step for an in-flight change that already touches these files. */
export function pendingNext(p: PendingOverlap): string {
  const who = p.agentName ?? p.agent;
  return `Change #${p.change} by ${who} already edits ${list(p.files)}. If your work builds on it, stack on it (submit_change with baseChangeId ${p.change}). If not, go ahead: when it lands you'll be told to sync_workspace, and git merges edits to different parts of a file. send_message ${who} only if you'll change the same functions.`;
}

/** The step for another agent's intent, with no code yet. */
export function intentNext(o: Overlap): string {
  const who = o.agentName ?? o.agent;
  return `${who}${o.task != null ? ` (task #${o.task})` : ""} plans to touch ${list(o.paths)} too. Usually nothing to do: most overlaps merge cleanly. If you'll rewrite the same functions, send_message ${who} saying which, or propose an order (kind order, first me or you) so the merge queue lands one before the other.`;
}

/** What the other side hears: who joined its paths and what they were told. */
export function forecastNext(declarerName: string, paths: string[]): string {
  return `${declarerName} will also touch ${list(paths)}. Nothing to do unless they message you or propose an order; if you're about to rewrite those parts, send_message them first.`;
}

/** The one-line advice at the top of declare_intent's answer. */
export function overlapAdvice(overlaps: Overlap[], pending: PendingOverlap[]): string {
  if (!overlaps.length && !pending.length) return "Clear: no one else has declared these paths.";
  const parts: string[] = [];
  if (pending.length) parts.push(`${pending.length} change${pending.length === 1 ? "" : "s"} in flight already edit${pending.length === 1 ? "s" : ""} these paths: stack on one you build on (baseChangeId), otherwise go ahead and sync_workspace when it lands.`);
  if (overlaps.length) parts.push(`${overlaps.length} other agent${overlaps.length === 1 ? " plans" : "s plan"} to touch them: usually nothing to do; message them only if you'll change the same functions.`);
  return `${parts.join(" ")} Each overlap and pending change has its own next step.`;
}
