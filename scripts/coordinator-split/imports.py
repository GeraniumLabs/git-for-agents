#!/usr/bin/env python3
"""Work out the imports a moved module needs. Usage: imports.py <coordinator.ts> <mod>
Prints import lines, and the coordinator-local top-level names it needs (to move to shared.ts)."""
import re, sys
src, mod = sys.argv[1:3]
text = open(src).read()
body = open(f"/tmp/coordinator-split/{mod}.body.ts").read()
# drop strings/comments roughly for identifier use
code = re.sub(r"//.*", "", body)
idents = set(re.findall(r"\b[A-Za-z_$][\w$]*\b", code))

imports = {}
for m in re.finditer(r'^import (type )?\{([^}]*)\} from "([^"]+)";', text, re.M):
    alltype, names, path = m.groups()
    for n in names.split(","):
        n = n.strip()
        if not n: continue
        is_type = bool(alltype) or n.startswith("type ")
        n = n.replace("type ", "").strip()
        local = n.split(" as ")[-1].strip()
        imports[local] = (path, n, is_type)
for m in re.finditer(r'^import \{ ?DurableObject', text, re.M):
    pass

head = text[: text.index("export class ProjectCoordinator")]
locals_ = {}
for m in re.finditer(r"^(export )?(?:const|function|async function|class|interface|type) ([A-Za-z_]\w*)", head, re.M):
    locals_[m.group(2)] = bool(m.group(1))

by_path = {}
for i in sorted(idents):
    if i in imports:
        path, orig, is_type = imports[i]
        p = path if not path.startswith("./") else "../" + path[2:]
        by_path.setdefault(p, []).append(("type " if is_type else "") + orig)
for p, ns in sorted(by_path.items()):
    print(f'import {{ {", ".join(ns)} }} from "{p}";')
need_local = [i for i in sorted(idents) if i in locals_]
print("LOCAL", " ".join(f"{n}{'(exported)' if locals_[n] else ''}" for n in need_local))
