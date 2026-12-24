#!/usr/bin/env python3
"""Move one banner section of ProjectCoordinator's methods out as plain functions
taking the coordinator as `co` (see docs/coordinator-modules.md). Usage:
  move-section.py src/coordinator.ts "<start banner text>" "<next banner text>|@method" <module>
Rewrites src/coordinator.ts in place (calls become `fn(this, ...)`), writes the
converted functions to /tmp/coordinator-split/<module>.body.ts, and prints the
class members they use: list those in src/coordinator/context.ts and drop their
`private`. Then imports.py works out the module's import lines."""
import os, re, sys, json
os.makedirs("/tmp/coordinator-split", exist_ok=True)

src_path, start_mark, end_mark, mod = sys.argv[1:5]
lines = open(src_path).read().split("\n")
start = next(i for i, l in enumerate(lines) if l.startswith("  // ── " + start_mark))
# The end is the next banner, or "@name" for the first method called name after
# the start (when a section runs into code that stays, such as state()).
def is_end(l):
    if end_mark.startswith("@"):
        return re.match(r"^  (?:private |public )?(?:async )?" + re.escape(end_mark[1:]) + r"\(", l)
    return l.startswith("  // ── " + end_mark)
end = next(i for i, l in enumerate(lines) if i > start and is_end(l))
# Keep the doc comment of the method the section stops at.
while end_mark.startswith("@") and lines[end - 1].strip().startswith(("/**", "*", "*/", "//")) and not lines[end - 1].startswith("  // ──"):
    end -= 1
block = lines[start:end]

# Getters stay on the class (callers read them as properties): pull them, with
# their doc comments, out of the block and keep them under the section banner.
kept, rest_block, i = [], [], 0
get_re = re.compile(r"^  (?:private |public )?get \w+\(")
while i < len(block):
    if get_re.match(block[i]):
        doc = []
        while rest_block and rest_block[-1].strip().startswith(("/**", "*", "*/")):
            doc.insert(0, rest_block.pop())
        kept += doc
        depth = 0
        while True:
            depth += block[i].count("{") - block[i].count("}")
            kept.append(block[i]); i += 1
            if depth <= 0: break
        kept.append("")
        continue
    rest_block.append(block[i]); i += 1
block = rest_block

meth_re = re.compile(r"^  (?:private |public |protected )?(async )?(\*)?([A-Za-z_]\w*)(<[^(]*>)?\((\)?)")
names = []
for l in block:
    m = meth_re.match(l)
    if m and not l.startswith("   "):
        names.append(m.group(3))
names_set = set(names)

# Convert the block.
out = []
for l in block:
    m = meth_re.match(l)
    if m and not l.startswith("   "):
        asy, star, name, gen, closed = m.groups()
        rest = l[m.end():]

        if closed:
            l = f"export {asy or ''}function{star or ''} {name}{gen or ''}(co: Coord){rest}"
        elif rest.strip() == "":
            # multi-line parameter list
            l = f"export {asy or ''}function{star or ''} {name}{gen or ''}(co: Coord,"
        else:
            l = f"export {asy or ''}function{star or ''} {name}{gen or ''}(co: Coord, {rest}"
        out.append(l)
        continue
    if l.startswith("  "):
        l = l[2:]
    out.append(l)
body = "\n".join(out)

def call_rewrite(text, recv):
    # this.name( -> name(recv, ; this.name() -> name(recv)
    def sub(m):
        name, closed = m.group(1), m.group(2)
        return f"{name}({recv})" if closed else f"{name}({recv}, "
    pat = re.compile(r"\bthis\.(" + "|".join(sorted(names_set, key=len, reverse=True)) + r")\((\))?")
    return pat.sub(sub, text)

body = call_rewrite(body, "co")
# Leftover references to moved methods that aren't calls.
left = re.findall(r"\bthis\.(" + "|".join(names_set) + r")\b", body)
if left:
    print("WARN uncalled refs in module:", set(left), file=sys.stderr)
body = re.sub(r'ProjectCoordinator\["(' + "|".join(names_set) + r')"\]', r"typeof \1", body)
used = sorted(set(re.findall(r"\bthis\.([A-Za-z_]\w*)", body)))
body = re.sub(r"\bthis\.", "co.", body)

# Rewrite the rest of coordinator.ts.
rest_lines = lines[:start] + ([lines[start]] + kept if kept else []) + lines[end:]
rest = "\n".join(rest_lines)
rest = call_rewrite(rest, "this")
rest = re.sub(r'ProjectCoordinator\["(' + "|".join(names_set) + r')"\]', r"typeof \1", rest)
left = re.findall(r"\bthis\.(" + "|".join(names_set) + r")\b", rest)
if left:
    print("WARN uncalled refs in coordinator:", set(left), file=sys.stderr)

json.dump({"names": names, "used": used}, open(f"/tmp/coordinator-split/{mod}.json", "w"))
open(f"/tmp/coordinator-split/{mod}.body.ts", "w").write(body)
open(src_path, "w").write(rest)
print("moved", len(names), "functions; class members used:", " ".join(used))
