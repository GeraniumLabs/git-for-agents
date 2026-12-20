// Reading objects out of a pack: once per workspace, not once per object (submit_change ran out of memory doing the latter).
import { test } from "node:test";
import assert from "node:assert/strict";
import git from "isomorphic-git";
import { Workspace } from "../src/gitops.ts";

const me = { name: "ada", email: "ada@agents.mergery.dev" };

/** A workspace whose objects all sit in one pack, as they do after a fetch. */
async function packed() {
  const w = new (Workspace as any)() as Workspace;
  await w.fs.mkdir("/repo");
  await git.init({ fs: w.fs, dir: "/repo", defaultBranch: "main" });
  const files: Record<string, string> = {};
  for (let i = 0; i < 30; i++) files[`src/f${i}.ts`] = `export const n${i} = ${i};\n`.repeat(20);
  const head = await w.commitFiles(null, files, "first", me);
  const oids = [head, ...[...(await w.flatten(head)).values()].map((e) => e.oid)];
  const { commit } = await git.readCommit({ fs: w.fs, dir: "/repo", oid: head });
  const trees = [commit.tree];
  for (let i = 0; i < trees.length; i++) for (const e of (await git.readTree({ fs: w.fs, dir: "/repo", oid: trees[i] })).tree) if (e.type === "tree") trees.push(e.oid);
  const { filename } = await git.packObjects({ fs: w.fs, dir: "/repo", oids: [...oids, ...trees], write: true });
  await git.indexPack({ fs: w.fs, dir: "/repo", filepath: `.git/objects/pack/${filename}` });
  for (const d of await w.fs.readdir("/repo/.git/objects")) {
    if (d === "pack" || d === "info") continue;
    for (const f of await w.fs.readdir(`/repo/.git/objects/${d}`)) await w.fs.unlink(`/repo/.git/objects/${d}/${f}`);
  }
  return { w, head };
}

test("a workspace reads its pack once however many objects it reads, and without copying it", async () => {
  const { w, head } = await packed();
  let packReads = 0;
  const read = w.fs.promises.readFile;
  (w.fs.promises as any).readFile = async (path: string, opts?: any) => {
    const out = await read(path, opts);
    if (path.endsWith(".pack")) { packReads++; assert.ok(out instanceof ArrayBuffer, "a pack comes back as its ArrayBuffer, which Buffer.from shares instead of copying"); }
    return out;
  };
  const flat = await w.flatten(head);
  assert.equal(flat.size, 30);
  for (const [path, e] of flat) assert.match(await w.readText(e.oid), new RegExp(`n${path.match(/\d+/)![0]} =`));
  assert.equal(packReads, 1, "every later read uses the cached pack");
});
