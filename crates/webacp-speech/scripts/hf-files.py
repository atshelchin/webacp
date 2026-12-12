#!/usr/bin/env python3
"""Print catalog `files` entries for files of a Hugging Face model repo,
pinned to its current commit, with size and sha256.

    scripts/hf-files.py <repo>[@<commit>] <path-in-repo>[=<path-in-model-folder>] ...

LFS files take their sha256 from the API; other files are downloaded and
hashed. Used to fill catalog.json (docs/DESIGN.md §18.3).
"""
import hashlib, json, sys, urllib.request

repo, _, pin = sys.argv[1].partition("@")
wanted = sys.argv[2:]
def get(url):
    with urllib.request.urlopen(url, timeout=120) as r:
        return r.read()
api = f"https://huggingface.co/api/models/{repo}" + (f"/revision/{pin}" if pin else "")
info = json.loads(get(f"{api}?blobs=true"))
rev = info["sha"]
tree = {s["rfilename"]: s for s in info["siblings"]}
out = []
for w in wanted:
    src, _, dst = w.partition("=")
    s = tree.get(src)
    if s is None:
        sys.exit(f"{repo}: no {src}")
    url = f"https://huggingface.co/{repo}/resolve/{rev}/{src}"
    lfs = s.get("lfs")
    if lfs:
        sha, size = lfs["sha256"], lfs["size"]
    else:
        body = get(url)
        sha, size = hashlib.sha256(body).hexdigest(), len(body)
    out.append({"path": dst or src.split("/")[-1], "url": url, "size": size, "sha256": sha})
print(json.dumps(out, indent=2))
