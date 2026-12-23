#!/usr/bin/env python3
"""Move one banner section of ProjectCoordinator's methods out as plain functions
taking the coordinator as `co` (see docs/coordinator-modules.md). Usage:
  move-section.py src/coordinator.ts "<start banner text>" "<next banner text>" <module>
Rewrites src/coordinator.ts in place (calls become `fn(this, ...)`), writes the
converted functions to /tmp/coordinator-split/<module>.body.ts, and prints the
class members they use: list those in src/coordinator/context.ts and drop their
`private`. Then imports.py works out the module's import lines."""
import os, re, sys, json
os.makedirs("/tmp/coordinator-split", exist_ok=True)

src_path, start_mark, end_mark, mod = sys.argv[1:5]
lines = open(src_path).read().split("\n")
start = next(i for i, l in enumerate(lines) if l.startswith("  // ── " + start_mark))
end = next(i for i, l in enumerate(lines) if i > start and l.startswith("  // ── " + end_mark))
block = lines[start:end]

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
rest_lines = lines[:start] + lines[end:]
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
