// The parts of Mergery's git that don't care where the objects live: the
// three-way merge (tree walk + diff3 per file, structured conflicts), blame's
// line attribution, diffs between flat trees. Both engines use them: the
// in-Worker Workspace (isomorphic-git over a MemoryFS, ./gitops.ts) and the
// git service (native git in a per-project container, ../git-service/server.ts),
// so a merge gives the same tree and the same conflicts whichever ran it.
//
// Imports nothing but node-diff3: the git service bundles this file.

import { diff3Merge, diffIndices } from "node-diff3";

export interface Identity {
  name: string;
  email: string;
}

export type Entry = { oid: string; mode: string };
export type FlatTree = Map<string, Entry>;

export interface ConflictHunk {
  /** 1-based line in the merge base where the hunk starts. */
  baseLine: number;
  base: string[];
  ours: string[];
  theirs: string[];
}

export interface FileConflict {
  path: string;
  kind: "content" | "modify-delete" | "add-add" | "binary";
  hunks: ConflictHunk[];
  base: string | null;
  ours: string | null;
  theirs: string | null;
}

export interface FileChange {
  path: string;
  status: "added" | "modified" | "deleted";
}

export interface MergeResult {
  base: string | null;
  conflicts: FileConflict[];
  tree: string | null;
}

/** What a merge needs from wherever the objects are. */
export interface MergeStore {
  flatten(commit: string | null): Promise<FlatTree>;
  readText(oid: string): Promise<string>;
  writeText(text: string): Promise<string>;
  writeFlat(flat: FlatTree): Promise<string>;
}

/**
 * Three-way merge of `ours` and `theirs` over `base` (commits). Returns the
 * merged tree, or the list of conflicts when the two sides touched the same
 * lines. `resolutions` settles paths up front: text, or null to delete.
 */
export async function threeWay(store: MergeStore, base: string | null, ours: string, theirs: string | null, resolutions: Record<string, string | null> = {}): Promise<MergeResult> {
  const [B, O, T] = await Promise.all([store.flatten(base), store.flatten(ours), store.flatten(theirs)]);
  const merged: FlatTree = new Map();
  const conflicts: FileConflict[] = [];
  const paths = new Set([...B.keys(), ...O.keys(), ...T.keys()]);

  for (const path of paths) {
    const b = B.get(path), o = O.get(path), t = T.get(path);
    const same = (x?: Entry, y?: Entry) => x?.oid === y?.oid && x?.mode === y?.mode;
    if (path in resolutions) {
      const text = resolutions[path];
      if (text !== null) merged.set(path, { oid: await store.writeText(text), mode: (o ?? t ?? b)!.mode });
      continue;
    }
    if (same(o, t)) { if (o) merged.set(path, o); continue; }
    if (same(b, o)) { if (t) merged.set(path, t); continue; }
    if (same(b, t)) { if (o) merged.set(path, o); continue; }

    // Both sides changed this path, differently.
    const text = async (e?: Entry) => (e ? await store.readText(e.oid) : null);
    const [bt, ot, tt] = await Promise.all([text(b), text(o), text(t)]);
    if (!o || !t) {
      conflicts.push({ path, kind: "modify-delete", hunks: [], base: bt, ours: ot, theirs: tt });
      continue;
    }
    if ([bt, ot, tt].some((s) => s !== null && s.includes("\u0000"))) {
      conflicts.push({ path, kind: "binary", hunks: [], base: null, ours: null, theirs: null });
      continue;
    }
    const result = mergeText(bt ?? "", ot!, tt!);
    if (result.hunks.length) {
      conflicts.push({ path, kind: b ? "content" : "add-add", hunks: result.hunks, base: bt, ours: ot, theirs: tt });
    } else {
      merged.set(path, { oid: await store.writeText(result.text), mode: o.mode });
    }
  }
  if (conflicts.length) return { base, conflicts, tree: null };
  return { base, conflicts, tree: await store.writeFlat(merged) };
}

/** Apply file writes (null deletes) to a flat tree, in place. New files get mode 100644; existing ones keep theirs. */
export async function applyWrites(store: Pick<MergeStore, "writeText">, flat: FlatTree, files: Record<string, string | null>): Promise<FlatTree> {
  for (const [path, content] of Object.entries(files)) {
    const p = path.replace(/^\/+/, "");
    if (content === null) flat.delete(p);
    else if (typeof content !== "string") throw new Error(`${p}: file contents must be a string, got ${typeof content}`);
    else flat.set(p, { oid: await store.writeText(content), mode: flat.get(p)?.mode ?? "100644" });
  }
  return flat;
}

/** What blame needs: a path's blob in a commit, a commit's first parent, a blob's text. */
export interface BlameStore {
  blobAt(commit: string, path: string): Promise<string | null>;
  /** Throws when the commit isn't here (past a shallow edge). */
  firstParent(commit: string): Promise<string | null>;
  readText(oid: string): Promise<string>;
}

/**
 * Which commit last changed each line of a file, walking first parents from `head` (on main, each landing is one
 * commit there). Lines older than `depth` commits, or than the history this copy has, belong to the oldest version
 * seen, and `complete` says so. Returns the commit of each line, top to bottom.
 */
