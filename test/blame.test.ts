// Blame: which landing last changed each line of a file on main ("why is this line here?").
import { test } from "node:test";
import assert from "node:assert/strict";
import git from "isomorphic-git";
import { Workspace } from "../src/gitops.ts";

const me = { name: "ada", email: "ada@agents.mergery.dev" };

async function repo() {
  const w = new (Workspace as any)() as Workspace;
  await w.fs.mkdir("/repo");
  await git.init({ fs: w.fs, dir: "/repo", defaultBranch: "main" });
  return w;
}

test("blame gives each line the commit that last changed it, keeping lines a later commit didn't touch", async () => {
  const w = await repo();
  const c1 = await w.commitFiles(null, { "src/a.ts": "one\ntwo\nthree\n", "b.txt": "x\n" }, "first", me);
  const c2 = await w.commitFiles(c1, { "b.txt": "y\n" }, "other file", me);
  const c3 = await w.commitFiles(c2, { "src/a.ts": "one\nTWO\nthree\nfour\n" }, "edit", me);
  const c4 = await w.commitFiles(c3, { "src/a.ts": "zero\none\nTWO\nthree\nfour\n" }, "prepend", me);
  const b = await w.blame(c4, "src/a.ts");
  assert.ok(b);
  assert.equal(b.complete, true, "the walk reached the commit that added the file");
  assert.deepEqual(b.lines, [c4, c1, c3, c1, c3]);
  assert.equal(await w.blame(c4, "nope.ts"), null);
  assert.equal(await w.blame(c4, "src"), null, "a folder isn't a file");
});

test("blame stops at the depth it's given and says the oldest lines may be older", async () => {
  const w = await repo();
  let c = await w.commitFiles(null, { "a.txt": "a\n" }, "0", me);
  const first = c;
  for (let i = 1; i <= 5; i++) c = await w.commitFiles(c, { "a.txt": `a\n${"b\n".repeat(i)}` }, String(i), me);
  const b = await w.blame(c, "a.txt", 3);
  assert.ok(b);
  assert.equal(b.complete, false);
  assert.equal(b.lines.length, 6);
  assert.notEqual(b.lines[0], first, "line 1 is credited to the oldest version the walk saw");
});
