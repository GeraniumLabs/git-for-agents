// The general Mergery skill (public/skills/mergery) is hand-written markdown,
// served as static assets. These checks keep it in step with the MCP tools:
// every tool it names exists, the tool reference lists every tool, and the
// links between its files resolve.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "public/skills/mergery");
const files = ["SKILL.md", ...readdirSync(join(dir, "references")).map((f) => `references/${f}`)];
const read = (f: string) => readFileSync(join(dir, f), "utf8");

/** Tool names as src/mcp.ts declares them (project tools, account tools and mergery_tool). */
const mcp = readFileSync(join(root, "src/mcp.ts"), "utf8");
const TOOLS = new Set([...mcp.matchAll(/^\s+name: "([a-z_]+)",$/gm)].map((m) => m[1]));
TOOLS.add("mergery_tool");

/** snake_case words in backticks that are statuses or verdicts, not tools. */
const NOT_TOOLS = new Set(["changes_requested", "checks_failed", "request_changes"]);

test("the skill has a name matching its folder and a description", () => {
  const head = /^---\n([\s\S]*?)\n---\n/.exec(read("SKILL.md"));
  assert.ok(head, "SKILL.md starts with front matter");
  assert.match(head[1], /^name: mergery$/m);
  const desc = /^description: (.+)$/m.exec(head[1]);
  assert.ok(desc && desc[1].length > 40 && desc[1].length <= 1024);
});

test("every tool the skill names exists", () => {
  assert.ok(TOOLS.size > 40, `found ${TOOLS.size} tools in src/mcp.ts`);
  for (const f of files) {
    for (const [, word] of read(f).matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
      if (NOT_TOOLS.has(word)) continue;
      assert.ok(TOOLS.has(word), `${f} names \`${word}\`, which is not a Mergery tool`);
    }
  }
});

test("the tool reference lists every tool", () => {
  const listed = new Set([...read("references/tools.md").matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]));
  for (const t of TOOLS) assert.ok(listed.has(t), `references/tools.md is missing ${t}`);
});

test("links between the skill's files resolve, and the installer fetches each reference", () => {
  for (const f of files) {
    for (const [, target] of read(f).matchAll(/\]\(((?:references\/)?[a-z-]+\.md)\)/g)) {
      const path = f.startsWith("references/") && !target.startsWith("references/") ? join(dir, "references", target) : join(dir, target);
      assert.ok(existsSync(path), `${f} links to ${target}, which doesn't exist`);
    }
  }
  const loop = /for r in ([a-z\- ]+); do/.exec(read("references/connecting.md"));
  assert.ok(loop, "connecting.md has the install loop");
  const fetched = new Set(loop[1].trim().split(/\s+/).map((r) => `references/${r}.md`));
  assert.deepEqual([...fetched].sort(), files.filter((f) => f.startsWith("references/")).sort());
});
