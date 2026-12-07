#!/usr/bin/env python3
"""Fails if docker-compose.image.yml and docker-compose.yml drift apart.

The two files must give an operator the same behaviour: every key of the `mesh` service except `build` and `image` must be
identical (read_only, tmpfs, cap_drop, security_opt, ports, environment, env_file, volumes, restart ...), and so must the
top-level `volumes`. A few security-relevant facts are also asserted directly, so a change made to BOTH files cannot weaken them silently.
Usage: python3 test/compose-drift.py   (run from server/; needs PyYAML)
"""
import os
import sys

import yaml

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.dirname(here)
IGNORED = {"build", "image"}


def load(name):
    with open(os.path.join(root, name), encoding="utf-8") as f:
        return yaml.safe_load(f)


def norm(v):
    # Order of list entries (ports, tmpfs, security_opt, cap_drop) is not significant.
    if isinstance(v, list):
        return sorted((norm(x) for x in v), key=repr)
    if isinstance(v, dict):
        return {k: norm(x) for k, x in v.items()}
    return v


errors = []
build, image = load("docker-compose.yml"), load("docker-compose.image.yml")
a, b = build["services"]["mesh"], image["services"]["mesh"]
for key in sorted((set(a) | set(b)) - IGNORED):
    if norm(a.get(key)) != norm(b.get(key)):
        errors.append("service mesh: '%s' differs\n    docker-compose.yml:       %r\n    docker-compose.image.yml: %r" % (key, a.get(key), b.get(key)))
if set(build["services"]) != set(image["services"]):
    errors.append("the two files define different services")
if norm(build.get("volumes")) != norm(image.get("volumes")):
    errors.append("top-level volumes differ")

for label, svc in (("docker-compose.yml", a), ("docker-compose.image.yml", b)):
    if svc.get("read_only") is not True:
        errors.append(label + ": read_only must be true")
    if [str(x).upper() for x in svc.get("cap_drop", [])] != ["ALL"]:
        errors.append(label + ": cap_drop must be [ALL]")
    if "no-new-privileges:true" not in svc.get("security_opt", []):
        errors.append(label + ": security_opt must contain no-new-privileges:true")
    ports = [str(p) for p in svc.get("ports", [])]
    if not ports or not all(p.startswith("127.0.0.1:") for p in ports):
        errors.append(label + ": every published port must be bound to 127.0.0.1, got %r" % (ports,))
    if "127.0.0.1:4440:4440" not in ports or "127.0.0.1:4430:4430" not in ports:
        errors.append(label + ": ports 4430 and 4440 must both be published on 127.0.0.1")
    env = svc.get("environment", {})
    for k in ("RIVET_PROVISIONER_BIND", "RIVET_PROVISIONER_ALLOW"):
        if k not in env:
            errors.append(label + ": environment must set " + k)

if errors:
    print("compose drift check FAILED:")
    for e in errors:
        print("  - " + e)
    sys.exit(1)
print("compose drift check passed")
