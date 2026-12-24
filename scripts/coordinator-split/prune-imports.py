#!/usr/bin/env python3
"""Drop names from src/coordinator.ts's imports that nothing in it uses any more
(after a move-section.py run). Usage: prune-imports.py src/coordinator.ts"""
import re, sys
p = sys.argv[1]
t = open(p).read()
code = re.sub(r"^import .*$", "", t, flags=re.M)
def keep(n):
    local = n.replace("type ", "").split(" as ")[-1].strip()
    return re.search(r"\b" + re.escape(local) + r"\b", code)
def fix(m):
    alltype, names, path = m.groups()
    kept = [n.strip() for n in names.split(",") if n.strip() and keep(n.strip())]
    if not kept:
        return ""
    return f'import {alltype or ""}{{ {", ".join(kept)} }} from "{path}";'
t = re.sub(r'^import (type )?\{([^}]*)\} from "([^"]+)";', fix, t, flags=re.M)
t = re.sub(r"\n\n(?=import )", "\n", t)
open(p, "w").write(t)