export async function blameLines(store: BlameStore, head: string, path: string, depth = 300): Promise<{ lines: string[]; complete: boolean } | null> {
  const versions: { commit: string; blob: string }[] = [];
  let at: string | null = head, blob = await store.blobAt(head, path);
  if (!blob) return null;
  let complete = false;
  for (let n = 0; at && n < depth; n++) {
    let parent: string | null;
    try { parent = await store.firstParent(at); } catch { break; }
    let before: string | null = null;
    let known = true;
    if (parent) { try { before = await store.blobAt(parent, path); } catch { known = false; } }
    if (!known) { versions.push({ commit: at, blob }); break; }
    if (before !== blob) versions.push({ commit: at, blob });
    if (!before) { complete = true; break; }
    at = parent; blob = before;
  }
  if (!versions.length || versions.at(-1)!.blob !== blob) versions.push({ commit: at ?? head, blob });
  // Oldest first: every line starts as the oldest version's, then each newer version keeps the lines it didn't change.
  versions.reverse();
  const split = (s: string) => s.replace(/\n$/, "").split("\n");
  let text = split(await store.readText(versions[0].blob));
  let owners = text.map(() => versions[0].commit);
  for (const v of versions.slice(1)) {
    const next = split(await store.readText(v.blob));
    const out: string[] = [];
    let i = 0;
    for (const c of diffIndices(text, next)) {
      for (; i < c.buffer1[0]; i++) out.push(owners[i]);
      for (let k = 0; k < c.buffer2[1]; k++) out.push(v.commit);
      i = c.buffer1[0] + c.buffer1[1];
    }
    for (; i < text.length; i++) out.push(owners[i]);
    text = next; owners = out;
  }
  return { lines: owners, complete };
}

export function diffFlat(a: FlatTree, b: FlatTree): FileChange[] {
  const out: FileChange[] = [];
  for (const [p, e] of b) {
    const prev = a.get(p);
    if (!prev) out.push({ path: p, status: "added" });
    else if (prev.oid !== e.oid || prev.mode !== e.mode) out.push({ path: p, status: "modified" });
  }
  for (const p of a.keys()) if (!b.has(p)) out.push({ path: p, status: "deleted" });
  return out.sort((x, y) => x.path.localeCompare(y.path));
}

/** Line-based diff3. Returns merged text, or the conflicting hunks. */
export function mergeText(base: string, ours: string, theirs: string): { text: string; hunks: ConflictHunk[] } {
  const split = (s: string) => (s === "" ? [] : s.split(/(?<=\n)/));
  const regions = diff3Merge(split(ours), split(base), split(theirs), { excludeFalseConflicts: true });
  const hunks: ConflictHunk[] = [];
  let text = "";
  for (const r of regions) {
    if (r.ok) text += r.ok.join("");
    else if (r.conflict) {
      hunks.push({ baseLine: r.conflict.oIndex + 1, base: r.conflict.o, ours: r.conflict.a, theirs: r.conflict.b });
    }
  }
  return { text, hunks };
}

/**
 * Whether a blob read as text (UTF-8, bad bytes replaced) is really binary:
 * git's own test, a NUL in the first 8000 bytes, or text where more than 1 in
 * 100 characters didn't decode. An image diffed line by line is megabytes of
 * noise that pushes the real code out of every reader's budget.
 */
export function isBinaryText(s: string | null): boolean {
  if (!s) return false;
  const head = s.slice(0, 8000);
  if (head.includes("\0")) return true;
  let bad = 0;
  for (let i = 0; i < head.length; i++) if (head.charCodeAt(i) === 0xfffd) bad++;
  return bad > 2 && bad * 100 > head.length;
}

/** A unified diff for one file, with three lines of context. A binary file is one line, as git shows it. */
export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  const split = (s: string | null) => (s ? s.replace(/\n$/, "").split("\n") : []);
  const header = `--- ${before === null ? "/dev/null" : "a/" + path}\n+++ ${after === null ? "/dev/null" : "b/" + path}\n`;
  if (isBinaryText(before) || isBinaryText(after)) {
    if (before === after) return "";
    return `${header}Binary files ${before === null ? "/dev/null" : "a/" + path} and ${after === null ? "/dev/null" : "b/" + path} differ\n`;
  }
  const a = split(before), b = split(after);
  const chunks = diffIndices(a, b);
  if (!chunks.length) return "";
  const CTX = 3;
  let out = header;
  let i = 0;
  while (i < chunks.length) {
    // Group chunks whose context windows touch.
    let j = i;
    while (j + 1 < chunks.length && chunks[j + 1].buffer1[0] - (chunks[j].buffer1[0] + chunks[j].buffer1[1]) <= CTX * 2) j++;
    const aStart = Math.max(0, chunks[i].buffer1[0] - CTX);
    const aEnd = Math.min(a.length, chunks[j].buffer1[0] + chunks[j].buffer1[1] + CTX);
    const bStart = Math.max(0, chunks[i].buffer2[0] - CTX);
    let lines: string[] = [];
    let ai = aStart;
    let bLen = 0;
    for (let k = i; k <= j; k++) {
      const c = chunks[k];
      for (; ai < c.buffer1[0]; ai++, bLen++) lines.push(" " + a[ai]);
      for (const l of c.buffer1Content) lines.push("-" + l);
      for (const l of c.buffer2Content) lines.push("+" + l);
      bLen += c.buffer2[1];
      ai = c.buffer1[0] + c.buffer1[1];
    }
    for (; ai < aEnd; ai++, bLen++) lines.push(" " + a[ai]);
    const aLen = aEnd - aStart;
    out += `@@ -${aLen ? aStart + 1 : aStart},${aLen} +${bLen ? bStart + 1 : bStart},${bLen} @@\n` + lines.join("\n") + "\n";
    i = j + 1;
  }
  return out;
}
