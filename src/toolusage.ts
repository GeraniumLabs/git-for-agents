/**
 * How much agents read through the code tools (task 146). Every answer from list_files, read_file,
 * code_map, search_code, find_symbol (and any later /codemap/<kind> read, such as read_symbol) adds its
 * size to a row for that day, agent, task and tool. Nothing of the content is kept: only counts and bytes,
 * so the numbers can say whether the code-navigation work (tasks 143-145) cut tokens per task.
 *
 * Every other MCP tool call is counted the same way: the MCP endpoint names the tool on its request to the
 * project (TOOL_HEADER), and the project adds the size of its answer. So byTool covers all of an agent's MCP
 * traffic, and codeTokens/medianCodeTokensPerTask the code tools alone.
 *
 * GET /usage/tools?days=N reads it back: per tool and per task, with medians.
 */

/** Set by the MCP endpoint on its calls into the project: which tool the agent called. Internal calls only. */
export const TOOL_HEADER = "x-loom-tool";
/** The public origin the MCP endpoint was reached at, so links a tool hands back (an upload link) are ones anyone can open. */
export const ORIGIN_HEADER = "x-loom-origin";

/** The code tools, whatever route they reach. */
export const CODE_TOOLS = new Set(["list_files", "read_file", "code_map", "search_code", "find_symbol", "read_symbol"]);

/** A tool name as sent on TOOL_HEADER, made safe to keep. */
export const toolName = (s: string) => s.replace(/[^a-z0-9_]/gi, "").slice(0, 40);

export const TOOL_USAGE_TABLE = `
  CREATE TABLE IF NOT EXISTS tool_usage (
    day TEXT NOT NULL, agent TEXT NOT NULL, task INTEGER NOT NULL, tool TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, agent, task, tool));`;

/** Rows older than this are dropped when a new day starts. */
export const TOOL_USAGE_DAYS = 90;

/** A rough token count: about 4 bytes of JSON or code per token. Good enough to compare before and after. */
export const BYTES_PER_TOKEN = 4;

/**
 * The tool an agent called, from the route it reached (a = first path part, b = second), or null for a
 * read that isn't a code tool. /files serves both list_files and read_file: a path means read_file.
 */
export function codeTool(a: string, b: string | undefined, q: URLSearchParams): string | null {
  if (a === "files") return q.get("path") ? "read_file" : "list_files";
  if (a !== "codemap") return null;
  if (!b) return "code_map";
  if (b === "search") return "search_code";
  if (b === "symbol") return "find_symbol";
  return b.replace(/[^a-z0-9_]/gi, "").slice(0, 40) || "code_map";
}

const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);

export class ToolUsage {
  constructor(private sql: SqlStorage) {}

  /** The task an agent is working on now: its most recently touched claimed task, or 0. */
  taskOf(agentId: string): number {
    const r = this.sql.exec("SELECT id FROM tasks WHERE assignee = ? AND status NOT IN ('open', 'merged', 'done', 'closed') ORDER BY updated_at DESC LIMIT 1", agentId).toArray()[0];
    return r ? Number(r.id) : 0;
  }

  record(agentId: string, tool: string, bytes: number, task = this.taskOf(agentId), now = Date.now()) {
    const day = dayOf(now);
    const fresh = this.sql.exec("SELECT 1 FROM tool_usage WHERE day = ? LIMIT 1", day).toArray().length === 0;
    this.sql.exec(
      `INSERT INTO tool_usage (day, agent, task, tool, calls, bytes) VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT (day, agent, task, tool) DO UPDATE SET calls = calls + 1, bytes = bytes + excluded.bytes`,
      day, agentId, task, tool, Math.max(0, Math.round(bytes)));
    if (fresh) this.sql.exec("DELETE FROM tool_usage WHERE day < ?", dayOf(now - TOOL_USAGE_DAYS * 86_400_000));
  }

  /** Per tool and per task over the last `days` days. Rows without a task (task 0) count in the tools only. */
  summary(days = 30, now = Date.now()) {
    const since = dayOf(now - Math.max(1, days) * 86_400_000);
    const rows = this.sql.exec("SELECT agent, task, tool, SUM(calls) AS calls, SUM(bytes) AS bytes FROM tool_usage WHERE day >= ? GROUP BY agent, task, tool", since).toArray()
      .map((r) => ({ agent: String(r.agent), task: Number(r.task), tool: String(r.tool), calls: Number(r.calls), bytes: Number(r.bytes) }));
    const tools = new Map<string, { calls: number; bytes: number; perCall: number[] }>();
    const tasks = new Map<number, { agents: Set<string>; calls: number; bytes: number; code: number; byTool: Record<string, number> }>();
    for (const r of rows) {
      const t = tools.get(r.tool) ?? { calls: 0, bytes: 0, perCall: [] };
      t.calls += r.calls;
      t.bytes += r.bytes;
      t.perCall.push(r.bytes / Math.max(1, r.calls));
      tools.set(r.tool, t);
      if (!r.task) continue;
      const k = tasks.get(r.task) ?? { agents: new Set<string>(), calls: 0, bytes: 0, code: 0, byTool: {} };
      if (CODE_TOOLS.has(r.tool)) k.code += r.bytes;
      k.agents.add(r.agent);
      k.calls += r.calls;
      k.bytes += r.bytes;
      k.byTool[r.tool] = (k.byTool[r.tool] ?? 0) + r.bytes;
      tasks.set(r.task, k);
    }
    const tok = (b: number) => Math.round(b / BYTES_PER_TOKEN);
    const taskList = [...tasks.entries()].map(([task, k]) => ({ task, agents: k.agents.size, calls: k.calls, bytes: k.bytes, tokens: tok(k.bytes), codeTokens: tok(k.code), byTool: k.byTool })).sort((x, y) => y.bytes - x.bytes);
    return {
      since,
      bytesPerToken: BYTES_PER_TOKEN,
      tasks: taskList.length,
      medianTokensPerTask: tok(median(taskList.map((t) => t.bytes))),
      medianCodeTokensPerTask: median(taskList.map((t) => t.codeTokens)),
      codeTokens: tok([...tools.entries()].filter(([t]) => CODE_TOOLS.has(t)).reduce((n, [, t]) => n + t.bytes, 0)),
      byTool: [...tools.entries()].map(([tool, t]) => ({ tool, calls: t.calls, bytes: t.bytes, tokens: tok(t.bytes), tokensPerCall: tok(t.bytes / Math.max(1, t.calls)) })).sort((x, y) => y.bytes - x.bytes),
      perTask: taskList,
    };
  }
}

export function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
