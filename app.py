"""Hangar — local-first 3D asset manager.

Run as a desktop app:   python desktop.py
Run as a local web app: python app.py  (opens in your browser)
"""

import base64
import hashlib
import json
import mimetypes
import os
import platform
import re
import shutil
import subprocess
import sys
import threading
import time
import webbrowser
from pathlib import Path
import zipfile

from flask import Flask, jsonify, request, send_file, send_from_directory

import store
import scanner
import thumbs

__version__ = "0.15.93"

HOST = "127.0.0.1"
PORT = int(os.environ.get("HANGAR_PORT", "7575"))
BLENDER_QUEUE = store.DATA_DIR / "blender_queue.jsonl"


def _accessible(path):
    """os.path.exists that also copes with Windows paths longer than 260 chars.

    The plain call reports such a path as missing even when the drive is mounted
    (a deeply-nested asset pack easily exceeds MAX_PATH), which made the drawer
    wrongly flag files as inaccessible and skip loading their .blend panel. The
    \\?\ extended-length prefix lifts that limit."""
    if not path:
        return False
    if os.path.exists(path):
        return True
    if os.name == "nt":
        try:
            # thumbs._fs builds the correct extended-length form, including the
            # \\?\UNC\ prefix for network shares (plain \\?\ is wrong for UNC).
            return os.path.exists(thumbs._fs(path))
        except OSError:
            pass
    return False

# How many Blender renders to run at once for the Regenerate-previews pass. Each
# render is its own Blender process (CPU/RAM bound), so default to a few, capped,
# and overridable via HANGAR_RENDER_WORKERS for beefier or leaner machines.
RENDER_WORKERS = max(1, min(4, (os.cpu_count() or 2) - 1))
try:
    RENDER_WORKERS = max(1, int(os.environ.get("HANGAR_RENDER_WORKERS", RENDER_WORKERS)))
except ValueError:
    pass

# When frozen by PyInstaller the static files live under sys._MEIPASS.
BASE_DIR = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
STATIC_DIR = os.path.join(BASE_DIR, "static")
# Ensure the web-app manifest is served with a sensible type (Python's mimetypes
# doesn't know .webmanifest by default), so Edge/Chrome honour it for the icon.
mimetypes.add_type("application/manifest+json", ".webmanifest")

app = Flask(__name__, static_folder=STATIC_DIR, static_url_path="")
store.init_db()
# One-time sweep per start: drop asset rows no library covers any more (ghosts
# from a removed drive-root library or a root that changed drive letter/path).
_orphans = store.purge_orphan_assets()
if _orphans:
    print(f"[Hangar] removed {_orphans} indexed assets no library folder covers")

# ---- request-origin guard --------------------------------------------------
# The API can move/delete real files, so a drive-by webpage must never reach
# it. Even on a 127.0.0.1 bind two browser-side attacks get through: DNS
# rebinding (foreign Host header) and CSRF (a foreign page's fetch() carries
# its own Origin header). Reject both before any handler runs. Non-browser
# clients (farm worker, curl) send no Origin and pass on the Host check alone;
# /api/farm/* is exempt when FARM_TOKEN is set — remote workers may arrive via
# tunnels with a different Host, and those handlers verify the token instead.
_LOCAL_HOSTNAMES = {"127.0.0.1", "localhost", "::1"}


def _netloc_hostname(netloc):
    if netloc.startswith("["):  # [::1]:7575
        return netloc.partition("]")[0].lstrip("[")
    return netloc.partition(":")[0].lower()


@app.before_request
def _reject_foreign_requests():
    if request.path.startswith("/api/farm/") and FARM_TOKEN:
        return None
    if _netloc_hostname(request.host or "") not in _LOCAL_HOSTNAMES:
        return jsonify({"ok": False, "error": "Forbidden: unexpected Host header."}), 403
    origin = request.headers.get("Origin")
    if origin:
        from urllib.parse import urlsplit
        if _netloc_hostname(urlsplit(origin).netloc) not in _LOCAL_HOSTNAMES:
            return jsonify({"ok": False, "error": "Forbidden: cross-origin request."}), 403
    return None


# ---- background scan state ------------------------------------------------
SCAN = {"running": False, "scanned": 0, "total": 0,
        "current": "", "library": "", "indexed": 0, "unavailable": [],
        "finished_at": 0}
SCAN_LOCK = threading.Lock()


def _run_scan(libs):
    """libs: list of (path, name). Runs in a daemon thread."""
    with SCAN_LOCK:
        SCAN.update(running=True, scanned=0, total=0, current="",
                    library="", indexed=0, unavailable=[])
    total = 0
    library_paths = [path for path, _name in libs]
    for path, _ in libs:
        try:
            total += scanner.count_files(path, exclude_roots=library_paths)
        except Exception:
            pass
    with SCAN_LOCK:
        SCAN["total"] = total
    counter = {"n": 0}

    def on_file(full):
        counter["n"] += 1
        with SCAN_LOCK:
            SCAN["scanned"] = counter["n"]
            SCAN["current"] = full

    indexed = 0
    unavailable = []
    for path, name in libs:
        with SCAN_LOCK:
            SCAN["library"] = name
        try:
            n = scanner.scan_library(path, on_file=on_file, exclude_roots=library_paths)
            if n is None:
                unavailable.append(name)  # folder unreachable — assets kept, not wiped
            else:
                indexed += n
        except Exception as e:
            print(f"[Hangar] scan error in {path}: {e}")
    with SCAN_LOCK:
        SCAN.update(running=False, indexed=indexed, current="",
                    unavailable=unavailable, finished_at=time.time())
    # Pre-bake thumbnails in the background so the first browse is instant
    # (the Connecter trick — generate once up front, not lazily on scroll).
    _start_warm()
    _start_meta_index()   # index .blend asset metadata for search


def _start_scan(libs):
    with SCAN_LOCK:
        if SCAN["running"]:
            return False
    threading.Thread(target=_run_scan, args=(libs,), daemon=True).start()
    return True


def _start_startup_scan():
    """Refresh the index on launch so files added while Hangar was closed appear."""
    if os.environ.get("HANGAR_STARTUP_SCAN", "").strip().lower() in ("0", "false", "no", "off"):
        return False
    libs = [(l["path"], l["name"]) for l in store.list_libraries()]
    if not libs:
        return False
    return _start_scan(libs)


# ---- background thumbnail warming -----------------------------------------
# After a scan, walk every asset and generate its thumbnail ahead of time so
# the grid reads cached JPEGs off disk instead of rendering during a scroll.
# Cheap previews (images, embedded .blend/glTF thumbnails) run first; the slow
# Blender renders for formats with no embedded preview run last, one at a time,
# yielding between each so they never starve the UI or swarm like a passive
# scroll-render would.
WARM = {"running": False, "done": 0, "total": 0, "rendered": 0, "failed": 0,
        "current": "", "blender": False, "last_error": "", "by_ext": {},
        "finished_at": 0, "known_failed": 0, "offline": 0}
WARM_LOCK = threading.Lock()
WARM_GEN = 0  # bumped on each new scan so an in-flight warm pass bows out


WARM_PENDING = set()


def _run_warm(generation, selection=None):
    try:
        all_targets = store.iter_thumb_targets() if selection is None else selection
    except Exception as e:
        print(f"[Hangar] warm: could not list assets: {e}")
        with WARM_LOCK:
            WARM.update(running=False, finished_at=time.time())
        return
    targets = []
    known_failed = 0
    offline = 0
    # A whole disconnected drive means thousands of doomed attempts — check each
    # library root once and skip everything under a dead one without a per-file
    # stat storm.
    dead_roots = tuple(
        lib["path"].rstrip("/\\") + os.sep for lib in store.list_libraries()
        if not lib["available"])
    for asset in all_targets:
        if generation != WARM_GEN:
            return
        try:
            if thumbs.has_cached_thumb(asset):
                continue
            # Its drive/folder isn't connected right now — an attempt would just
            # fail (and read as "generating previews" for files that aren't
            # there). Skip until the folder is back.
            if dead_roots and asset["path"].startswith(dead_roots):
                offline += 1
                continue
            if not os.path.exists(thumbs._fs(asset["path"])):
                offline += 1
                continue
            # Generation already failed for this exact file state (same path +
            # mtime) — don't burn another pass on it. It retries when the file
            # changes, on an explicit re-bake, or (for Blender-missing failures)
            # as soon as a Blender is available.
            if selection is None and thumbs.get_thumb_failure(asset):
                known_failed += 1
                continue
            targets.append(asset)
        except Exception:
            targets.append(asset)
    blender_ok = thumbs.blender_available()
    with WARM_LOCK:
        if generation != WARM_GEN:
            return
        WARM_PENDING.update(a["id"] for a in targets)
        WARM.update(running=True, done=0, total=len(targets), rendered=0,
                    failed=0, current="", blender=blender_ok, last_error="",
                    by_ext={}, finished_at=0, known_failed=known_failed,
                    offline=offline)
    done = rendered = failed = 0
    last_error = ""
    # Per-extension outcome tally so diagnostics can show exactly what happened
    # to e.g. every .usd: how many ended up with a preview vs none, and how.
    by_ext = {}

    def tally(ext, key):
        s = by_ext.setdefault(ext, {"n": 0, "thumb": 0, "render": 0, "fail": 0})
        s["n"] += 1
        if key:
            s[key] += 1

    for asset in targets:
        if generation != WARM_GEN:        # a newer scan started — let it take over
            break
        done += 1
        ext = asset["ext"]
        try:
            with WARM_LOCK:
                WARM.update(done=done - 1, current=asset["path"],
                            last_error=last_error, by_ext=dict(by_ext))
            if thumbs.has_cached_thumb(asset):
                tally(ext, "thumb")
            elif thumbs.get_or_make(asset) is not None:
                tally(ext, "thumb")
            elif asset["kind"] == "model" and asset["ext"] in thumbs.BLENDER_RENDER_EXTS:
                # No embedded/sibling/trimesh preview (USD, FBX, Alembic…) — fall
                # back to a real Blender render, but only here in the background,
                # throttled, so the slow path never swarms.
                if not blender_ok:
                    failed += 1; tally(ext, "fail")
                    last_error = ("Blender not found — install it or set its path "
                                  "in Hangar to preview USD/FBX/Alembic models.")
                    thumbs.record_thumb_failure(asset, last_error, no_blender=True)
                elif thumbs.render_model_preview(asset):
                    rendered += 1; tally(ext, "render")
                else:
                    failed += 1; tally(ext, "fail")
                    last_error = (thumbs.LAST_RENDER_ERROR
                                  or "Render produced no image") + f"  [{asset['path']}]"
                    print(f"[Hangar] warm render failed: {asset['path']} — "
                          f"{thumbs.LAST_RENDER_ERROR}")
                time.sleep(0.15)          # keep the render pass low-priority
            else:
                failed += 1
                tally(ext, "fail")        # no preview path for this kind/ext
                thumbs.record_thumb_failure(
                    asset, "No preview could be generated for this file.")
        except Exception as e:
            failed += 1; tally(ext, "fail")
            last_error = f"{e}  [{asset.get('path', '?')}]"
            print(f"[Hangar] warm error on {asset.get('path', '?')}: {e}")
        with WARM_LOCK:
            if generation != WARM_GEN:
                return
            WARM_PENDING.discard(asset["id"])
            WARM.update(done=done, rendered=rendered, failed=failed,
                        current=asset["path"], last_error=last_error,
                        by_ext=dict(by_ext))
    with WARM_LOCK:
        if generation != WARM_GEN:
            return
        WARM.update(running=False, current="", last_error=last_error,
                    by_ext=dict(by_ext), finished_at=time.time())


def _start_warm(selection=None):
    global WARM_GEN
    # Flip running on synchronously so a status poll fired right after a scan
    # finishes can't slip through the gap before the thread sets it.
    with WARM_LOCK:
        if selection is not None and WARM["running"]:
            return False
        WARM_GEN += 1
        generation = WARM_GEN
        WARM_PENDING.clear()
        WARM["running"] = True
    threading.Thread(target=_run_warm, args=(generation, selection), daemon=True).start()
    return True


@app.route("/api/libraries/<int:library_id>/previews", methods=["GET", "POST"])
def library_previews(library_id):
    libs = store.list_libraries()
    library = next((lib for lib in libs if lib["id"] == library_id), None)
    if library is None:
        return jsonify(error="Library no longer exists"), 404
    roots = sorted(((os.path.normcase(lib["path"]).rstrip(os.sep) + os.sep, lib["id"])
                    for lib in libs), key=lambda pair: -len(pair[0]))
    with WARM_LOCK:
        pending, current, busy = WARM_PENDING.copy(), WARM["current"], WARM["running"]
    counts, missing, targets = {}, [], []
    selected_ext = request.args.get("ext", "")
    for a in store.iter_thumb_targets(include_sidecars=True):
        path = os.path.normcase(a["path"])
        if next((i for root, i in roots if path.startswith(root)), None) != library_id:
            continue
        ext = a["ext"]
        group = counts.setdefault(ext, dict(total=0, ready=0, queued=0, failed=0))
        group["total"] += 1
        if thumbs.has_cached_thumb(a):
            group["ready"] += 1
            continue
        state = "Missing"
        if a["id"] in pending:
            group["queued"] += 1
            state = "Generating" if a["path"] == current else "Queued"
        elif thumbs.get_thumb_failure(a):
            group["failed"] += 1
            state = "Failed"
        if not selected_ext or ext == selected_ext:
            missing.append(dict(id=a["id"], path=a["path"], state=state))
            targets.append(a)
    if request.method == "POST":
        if not library["available"]:
            return jsonify(error="Reconnect this library first"), 409
        if targets and not _start_warm(targets):
            return jsonify(error="A preview pass is already running"), 409
        return jsonify(ok=True)
    return jsonify(groups=counts, missing=missing, busy=busy, online=library["available"],
                   current=next((a["path"] for a in missing if a["state"] == "Generating"), ""))


# ---- duplicate detection ---------------------------------------------------
# The Duplicates view groups files that are byte-identical, not merely
# same-named. Opening the view kicks this pass: hash (BLAKE2b) every file whose
# size collides with another file's — a unique size can't be an exact duplicate,
# so most of the library is never read — and cache the hash in the DB keyed to
# size+mtime, making every later pass nearly free.
DUP = {"running": False, "done": 0, "total": 0, "current": "", "finished_at": 0}
DUP_LOCK = threading.Lock()
DUP_GEN = 0  # bumped per scan so a stale in-flight pass bows out


def _hash_file(path):
    h = hashlib.blake2b(digest_size=20)
    with open(thumbs._fs(path), "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _run_dup_hash(generation):
    try:
        targets = store.iter_dup_hash_targets()
    except Exception as e:
        print(f"[Hangar] duplicates: could not list assets: {e}")
        targets = []
    with DUP_LOCK:
        DUP.update(total=len(targets), done=0)
    done = 0
    for t in targets:
        if generation != DUP_GEN:
            return
        try:
            store.set_content_hash(t["id"], _hash_file(t["path"]), t["sig"])
        except Exception as e:
            # Unreadable right now (locked/offline) — record the attempt so the
            # pass isn't retried until the file's size/mtime changes.
            print(f"[Hangar] duplicates: hash failed for {t['path']}: {e}")
            try:
                store.set_content_hash(t["id"], "", t["sig"])
            except Exception:
                pass
        done += 1
        with DUP_LOCK:
            DUP.update(done=done, current=t["path"])
    with DUP_LOCK:
        DUP.update(running=False, current="", finished_at=time.time())


@app.post("/api/duplicates/scan")
def duplicates_scan():
    """Start (or report on) the content-hash pass backing the Duplicates view."""
    global DUP_GEN
    with DUP_LOCK:
        if not DUP["running"]:
            DUP_GEN += 1
            DUP.update(running=True, done=0, total=0, current="")
            threading.Thread(target=_run_dup_hash, args=(DUP_GEN,),
                             daemon=True).start()
        return jsonify(dict(DUP))


@app.get("/api/duplicates/status")
def duplicates_status():
    with DUP_LOCK:
        return jsonify(dict(DUP))


# ---- .blend health check ----------------------------------------------------
# Walks every indexed .blend's file-block structure (pure Python, no Blender)
# and flags files that are truncated / missing their DNA block — the damage an
# interrupted save leaves behind, which Blender refuses to open. Each damaged
# file also reports whether a .blend1 backup sits next to it for restore.
HEALTH = {"running": False, "done": 0, "total": 0, "current": "",
          "corrupt": [], "finished_at": 0}
HEALTH_LOCK = threading.Lock()
HEALTH_GEN = 0


def _run_blend_health(generation):
    try:
        targets = store.list_blend_assets()
    except Exception as e:
        print(f"[Hangar] health: could not list assets: {e}")
        targets = []
    with HEALTH_LOCK:
        HEALTH.update(total=len(targets), done=0, corrupt=[])
    done = 0
    corrupt = []
    for t in targets:
        if generation != HEALTH_GEN:
            return
        try:
            ok, err = thumbs.verify_blend(t["path"])
        except Exception as e:
            ok, err = False, f"Check failed: {e}"
        if not ok:
            corrupt.append({
                "id": t["id"], "path": t["path"], "error": err,
                "has_backup": os.path.exists(
                    thumbs._fs(thumbs.blend_backup_path(t["path"]))),
            })
        try:
            store.set_blend_corrupt(t["id"], not ok)
        except Exception:
            pass
        done += 1
        with HEALTH_LOCK:
            HEALTH.update(done=done, current=t["path"], corrupt=list(corrupt))
    with HEALTH_LOCK:
        HEALTH.update(running=False, current="", corrupt=list(corrupt),
                      finished_at=time.time())


@app.post("/api/blend-health/scan")
def blend_health_scan():
    global HEALTH_GEN
    with HEALTH_LOCK:
        if not HEALTH["running"]:
            HEALTH_GEN += 1
            HEALTH.update(running=True, done=0, total=0, corrupt=[], current="")
            threading.Thread(target=_run_blend_health, args=(HEALTH_GEN,),
                             daemon=True).start()
        return jsonify(dict(HEALTH))


@app.get("/api/blend-health/status")
def blend_health_status():
    with HEALTH_LOCK:
        return jsonify(dict(HEALTH))


def _mark_blend_fixed(asset_id, path):
    """Post-fix bookkeeping shared by restore/repair: re-stat the file, clear
    the corrupt flag, drop it from the live health result list."""
    store.refresh_asset_file(asset_id, path)
    store.set_blend_corrupt(asset_id, False)
    with HEALTH_LOCK:
        HEALTH["corrupt"] = [c for c in HEALTH["corrupt"] if c["id"] != asset_id]


def _restore_blend_from_backup(asset):
    """Replace a damaged .blend with its verified .blend1 sibling. The damaged
    file is kept as .blend.corrupt; .blend1 stays put (copy, not move).
    Returns {"ok", "error"}."""
    path = asset["path"]
    backup = thumbs.blend_backup_path(path)
    if not os.path.exists(thumbs._fs(backup)):
        return {"ok": False, "error": "No .blend1 backup exists next to this file."}
    ok, err = thumbs.verify_blend(backup)
    if not ok:
        return {"ok": False,
                "error": f"The .blend1 backup is damaged too ({err}) — "
                         f"restore from your asset pack instead."}
    try:
        if os.path.exists(thumbs._fs(path)):
            os.replace(thumbs._fs(path), thumbs._fs(path + ".corrupt"))
        shutil.copy2(thumbs._fs(backup), thumbs._fs(path))
    except OSError as e:
        return {"ok": False, "error": f"Restore failed: {e}"}
    ok, err = thumbs.verify_blend(path)
    if not ok:
        return {"ok": False, "error": f"Restored copy still fails: {err}"}
    _mark_blend_fixed(asset["id"], path)
    return {"ok": True, "error": ""}


# When a rebuild cut at a clean ID boundary still crashes Blender on load,
# back off by whole ID groups: drop one more, then a few, then many. Content
# (objects/meshes) sits in the last ID groups, so small steps come first.
REPAIR_DROPS = (0, 1, 2, 4, 8, 16, 32, 64)


def _repair_blend_asset(asset):
    """Rebuild a truncated .blend (trim + DNA graft from a same-version donor),
    prove the result opens in Blender, then swap it in, keeping the damaged
    file as .blend.corrupt. Backs off to partial salvage when the full rebuild
    crashes Blender. Returns {"ok", "error", "method", "objects",
    "lost_bytes", "donor", "salvaged"}."""
    path = asset["path"]
    donors = store.donor_blend_candidates(path)
    result = err = None
    tried_blocks = set()   # a drop that lands on the same block count is a no-op
    for drop in REPAIR_DROPS:
        result = thumbs.repair_blend(path, donors, drop_ids=drop)
        if not result.get("ok"):
            if drop == 0:
                # First rebuild failed structurally (no donor / nothing
                # salvageable) — dropping groups can't fix that.
                return {"ok": False, "error": result.get("error", "Repair failed.")}
            break              # ran out of groups to drop — stop the ladder
        if result["blocks"] in tried_blocks:
            try:
                os.unlink(thumbs._fs(result["out_path"]))
            except OSError:
                pass
            continue
        tried_blocks.add(result["blocks"])
        out = result["out_path"]
        loaded, err, n_objects = thumbs.blender_load_test(out)
        if loaded:
            try:
                os.replace(thumbs._fs(path), thumbs._fs(path + ".corrupt"))
                os.replace(thumbs._fs(out), thumbs._fs(path))
            except OSError as e:
                return {"ok": False, "error": f"Couldn't swap the repaired file in: {e}"}
            _mark_blend_fixed(asset["id"], path)
            return {"ok": True, "error": "", "method": result["method"],
                    "objects": n_objects, "lost_bytes": result["lost_bytes"],
                    "salvaged": result.get("salvaged"), "dropped_ids": drop,
                    "donor": os.path.basename(result.get("donor") or "")}
        try:
            os.unlink(thumbs._fs(out))
        except OSError:
            pass
    return {"ok": False, "error":
            f"Rebuilt the file, but no version of it loads in Blender — even "
            f"after dropping the damaged tail datablocks ({err or 'crash on load'}). "
            f"Restore it from your asset pack."}


@app.post("/api/assets/<int:asset_id>/restore-backup")
def restore_blend_backup(asset_id):
    asset = store.get_asset(asset_id)
    if not asset or asset["ext"] != ".blend":
        return jsonify({"error": "Asset not found or not a .blend."}), 404
    r = _restore_blend_from_backup(asset)
    r["verified"] = r["ok"]
    return jsonify(r)


@app.post("/api/assets/<int:asset_id>/repair")
def repair_asset(asset_id):
    asset = store.get_asset(asset_id)
    if not asset or asset["ext"] != ".blend":
        return jsonify({"error": "Asset not found or not a .blend."}), 404
    return jsonify(_repair_blend_asset(asset))


# ---- batch: fix every damaged .blend in one go ------------------------------
# Per file, in order of fidelity: restore the verified .blend1 backup when one
# exists (a complete previous save), else attempt the truncation repair. Runs
# in the background with live progress; every damaged original is kept on disk
# as .blend.corrupt.
REPAIR = {"running": False, "done": 0, "total": 0, "current": "",
          "restored": 0, "repaired": 0, "failed": 0, "failures": [],
          "finished_at": 0}
REPAIR_LOCK = threading.Lock()
REPAIR_GEN = 0


def _run_repair_all(generation):
    try:
        targets = store.list_corrupt_blends()
    except Exception as e:
        print(f"[Hangar] repair-all: could not list assets: {e}")
        targets = []
    with REPAIR_LOCK:
        REPAIR.update(total=len(targets), done=0)
    done = restored = repaired = failed = 0
    failures = []
    for t in targets:
        if generation != REPAIR_GEN:
            return
        with REPAIR_LOCK:
            REPAIR.update(current=t["path"])
        asset = {"id": t["id"], "path": t["path"], "ext": ".blend"}
        try:
            r = _restore_blend_from_backup(asset)
            if r["ok"]:
                restored += 1
            else:
                r = _repair_blend_asset(asset)
                if r["ok"]:
                    repaired += 1
                else:
                    failed += 1
                    failures.append({"path": t["path"], "error": r["error"]})
        except Exception as e:
            failed += 1
            failures.append({"path": t["path"], "error": str(e)})
        done += 1
        with REPAIR_LOCK:
            REPAIR.update(done=done, restored=restored, repaired=repaired,
                          failed=failed, failures=list(failures))
    with REPAIR_LOCK:
        REPAIR.update(running=False, current="", finished_at=time.time())
    # Persist the outcome: the run can take many minutes and the user may have
    # walked away (or restarted Hangar) — the damaged-files view shows this
    # summary until the next run instead of relying on a transient toast. An
    # empty run (nothing was flagged) doesn't overwrite the last real one.
    if not targets:
        return
    try:
        store.set_setting("last_repair_summary", json.dumps({
            "finished_at": time.time(), "total": len(targets),
            "restored": restored, "repaired": repaired, "failed": failed,
            "failures": failures[:100],
        }))
    except Exception:
        pass


@app.post("/api/blend-health/repair-all")
def blend_repair_all():
    global REPAIR_GEN
    with REPAIR_LOCK:
        if not REPAIR["running"]:
            REPAIR_GEN += 1
            REPAIR.update(running=True, done=0, total=0, current="",
                          restored=0, repaired=0, failed=0, failures=[])
            threading.Thread(target=_run_repair_all, args=(REPAIR_GEN,),
                             daemon=True).start()
        return jsonify(dict(REPAIR))


@app.get("/api/blend-health/repair-status")
def blend_repair_status():
    with REPAIR_LOCK:
        out = dict(REPAIR)
    try:
        raw = store.get_setting("last_repair_summary")
        out["last"] = json.loads(raw) if raw else None
    except Exception:
        out["last"] = None
    return jsonify(out)


# ---- restore from a recovery folder (NAS / rescued-drive copies) ------------
# When a drive lost data but a recovery of it exists elsewhere, this walks the
# recovery folder for .blend files, matches them to the library's damaged /
# missing / previously-rebuilt files by name, verifies each candidate's block
# structure, and swaps verified copies in atomically. It also reconciles the
# two sides: recovered files that exist in several copies, recovered files the
# library never had, and leftover .corrupt siblings — so a messy recovery
# doesn't leave duplicates or strays behind.

# Recycle bins and volume metadata never hold wanted recoveries; recovery-tool
# output dirs (found.000 etc.) *do*, so nothing else is skipped.
RESTORE_SKIP_DIRS = {"$recycle.bin", "system volume information", ".trashes",
                     ".trash", ".trash-1000"}

RESTORE = {"running": False, "phase": "", "source": "", "done": 0, "total": 0,
           "current": "", "indexed": 0, "replaced": 0, "upgraded": 0,
           "recovered": 0, "already_ok": 0, "failed": 0, "failures": [],
           "cleaned": 0, "dup_sources": 0, "extra_sources": 0,
           "finished_at": 0, "cancelled": False}
RESTORE_LOCK = threading.Lock()
RESTORE_GEN = 0


def _index_restore_source(source, generation):
    """Map lowercase basename -> [paths] for every .blend under `source`.
    Returns None if a newer run superseded this one mid-walk."""
    by_name = {}
    n = 0
    for dirpath, dirnames, filenames in os.walk(source):
        if generation != RESTORE_GEN:
            return None
        dirnames[:] = [d for d in dirnames
                       if d.lower() not in RESTORE_SKIP_DIRS]
        for fn in filenames:
            if not fn.lower().endswith(".blend"):
                continue
            by_name.setdefault(fn.lower(), []).append(os.path.join(dirpath, fn))
            n += 1
        with RESTORE_LOCK:
            if generation == RESTORE_GEN:   # don't repaint state after a cancel
                RESTORE.update(indexed=n, current=dirpath)
    return by_name


def _suffix_overlap(a, b):
    """How many trailing path components two paths share (case-insensitive).
    'NAS/recovered/Doors/Barn_02.blend' vs 'E:/Assets/Doors/Barn_02.blend'
    → 2. The recovery copy whose folder structure matches the library's spot
    is the right one when the same filename exists in several places."""
    pa = [p.lower() for p in re.split(r"[\\/]+", a) if p]
    pb = [p.lower() for p in re.split(r"[\\/]+", b) if p]
    n = 0
    while n < min(len(pa), len(pb)) and pa[-1 - n] == pb[-1 - n]:
        n += 1
    return n


def _restore_from_candidates(target_path, cand_paths):
    """Try recovery candidates best-first; the first whose structure verifies
    is copied in atomically. The temp copy sits next to the target and is
    re-verified before the swap — a network read that quietly truncated must
    never replace anything. Returns (outcome, error) where outcome is
    'replaced' / 'already_ok' / 'failed'."""
    tpath = thumbs._fs(target_path)
    ranked = []
    for c in cand_paths:
        try:
            st = os.stat(thumbs._fs(c))
        except OSError:
            continue
        ranked.append((c, st.st_size, st.st_mtime))
    # Best folder-structure match first, then the largest (most content),
    # then the newest.
    ranked.sort(key=lambda t: (-_suffix_overlap(target_path, t[0]),
                               -t[1], -t[2]))
    last_err = "No copy of it was found in the recovery folder."
    for cand, csize, _ in ranked:
        if os.path.normcase(os.path.abspath(thumbs._fs(cand))) == \
           os.path.normcase(os.path.abspath(tpath)):
            continue          # the search was pointed at the library itself
        ok, err = thumbs.verify_blend(cand)
        if not ok:
            last_err = f"Every recovered copy of it is damaged too ({err})"
            continue
        try:
            if os.path.exists(tpath) and os.path.getsize(tpath) == csize:
                cur_ok, _e = thumbs.verify_blend(target_path)
                if cur_ok:
                    return "already_ok", ""   # same size + both healthy
        except OSError:
            pass
        tmp = tpath + ".hangar-restore"
        try:
            os.makedirs(os.path.dirname(tpath), exist_ok=True)
            shutil.copy2(thumbs._fs(cand), tmp)
            ok, err = thumbs.verify_blend(tmp)
            if not ok:
                os.unlink(tmp)
                last_err = (f"The copy from the recovery folder arrived "
                            f"damaged ({err})")
                continue
            os.replace(tmp, tpath)
        except OSError as e:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            last_err = f"Couldn't copy it in: {e}"
            continue
        return "replaced", ""
    return "failed", last_err


def _run_restore_source(generation, source):
    with RESTORE_LOCK:
        RESTORE.update(phase="indexing", source=source)
    by_name = _index_restore_source(source, generation)
    if by_name is None:
        return

    # Damaged and vanished files first; then files an earlier Repair-all
    # rebuilt (their .blend.corrupt sibling marks them) — a rebuild dropped
    # tail datablocks, so a full recovered copy always beats it.
    targets = []
    for t in store.list_restore_targets():
        t["why"] = "missing" if t.get("missing") else "damaged"
        targets.append(t)
    seen = {t["id"] for t in targets}
    for t in store.list_blend_assets():
        if t["id"] not in seen and \
           os.path.exists(thumbs._fs(t["path"] + ".corrupt")):
            t["why"] = "rebuilt"
            targets.append(t)

    with RESTORE_LOCK:
        RESTORE.update(phase="restoring", total=len(targets), done=0)
    done = replaced = upgraded = recovered = already_ok = failed = cleaned = 0
    failures = []
    for t in targets:
        if generation != RESTORE_GEN:
            return
        path = t["path"]
        with RESTORE_LOCK:
            RESTORE.update(current=path)
        try:
            cands = by_name.get(os.path.basename(path).lower(), [])
            outcome, err = _restore_from_candidates(path, cands)
        except Exception as e:
            outcome, err = "failed", f"Restore failed: {e}"
        if outcome == "failed":
            if t["why"] == "rebuilt":
                # Still a working rebuild — finding no better copy isn't a
                # failure worth alarming anyone about.
                pass
            else:
                failed += 1
                failures.append({"path": path, "error": err})
        else:
            if outcome == "replaced":
                if t["why"] == "missing":
                    recovered += 1
                elif t["why"] == "rebuilt":
                    upgraded += 1
                else:
                    replaced += 1
            else:
                already_ok += 1
            # The file on disk is now verified healthy — the damaged sibling a
            # repair kept around is junk. Ben's rule: no strays left behind.
            corrupt_sib = thumbs._fs(path + ".corrupt")
            if os.path.exists(corrupt_sib):
                try:
                    os.unlink(corrupt_sib)
                    cleaned += 1
                except OSError:
                    pass
            try:
                _mark_blend_fixed(t["id"], path)
            except Exception:
                pass
        done += 1
        with RESTORE_LOCK:
            if generation == RESTORE_GEN:   # cancelled/superseded — stop painting
                RESTORE.update(done=done, replaced=replaced, upgraded=upgraded,
                               recovered=recovered, already_ok=already_ok,
                               failed=failed, cleaned=cleaned,
                               failures=list(failures))

    # Reconcile the two sides so the recovery doesn't hide surprises:
    # duplicated recoveries, and recovered files the library never indexed.
    lib_names = store.all_blend_basenames()
    dup_examples, extra_examples = [], []
    dup_sources = extra_sources = 0
    for name, paths in sorted(by_name.items()):
        if len(paths) > 1 and name in lib_names:
            dup_sources += 1
            if len(dup_examples) < 20:
                dup_examples.append({"name": os.path.basename(paths[0]),
                                     "count": len(paths)})
        if name not in lib_names:
            extra_sources += len(paths)
            extra_examples.extend(paths[:2])
    extra_examples = extra_examples[:50]

    with RESTORE_LOCK:
        if generation != RESTORE_GEN:
            # Cancelled (or superseded) — the cancel endpoint / new run owns the
            # state now, and a partial summary would misread as a full run.
            return
        RESTORE.update(running=False, phase="", current="",
                       dup_sources=dup_sources, extra_sources=extra_sources,
                       finished_at=time.time())
    if not targets:
        return
    try:
        store.set_setting("last_restore_summary", json.dumps({
            "finished_at": time.time(), "source": source,
            "total": len(targets), "replaced": replaced,
            "upgraded": upgraded, "recovered": recovered,
            "already_ok": already_ok, "failed": failed, "cleaned": cleaned,
            "failures": failures[:100], "dup_sources": dup_sources,
            "dup_examples": dup_examples, "extra_sources": extra_sources,
            "extra_examples": extra_examples,
        }))
    except Exception:
        pass


@app.post("/api/blend-health/restore-source")
def blend_restore_source():
    global RESTORE_GEN
    source = ((request.get_json(silent=True) or {}).get("source") or "").strip()
    if not source or not os.path.isdir(thumbs._fs(source)):
        return jsonify({"error": "That folder doesn't exist or isn't "
                                 "reachable right now."}), 400
    with RESTORE_LOCK:
        if not RESTORE["running"]:
            RESTORE_GEN += 1
            RESTORE.update(running=True, phase="indexing", source=source,
                           done=0, total=0, current="", indexed=0, replaced=0,
                           upgraded=0, recovered=0, already_ok=0, failed=0,
                           failures=[], cleaned=0, dup_sources=0,
                           extra_sources=0, finished_at=0, cancelled=False)
            threading.Thread(target=_run_restore_source,
                             args=(RESTORE_GEN, source), daemon=True).start()
        return jsonify(dict(RESTORE))


@app.post("/api/blend-health/restore-source/cancel")
def blend_restore_cancel():
    """Stop a running restore. Bumping the generation makes the worker bow out
    at its next check; the file it may be mid-verifying finishes safely (a copy
    only ever lands via verify + atomic replace) and nothing else is touched."""
    global RESTORE_GEN
    with RESTORE_LOCK:
        if RESTORE["running"]:
            RESTORE_GEN += 1
            RESTORE.update(running=False, phase="", current="",
                           cancelled=True, finished_at=time.time())
        return jsonify(dict(RESTORE))


# ---- fix missing .blend textures from a folder ------------------------------
# For every .blend flagged as referencing absent texture images, look the
# missing files up (by name) in a user-chosen folder. Hangar copies HDRI files
# beside the .blend and ordinary textures into a sibling textures folder, then
# relinks the .blend image reference to that portable local copy.
TEXFIX = {"running": False, "phase": "", "source": "", "current": "",
          "indexed": 0, "done": 0, "total": 0, "fixed": 0, "relinked": 0,
          "already_ok": 0, "unresolved": 0, "blends_fixed": 0, "finished_at": 0,
          "cancelled": False}
TEXFIX_LOCK = threading.Lock()
TEXFIX_GEN = 0


def _resolve_tex_path(blend_path, ref):
    ref = (ref or "").strip()
    if not ref:
        return ""
    if ref.startswith("//"):     # Blender: relative to the .blend's folder
        ref = os.path.join(os.path.dirname(blend_path), ref[2:].lstrip("/\\"))
    return os.path.normpath(ref.replace("\\", os.sep))


_TEXFIX_HDRI_RES_SUFFIX = re.compile(r"_(?:\d+k|\d{3,5})$", re.I)


def _texfix_is_hdri(path):
    ext = os.path.splitext(path)[1].lower()
    if ext == ".hdr":
        return True
    if ext != ".exr":
        return False
    folder = os.path.dirname(path)
    name = os.path.splitext(os.path.basename(path))[0]
    return scanner.classify_kind(ext, folder, name) == "hdri"


def _texfix_hdri_key(path):
    stem = os.path.splitext(os.path.basename(path))[0].lower()
    return _TEXFIX_HDRI_RES_SUFFIX.sub("", stem)


def _texfix_resolution(path):
    stem = os.path.splitext(os.path.basename(path))[0].lower()
    m = re.search(r"_(\d+)k$", stem)
    if m:
        return int(m.group(1)) * 1024
    m = re.search(r"_(\d{3,5})$", stem)
    if m:
        return int(m.group(1))
    return 0


def _texfix_candidate_score(cand, target, blend_path):
    blend_dir = os.path.normcase(os.path.normpath(os.path.dirname(blend_path)))
    cand_dir = os.path.normcase(os.path.normpath(os.path.dirname(cand)))
    proximity = 0
    if cand_dir == blend_dir:
        proximity = 10000
    elif cand_dir.startswith(blend_dir + os.sep):
        proximity = 9000
    same_ext = 200 if os.path.splitext(cand)[1].lower() == os.path.splitext(target)[1].lower() else 0
    suffix = _suffix_overlap(cand, target) * 100
    want_res = _texfix_resolution(target)
    have_res = _texfix_resolution(cand)
    res_fit = 0
    if want_res and have_res:
        res_fit = max(0, 100 - abs(want_res - have_res))
    return proximity + same_ext + suffix + res_fit


def _texfix_candidates(by_name, by_hdri_key, target, blend_path):
    exact = by_name.get(os.path.basename(target).lower(), [])
    if exact:
        return sorted(exact, key=lambda c: -_texfix_candidate_score(c, target, blend_path))
    if _texfix_is_hdri(target):
        return sorted(by_hdri_key.get(_texfix_hdri_key(target), []),
                      key=lambda c: -_texfix_candidate_score(c, target, blend_path))
    return []


def _texfix_local_target(blend_path, found_path):
    blend_dir = os.path.dirname(blend_path)
    name = os.path.basename(found_path)
    if _texfix_is_hdri(found_path):
        return os.path.join(blend_dir, name)
    tex_dir = os.path.join(blend_dir, "textures")
    if not os.path.isdir(thumbs._fs(tex_dir)):
        singular = os.path.join(blend_dir, "texture")
        if os.path.isdir(thumbs._fs(singular)):
            tex_dir = singular
    return os.path.join(tex_dir, name)


def _refresh_blend_texture_meta(asset_id, blend_path):
    thumbs.clear_inspect_cache(blend_path)
    info = thumbs.inspect_blend(blend_path) or {}
    store.set_blend_meta(
        asset_id,
        _blend_search_text(info),
        len(info.get("missing_textures") or []),
        info.get("packed_textures"),
        info.get("external_textures"),
        info.get("packed_texture_maps"),
        info.get("packed_hdris"),
        info.get("external_texture_maps"),
        info.get("external_hdris"),
    )
    return info


def _relink_blends_to_pack_textures(pack_root):
    """Relink copied .blend files to matching files already inside the pack."""
    checked = blends_relinked = refs_relinked = unresolved = 0
    errors = []
    for asset in store.list_blend_assets_under(pack_root):
        checked += 1
        blend_path = asset["path"]
        try:
            result = thumbs.relink_blend_to_pack_textures(blend_path, pack_root)
            changed = int(result.get("changed") or 0) if result.get("ok") else 0
            if changed:
                blends_relinked += 1
                refs_relinked += changed
            unresolved += int(result.get("unresolved") or 0)
            _refresh_blend_texture_meta(asset["id"], blend_path)
            if result.get("error") and len(errors) < 10:
                errors.append({"blend": blend_path, "error": result.get("error")})
        except Exception as e:
            unresolved += 1
            if len(errors) < 10:
                errors.append({"blend": blend_path, "error": str(e)})
    return {
        "blends_checked": checked,
        "blends_relinked": blends_relinked,
        "texture_refs_relinked": refs_relinked,
        "unresolved": unresolved,
        "errors": errors,
    }


def _run_texfix(generation, source):
    by_name = {}
    by_hdri_key = {}
    n = 0
    for dirpath, dirnames, filenames in os.walk(source):
        if generation != TEXFIX_GEN:
            return
        dirnames[:] = [d for d in dirnames if d.lower() not in RESTORE_SKIP_DIRS]
        for fn in filenames:
            fp = os.path.join(dirpath, fn)
            by_name.setdefault(fn.lower(), []).append(fp)
            if _texfix_is_hdri(fp):
                by_hdri_key.setdefault(_texfix_hdri_key(fp), []).append(fp)
            n += 1
        with TEXFIX_LOCK:
            if generation == TEXFIX_GEN:
                TEXFIX.update(indexed=n, current=dirpath)
    targets = store.list_blend_missing_tex()
    with TEXFIX_LOCK:
        if generation == TEXFIX_GEN:
            TEXFIX.update(phase="fixing", total=len(targets), done=0, current="")
    done = fixed = relinked = already = unresolved = blends_fixed = 0
    placed_list, relinked_list, notfound_list = [], [], []
    for t in targets:
        if generation != TEXFIX_GEN:
            return
        try:
            info = thumbs.inspect_blend(t["path"]) or {}
            placed = 0
            refs = [_resolve_tex_path(t["path"], m.get("path"))
                    for m in (info.get("missing_textures") or [])]
            refs = [r for r in refs if r]
            relink_map = {}
            for target in refs:
                if os.path.exists(thumbs._fs(target)):
                    already += 1
                    continue
                # Exact names win; HDRIs can fall back across resolution variants.
                cands = _texfix_candidates(by_name, by_hdri_key, target, t["path"])
                ok = False
                for cand in cands:
                    local_target = _texfix_local_target(t["path"], cand)
                    tmp = local_target + ".hangar-texfix"
                    try:
                        os.makedirs(os.path.dirname(thumbs._fs(local_target)),
                                    exist_ok=True)
                        if os.path.exists(thumbs._fs(local_target)) \
                                and os.path.getsize(thumbs._fs(local_target)) > 0:
                            relink_map[target] = local_target
                            ok = True
                            break
                        shutil.copy2(thumbs._fs(cand), thumbs._fs(tmp))
                        if os.path.getsize(thumbs._fs(tmp)) > 0:
                            os.replace(thumbs._fs(tmp), thumbs._fs(local_target))
                            relink_map[target] = local_target
                            ok = True
                            break
                        os.unlink(thumbs._fs(tmp))
                    except OSError:
                        try:
                            os.unlink(thumbs._fs(tmp))
                        except OSError:
                            pass
                if ok:
                    placed += 1
                    fixed += 1
                    if len(placed_list) < 200:
                        placed_list.append({
                            "blend": t["path"],
                            "target": relink_map.get(target) or target,
                        })
                else:
                    unresolved += 1
                    if len(notfound_list) < 200:
                        notfound_list.append({"blend": t["path"], "ref": target})
            if relink_map:
                r = thumbs.relink_blend_textures(t["path"], relink_map)
                changed = int(r.get("changed") or 0) if r.get("ok") else 0
                relinked += changed
                if changed and len(relinked_list) < 200:
                    for old, new in list(relink_map.items())[:changed]:
                        if len(relinked_list) >= 200:
                            break
                        relinked_list.append({
                            "blend": t["path"], "from": old, "to": new,
                        })
                if changed < len(relink_map):
                    unresolved += len(relink_map) - changed
            still = sum(1 for r in refs
                        if not os.path.exists(thumbs._fs(r)))
            if relink_map:
                try:
                    info2 = thumbs.inspect_blend(t["path"]) or {}
                    still = len(info2.get("missing_textures") or [])
                except Exception:
                    pass
            store.set_blend_missing_textures(t["id"], still)
            if placed:
                # The inspect cache keys on the .blend's mtime, which placing
                # textures doesn't change — drop it so the drawer recomputes.
                thumbs.clear_inspect_cache(t["path"])
                if still == 0:
                    blends_fixed += 1
        except Exception:
            unresolved += 1
        done += 1
        with TEXFIX_LOCK:
            if generation == TEXFIX_GEN:
                TEXFIX.update(done=done, fixed=fixed, relinked=relinked,
                              already_ok=already,
                              unresolved=unresolved, blends_fixed=blends_fixed,
                              current=t["path"])
    with TEXFIX_LOCK:
        if generation != TEXFIX_GEN:
            return
        TEXFIX.update(running=False, phase="", current="",
                      finished_at=time.time())
    # Persist the receipt: a toast flashes past, but which textures landed
    # where (and which weren't found) deserves to stay readable in the view.
    try:
        store.set_setting("last_texfix_summary", json.dumps({
            "finished_at": time.time(), "source": source, "total": len(targets),
            "fixed": fixed, "relinked": relinked, "already_ok": already,
            "unresolved": unresolved,
            "blends_fixed": blends_fixed,
            "placed": placed_list, "relinked_files": relinked_list,
            "notfound": notfound_list,
        }))
    except Exception:
        pass


@app.post("/api/blend-health/texfix")
def blend_texfix():
    global TEXFIX_GEN
    source = ((request.get_json(silent=True) or {}).get("source") or "").strip()
    if not source or not os.path.isdir(thumbs._fs(source)):
        return jsonify({"error": "That folder doesn't exist or isn't "
                                 "reachable right now."}), 400
    with TEXFIX_LOCK:
        if not TEXFIX["running"]:
            TEXFIX_GEN += 1
            TEXFIX.update(running=True, phase="indexing", source=source,
                          current="", indexed=0, done=0, total=0, fixed=0,
                          relinked=0,
                          already_ok=0, unresolved=0, blends_fixed=0,
                          finished_at=0, cancelled=False)
            threading.Thread(target=_run_texfix,
                             args=(TEXFIX_GEN, source), daemon=True).start()
        return jsonify(dict(TEXFIX))


@app.get("/api/blend-health/texfix/status")
def blend_texfix_status():
    with TEXFIX_LOCK:
        out = dict(TEXFIX)
    try:
        raw = store.get_setting("last_texfix_summary")
        out["last"] = json.loads(raw) if raw else None
    except Exception:
        out["last"] = None
    return jsonify(out)


@app.post("/api/blend-health/texfix/cancel")
def blend_texfix_cancel():
    global TEXFIX_GEN
    with TEXFIX_LOCK:
        if TEXFIX["running"]:
            TEXFIX_GEN += 1
            TEXFIX.update(running=False, phase="", current="",
                          cancelled=True, finished_at=time.time())
        return jsonify(dict(TEXFIX))


@app.get("/api/blend-health/restore-source/status")
def blend_restore_status():
    with RESTORE_LOCK:
        out = dict(RESTORE)
    try:
        raw = store.get_setting("last_restore_summary")
        out["last"] = json.loads(raw) if raw else None
    except Exception:
        out["last"] = None
    return jsonify(out)


# ---- pages ----------------------------------------------------------------

@app.get("/")
def index():
    path = os.path.join(app.static_folder, "index.html")
    with open(path, "r", encoding="utf-8") as fh:
        html = fh.read()
    html = html.replace('href="style.css"', f'href="style.css?v={__version__}"')
    html = html.replace('src="app.js"', f'src="app.js?v={__version__}"')
    return html, 200, {"Cache-Control": "no-store"}


# ---- state / dashboard ----------------------------------------------------

@app.get("/api/state")
def state():
    return jsonify({
        "version": __version__,
        "libraries": store.list_libraries(),
        "tags": store.list_tags(),
        "collections": store.list_collections(),
        "authors": store.list_authors(),
        "categories": store.list_categories(),
        "category_folders": store.category_folder_counts(),
        "category_authors": store.category_author_counts(),
        "counts": store.kind_counts(),
        "blender_queue": str(BLENDER_QUEUE),
        "blender_render": thumbs.blender_available(),
        "blender_render_exts": sorted(thumbs.BLENDER_RENDER_EXTS),
        "hdri_backends": thumbs._hdri_backends(),
        "desktop": bool(os.environ.get("HANGAR_DESKTOP")),
    })


@app.get("/api/diagnostics")
def diagnostics():
    """Everything useful for troubleshooting, surfaced in-app so users can copy
    it without hunting for files. Includes the desktop launcher log (which
    records why the native window fell back to Edge/browser)."""
    info = [
        f"Hangar {__version__}",
        f"platform: {platform.platform()}",
        f"python: {sys.version.split()[0]}  frozen: {bool(getattr(sys, 'frozen', False))}",
        f"desktop mode: {bool(os.environ.get('HANGAR_DESKTOP'))}",
        f"PYTHONNET_PYDLL: {os.environ.get('PYTHONNET_PYDLL', '<unset>')}",
        f"data dir: {store.DATA_DIR}",
        f"blender: {thumbs.find_blender() or '<not found>'}",
        f"hdri backends: {thumbs._hdri_backends()}",
        f"render workers: {RENDER_WORKERS}",
        f"render timeout: {thumbs.RENDER_TIMEOUT}s",
        f"gpu: {', '.join(thumbs.system_gpus()) or '<unknown>'}",
        f"last render gpu: {thumbs.LAST_RENDER_GPU or '<no render yet this session>'}",
    ]
    with WARM_LOCK:
        w = dict(WARM)
    info.append(
        f"preview warm: {'running' if w['running'] else 'idle'} "
        f"{w['done']}/{w['total']} baked, {w['rendered']} rendered, "
        f"{w['failed']} failed (blender={w['blender']})")
    try:
        with store.connect() as conn:
            rows = conn.execute(
                "SELECT id, path, ext, kind, mtime FROM assets "
                "WHERE missing=0 AND kind='hdri'").fetchall()
        hdri_counts = {}
        for r in rows:
            a = dict(r)
            s = hdri_counts.setdefault(a["ext"], {"n": 0, "cached": 0})
            s["n"] += 1
            if thumbs.has_cached_thumb(a):
                s["cached"] += 1
        for ext in sorted(hdri_counts):
            s = hdri_counts[ext]
            info.append(f"  hdri cache {ext}: {s['cached']}/{s['n']} cached")
    except Exception as e:
        info.append(f"hdri cache diagnostics failed: {e!r}")
    # Per-extension outcome — shows e.g. whether .usd got previews or not.
    for ext in sorted(w.get("by_ext", {})):
        s = w["by_ext"][ext]
        info.append(
            f"  {ext}: {s['n']} files — {s['thumb']} preview, "
            f"{s['render']} rendered, {s['fail']} none")
    if w["last_error"]:
        info.append(f"last preview error: {w['last_error']}")
    try:
        import webview  # noqa: F401
        info.append(f"pywebview: {getattr(webview, '__version__', '?')}")
    except Exception as e:
        info.append(f"pywebview import FAILED: {e!r}")
    logs = {}
    for label, path in (("desktop.log", store.DATA_DIR / "desktop.log"),
                        ("last_render.log", store.DATA_DIR / "last_render.log")):
        try:
            logs[label] = Path(path).read_text(encoding="utf-8", errors="replace")
        except Exception:
            logs[label] = "(none)"
    return jsonify({"info": "\n".join(info), "logs": logs})


@app.get("/api/scan/status")
def scan_status():
    with SCAN_LOCK:
        data = dict(SCAN)
    data["pct"] = round(100 * data["scanned"] / data["total"], 1) if data["total"] else 0
    with WARM_LOCK:
        warm = dict(WARM)
    warm["pct"] = round(100 * warm["done"] / warm["total"], 1) if warm["total"] else 0
    data["warm"] = warm
    return jsonify(data)


# ---- native folder picker -------------------------------------------------

@app.post("/api/pick-folder")
def pick_folder():
    """Open a native OS folder chooser (browser-mode fallback).

    The desktop app runs in an Edge/Chrome --app window (no JS bridge), so this
    server-side picker handles folder selection there and in a plain browser.
    On Windows it shells out to PowerShell's FolderBrowserDialog — always
    present, and it keeps tkinter (whose bundled Tcl data broke fresh installs
    when PyInstaller's collection changed) out of the frozen build entirely.
    Elsewhere (dev installs) Tk remains the fallback; the frontend falls back
    to a typed-path prompt if neither is available.
    """
    if platform.system() == "Windows":
        # The Explorer-style IFileOpenDialog (FOS_PICKFOLDERS), not WinForms'
        # legacy FolderBrowserDialog: the old tree dialog can't browse to
        # network shares that don't announce themselves (most NAS boxes) and
        # has no path box to type \\nas\share into. The Explorer dialog shows
        # Network / Quick Access / mapped drives and accepts typed UNC paths.
        # Legacy dialog kept as an in-script fallback.
        ps = r'''
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.StartPosition = 'CenterScreen'
$owner.Size = New-Object System.Drawing.Size(1,1)
$owner.Opacity = 0
try {
  $cs = @'
using System;
using System.Runtime.InteropServices;
public static class HangarFolderPicker {
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    private class FileOpenDialog { }
    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileOpenDialog {
        [PreserveSig] int Show(IntPtr hwndParent);
        void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
        void SetFileTypeIndex(uint iFileType);
        void GetFileTypeIndex(out uint piFileType);
        void Advise(IntPtr pfde, out uint pdwCookie);
        void Unadvise(uint dwCookie);
        void SetOptions(uint fos);
        void GetOptions(out uint pfos);
        void SetDefaultFolder(IntPtr psi);
        void SetFolder(IntPtr psi);
        void GetFolder(out IntPtr ppsi);
        void GetCurrentSelection(out IntPtr ppsi);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetFileName(out IntPtr pszName);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
        void GetResult(out IShellItem ppsi);
        void AddPlace(IntPtr psi, uint fdap);
        void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
        void Close(int hr);
        void SetClientGuid(ref Guid guid);
        void ClearClientData();
        void SetFilter(IntPtr pFilter);
        void GetResults(out IntPtr ppenum);
        void GetSelectedItems(out IntPtr ppsai);
    }
    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem {
        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        void GetParent(out IShellItem ppsi);
        void GetDisplayName(uint sigdnName, out IntPtr ppszName);
        void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
        void Compare(IShellItem psi, uint hint, out int piOrder);
    }
    public static string Pick(IntPtr owner) {
        var dlg = (IFileOpenDialog)(object)(new FileOpenDialog());
        dlg.SetOptions(0x20 | 0x40);   // FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM
        dlg.SetTitle("Choose an asset folder");
        if (dlg.Show(owner) != 0) return "";
        IShellItem item; dlg.GetResult(out item);
        IntPtr p; item.GetDisplayName(0x80058000, out p);  // SIGDN_FILESYSPATH
        string s = Marshal.PtrToStringUni(p);
        Marshal.FreeCoTaskMem(p);
        return s;
    }
}
'@
  Add-Type -TypeDefinition $cs
  Write-Output ([HangarFolderPicker]::Pick($owner.Handle))
} catch {
  # Explorer dialog unavailable — legacy WinForms picker
  $d = New-Object System.Windows.Forms.FolderBrowserDialog
  $d.Description = 'Choose an asset folder'
  $d.ShowNewFolderButton = $true
  try {
    if ($d.ShowDialog($owner) -eq 'OK') { Write-Output $d.SelectedPath }
  } finally { $d.Dispose() }
} finally { $owner.Dispose() }
'''
        try:
            # -EncodedCommand: the script has here-strings and multiline blocks
            # that -Command's interactive-style stdin parsing chokes on.
            enc = base64.b64encode(ps.encode("utf-16-le")).decode("ascii")
            proc = subprocess.run(
                ["powershell", "-NoProfile", "-STA", "-EncodedCommand", enc],
                capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=600, **thumbs._no_window(),
            )
            if proc.returncode != 0:
                err = (proc.stderr or proc.stdout or "").strip()
                return jsonify({"path": None, "error": err or "Folder picker failed.",
                                "unsupported": True}), 200
            path = (proc.stdout or "").strip()
            return jsonify({"path": path or None, "cancelled": not path})
        except subprocess.TimeoutExpired:
            return jsonify({"path": None, "error": "Folder picker timed out.",
                            "unsupported": True}), 200
        except Exception as e:
            return jsonify({"path": None, "error": str(e),
                            "unsupported": True}), 200
    try:
        import tkinter as tk
        from tkinter import filedialog
        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        path = filedialog.askdirectory(title="Choose an asset folder")
        root.destroy()
        return jsonify({"path": path or None, "cancelled": not path})
    except Exception as e:
        return jsonify({"path": None, "error": str(e),
                        "unsupported": True}), 200


# ---- libraries ------------------------------------------------------------

@app.post("/api/libraries")
def add_library():
    data = request.get_json(force=True)
    raw = (data.get("path") or "").strip()
    if not raw:
        return jsonify({"error": "Choose a folder to add."}), 400
    path = Path(raw).expanduser()
    if not path.exists() or not path.is_dir():
        return jsonify({"error": f"That folder doesn't exist: {raw}"}), 400
    lib = store.add_library(str(path), data.get("name"))
    started = _start_scan([(lib["path"], lib["name"])])
    return jsonify({"library": lib, "scanning": started})


@app.delete("/api/libraries/<int:library_id>")
def remove_library(library_id):
    store.remove_library(library_id)
    return jsonify({"ok": True})


@app.post("/api/scan")
def rescan():
    libs = [(l["path"], l["name"]) for l in store.list_libraries()]
    if not libs:
        return jsonify({"scanning": False, "error": "No folders to scan."})
    started = _start_scan(libs)
    return jsonify({"scanning": started})


# ---- assets ---------------------------------------------------------------

@app.get("/api/assets")
def list_assets():
    q = request.args
    assets, total = store.query_assets(
        search=q.get("search", "").strip(),
        kind=q.get("kind", "").strip(),
        ext=q.get("ext", "").strip(),
        tag=q.get("tag", "").strip(),
        collection=q.get("collection", "").strip(),
        category=q.get("category", "").strip(),
        folder=q.get("folder", "").strip(),
        favorite=q.get("favorite") == "1",
        sort=q.get("sort", "name"),
        limit=int(q.get("limit", 300)),
        offset=int(q.get("offset", 0)),
        group=q.get("group", "").strip(),
        set_key=q.get("set_key", "").strip(),
        with_categories=q.get("with_categories") == "1",
        subtype=q.get("subtype", "").strip(),
        resolution=q.get("resolution", "").strip(),
        missing=q.get("missing") == "1",
        missing_blend_textures=q.get("missing_blend_textures") == "1",
        duplicates=q.get("duplicates") == "1",
        no_author=q.get("no_author") == "1",
        linked=q.get("linked") == "1",
        corrupt=q.get("corrupt") == "1",
        author=q.get("author", "").strip(),
        include_hidden=q.get("include_hidden") == "1",
    )
    return jsonify({"assets": assets, "total": total})


@app.get("/api/duplicate-packs")
def duplicate_packs():
    groups = store.duplicate_pack_groups()
    return jsonify({
        "groups": groups,
        "hidden": sum(g.get("hidden_count", 0) for g in groups),
    })


@app.post("/api/duplicate-packs/hide")
def duplicate_pack_hide():
    data = request.get_json(force=True)
    result = store.hide_duplicate_pack(
        (data.get("key") or "").strip(),
        (data.get("keep_root") or "").strip(),
    )
    return jsonify({"ok": True, **result, "groups": store.duplicate_pack_groups()})


@app.post("/api/duplicate-packs/hide-all")
def duplicate_pack_hide_all():
    result = store.hide_all_duplicate_pack_matches()
    return jsonify({"ok": True, **result, "groups": store.duplicate_pack_groups()})


@app.post("/api/duplicate-packs/restore")
def duplicate_pack_restore():
    data = request.get_json(silent=True) or {}
    changed = store.restore_hidden_duplicates((data.get("key") or "").strip())
    return jsonify({"ok": True, "changed": changed, "groups": store.duplicate_pack_groups()})


ORGANISE = {
    "running": False, "done": False, "error": None, "result": None,
    "target": None, "limit": 0, "phase": None, "started_at": None,
    "updated_at": None, "copied": 0, "skipped": 0, "failed": 0,
    "updated_assets": 0, "bytes_copied": 0, "current_pack": "",
    "current_source": "", "current_target": "",
    "blends_relinked": 0, "texture_refs_relinked": 0,
}
ORGANISE_LOCK = threading.Lock()
CLEANUP = {
    "running": False, "done": False, "error": None, "result": None,
    "target": None, "limit": 0, "phase": None, "started_at": None,
    "updated_at": None, "deleted": 0, "skipped": 0, "failed": 0,
    "attempted": 0, "bytes_deleted": 0, "index_deleted": 0, "current_pack": "",
    "current_source": "",
}
CLEANUP_LOCK = threading.Lock()
BLEND_EXTRACT = {
    "running": False, "done": False, "error": None, "result": None,
    "asset_id": None, "source": "", "output_dir": "", "started_at": None,
    "updated_at": None, "done_count": 0, "total": 0, "current": "",
    "created": 0, "failed": 0, "skipped": 0,
}
BLEND_EXTRACT_LOCK = threading.Lock()


def _organise_snapshot():
    with ORGANISE_LOCK:
        return dict(ORGANISE)


def _organise_update(**changes):
    with ORGANISE_LOCK:
        ORGANISE.update(changes)
        ORGANISE["updated_at"] = time.time()


def _cleanup_snapshot():
    with CLEANUP_LOCK:
        return dict(CLEANUP)


def _cleanup_update(**changes):
    with CLEANUP_LOCK:
        CLEANUP.update(changes)
        CLEANUP["updated_at"] = time.time()


def _blend_extract_snapshot():
    with BLEND_EXTRACT_LOCK:
        return dict(BLEND_EXTRACT)


def _blend_extract_update(**changes):
    with BLEND_EXTRACT_LOCK:
        BLEND_EXTRACT.update(changes)
        BLEND_EXTRACT["updated_at"] = time.time()


def _run_organise_apply(target, limit):
    def progress(update):
        _organise_update(**(update or {}))

    try:
        result = store.apply_organise_disk_plan(
            target, limit, progress=progress,
            on_path_moved=thumbs.copy_cached_thumb,
            on_pack_copied=_relink_blends_to_pack_textures,
        )
        _organise_update(
            running=False, done=True, phase="done", error=None, result=result,
            copied=result.get("copied", 0), skipped=result.get("skipped", 0),
            failed=result.get("failed", 0),
            updated_assets=result.get("updated_assets", 0),
            bytes_copied=result.get("bytes_copied", 0),
            blends_relinked=result.get("blends_relinked", 0),
            texture_refs_relinked=result.get("texture_refs_relinked", 0),
        )
    except Exception as e:
        _organise_update(running=False, done=False, phase="error", error=str(e))


def _run_organise_cleanup(target, limit, sources=None):
    def progress(update):
        _cleanup_update(**(update or {}))

    try:
        result = store.apply_organise_cleanup(
            target, limit, sources=sources, progress=progress)
        _cleanup_update(
            running=False, done=True, phase="done", error=None, result=result,
            deleted=result.get("deleted", 0), skipped=result.get("skipped", 0),
            failed=result.get("failed", 0),
            attempted=result.get("attempted", 0),
            bytes_deleted=result.get("bytes_deleted", 0),
            index_deleted=result.get("index_deleted", 0),
        )
    except Exception as e:
        _cleanup_update(running=False, done=False, phase="error", error=str(e))


@app.get("/api/organise/plan")
def organise_plan():
    target = request.args.get("target", "D:\\Hangar").strip() or "D:\\Hangar"
    limit = int(request.args.get("limit", 500))
    fast = request.args.get("fast") in ("1", "true", "yes")
    review_only = request.args.get("review") in ("1", "true", "yes")
    return jsonify(store.organise_disk_plan(target, limit, include_sizes=not fast, review_only=review_only))


@app.post("/api/organise/apply")
def organise_apply():
    data = request.get_json(silent=True) or {}
    target = (data.get("target") or "D:\\Hangar").strip() or "D:\\Hangar"
    limit = int(data.get("limit") or 100)
    with ORGANISE_LOCK:
        if ORGANISE.get("running"):
            return jsonify({"ok": True, "running": True, "status": dict(ORGANISE)})
        ORGANISE.update({
            "running": True, "done": False, "error": None, "result": None,
            "target": target, "limit": limit, "phase": "starting",
            "started_at": time.time(), "updated_at": time.time(),
            "copied": 0, "skipped": 0, "failed": 0, "updated_assets": 0,
            "bytes_copied": 0, "current_pack": "", "current_source": "",
            "current_target": "", "blends_relinked": 0,
            "texture_refs_relinked": 0,
        })
    threading.Thread(target=_run_organise_apply, args=(target, limit), daemon=True).start()
    return jsonify({"ok": True, "running": True, "status": _organise_snapshot()})


@app.get("/api/organise/status")
def organise_status():
    return jsonify({"ok": True, **_organise_snapshot()})


@app.get("/api/organise/cleanup-plan")
def organise_cleanup_plan():
    target = request.args.get("target", "D:\\Hangar").strip() or "D:\\Hangar"
    limit = int(request.args.get("limit", 500))
    return jsonify(store.organise_cleanup_plan(target, limit))


@app.post("/api/organise/cleanup-apply")
def organise_cleanup_apply():
    data = request.get_json(silent=True) or {}
    target = (data.get("target") or "D:\\Hangar").strip() or "D:\\Hangar"
    limit = int(data.get("limit") or 100)
    sources = data.get("sources") if isinstance(data.get("sources"), list) else None
    with CLEANUP_LOCK:
        if CLEANUP.get("running"):
            return jsonify({"ok": True, "running": True, "status": dict(CLEANUP)})
        CLEANUP.update({
            "running": True, "done": False, "error": None, "result": None,
            "target": target, "limit": limit, "phase": "starting",
            "started_at": time.time(), "updated_at": time.time(),
            "deleted": 0, "skipped": 0, "failed": 0, "bytes_deleted": 0,
            "index_deleted": 0, "attempted": 0, "checked": 0,
            "current_pack": "", "current_source": "",
        })
    threading.Thread(target=_run_organise_cleanup,
                     args=(target, limit, sources), daemon=True).start()
    return jsonify({"ok": True, "running": True, "status": _cleanup_snapshot()})


@app.get("/api/organise/cleanup-status")
def organise_cleanup_status():
    return jsonify({"ok": True, **_cleanup_snapshot()})


def _open_file_manager_path(path):
    path = os.path.normpath(path or "")
    if not path:
        return False, "No path was provided."
    if not os.path.exists(path):
        return False, "That folder is not accessible right now."
    sysname = platform.system()
    devnull = subprocess.DEVNULL
    try:
        if sysname == "Darwin":
            args = ["open", path] if os.path.isdir(path) else ["open", "-R", path]
            subprocess.Popen(args, stdin=devnull, stdout=devnull, stderr=devnull)
        elif sysname == "Windows":
            args = ["explorer", os.path.normpath(path)] if os.path.isdir(path) else ["explorer", "/select,", os.path.normpath(path)]
            subprocess.Popen(args, stdin=devnull, stdout=devnull, stderr=devnull)
        else:
            import shutil as _shutil
            if os.path.isdir(path):
                args = ["xdg-open", path]
            else:
                args = (["nautilus", "--select", path] if _shutil.which("nautilus") else
                        ["dolphin", "--select", path] if _shutil.which("dolphin") else
                        ["xdg-open", os.path.dirname(path)])
            subprocess.Popen(args, stdin=devnull, stdout=devnull, stderr=devnull)
    except Exception as e:
        return False, f"Couldn't open the file manager: {e}"
    return True, ""


@app.post("/api/organise/reveal")
def organise_reveal():
    data = request.get_json(silent=True) or {}
    ok, error = _open_file_manager_path(data.get("path") or "")
    if not ok:
        return jsonify({"ok": False, "error": error}), 400
    return jsonify({"ok": True})


@app.post("/api/organise/review/keep-target")
def organise_review_keep_target():
    data = request.get_json(silent=True) or {}
    result = store.mark_organise_source_handled(data.get("source") or "", data.get("target") or "")
    status = 200 if result.get("ok") else 400
    return jsonify(result), status


@app.post("/api/organise/review/copy-missing")
def organise_review_copy_missing():
    data = request.get_json(silent=True) or {}
    result = store.copy_missing_organise_files(data.get("source") or "", data.get("target") or "")
    status = 200 if result.get("ok") else 400
    return jsonify(result), status


@app.delete("/api/assets/missing")
def purge_missing():
    """Remove all missing (file-not-found) assets from the index permanently."""
    n = store.delete_missing()
    return jsonify({"ok": True, "deleted": n})


@app.get("/api/facets")
def facets():
    """Subtype + resolution facets available for the faceted filter strip,
    optionally scoped to a kind (?kind=texture)."""
    return jsonify(store.facet_counts(request.args.get("kind", "").strip()))


@app.get("/api/assets/<int:asset_id>/set")
def asset_set(asset_id):
    """All texture maps belonging to the same material set as this asset."""
    return jsonify({"members": store.set_members(asset_id)})


@app.get("/api/assets/<int:asset_id>")
def asset_detail(asset_id):
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["kind"] == "model" and not asset["stats_done"]:
        v, f = scanner.compute_stats(asset)
        store.save_stats(asset_id, v, f)
        asset["vertices"], asset["faces"], asset["stats_done"] = v, f, 1
    # Whether the file is reachable right now, so the drawer can flag it.
    asset["exists"] = _accessible(asset["path"])
    # For a damaged .blend (health check): is Blender's previous-version backup
    # sitting next to it, so the drawer can offer one-click restore?
    if asset["ext"] == ".blend" and asset.get("blend_corrupt"):
        asset["blend_backup"] = os.path.exists(
            thumbs._fs(thumbs.blend_backup_path(asset["path"])))
    # Whether a thumbnail is already cached, so the drawer can show it instantly
    # instead of re-running the 3D viewer on every open.
    asset["has_thumb"] = thumbs.has_cached_thumb(asset)
    # Count "Mark as Asset" datablocks in .blend files (parsed once, cached).
    if (asset["ext"] == ".blend" and asset["blend_assets"] is None
            and asset["exists"]):
        n = thumbs.count_blend_marked_assets(asset["path"])
        store.save_blend_asset_count(asset_id, n)
        asset["blend_assets"] = n
    return jsonify(asset)


_NO_CACHE = {"Cache-Control": "no-store"}

@app.get("/api/thumb/<int:asset_id>")
def thumb(asset_id):
    asset = store.get_asset(asset_id)
    if not asset:
        return "", 404, _NO_CACHE
    path = thumbs.get_or_make(asset)
    if not path:
        return "", 404, _NO_CACHE
    # The tile URL carries the asset's mtime (?v=) and an explicit rebake bust
    # (?t=), so its content never changes under a given URL — let the browser
    # keep it for a week instead of revalidating every JPEG on each grid load,
    # which is what made a big library feel slow to open.
    return send_file(path, mimetype="image/jpeg", max_age=604800)


@app.post("/api/assets/<int:asset_id>/favorite")
def favorite(asset_id):
    value = bool(request.get_json(force=True).get("value"))
    store.set_favorite(asset_id, value)
    return jsonify({"ok": True, "favorite": value})


@app.post("/api/assets/<int:asset_id>/tags")
def set_tags(asset_id):
    tags = request.get_json(force=True).get("tags", [])
    store.set_asset_tags(asset_id, tags)
    return jsonify({"ok": True, "tags": store.get_asset(asset_id)["tags"]})


@app.post("/api/assets/<int:asset_id>/collection")
def collection_membership(asset_id):
    data = request.get_json(force=True)
    store.set_collection_membership(
        data["collection"].strip(), asset_id, add=data.get("add", True)
    )
    return jsonify({"ok": True})


@app.post("/api/assets/backfill-authors")
def backfill_authors():
    """Set every asset's Author to its source-pack folder (the first folder under
    its library root — iMesh, Poly Haven, 4023 Interior Models, …). Only fills
    empty Authors unless {force:true}, so it won't clobber ones you've edited."""
    force = bool((request.get_json(silent=True) or {}).get("force"))
    n = store.backfill_source_authors(force=force)
    return jsonify({"ok": True, "count": n})


@app.post("/api/assets/<int:asset_id>/details")
def set_asset_details(asset_id):
    """Save the user-editable file-level metadata (author/description/license/
    copyright) for any asset. Stored in Hangar's index — no marking, works for
    every file type. Body: {author?, description?, license?, copyright?}."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    d = request.get_json(force=True) or {}
    store.set_asset_details(
        asset_id,
        (d.get("author") or "").strip(),
        (d.get("description") or "").strip(),
        (d.get("license") or "").strip(),
        (d.get("copyright") or "").strip(),
    )
    return jsonify({"ok": True, "asset": store.get_asset(asset_id)})


@app.post("/api/assets/<int:asset_id>/category")
def category_membership(asset_id):
    data = request.get_json(force=True)
    store.set_category_membership(
        data["category"].strip(), asset_id, add=data.get("add", True)
    )
    return jsonify({"ok": True, "categories": store.get_asset(asset_id)["categories"]})


# ---- tags & collections ---------------------------------------------------

@app.post("/api/assets/batch/author")
def batch_author():
    """Set (or clear, with author: '') the author on many assets at once."""
    data = request.get_json(force=True)
    ids = [int(i) for i in data.get("ids", []) if str(i).isdigit()]
    if not ids or "author" not in data:
        return jsonify({"error": "ids and author required"}), 400
    n = store.set_assets_author(ids, (data.get("author") or "").strip())
    return jsonify({"ok": True, "count": n})


@app.post("/api/assets/batch/tag")
def batch_tag():
    data = request.get_json(force=True)
    ids = [int(i) for i in data.get("ids", []) if str(i).isdigit()]
    tag = (data.get("tag") or "").strip()
    if not ids or not tag:
        return jsonify({"error": "ids and tag required"}), 400
    store.batch_add_tag(ids, tag)
    return jsonify({"ok": True, "count": len(ids)})


@app.post("/api/assets/batch/collection")
def batch_collection():
    data = request.get_json(force=True)
    ids = [int(i) for i in data.get("ids", []) if str(i).isdigit()]
    collection = (data.get("collection") or "").strip()
    if not ids or not collection:
        return jsonify({"error": "ids and collection required"}), 400
    for aid in ids:
        store.set_collection_membership(collection, aid, add=True)
    return jsonify({"ok": True, "count": len(ids)})


@app.post("/api/assets/batch/remove")
def batch_remove():
    data = request.get_json(force=True)
    ids = [int(i) for i in data.get("ids", []) if str(i).isdigit()]
    if not ids:
        return jsonify({"error": "ids required"}), 400
    for aid in ids:
        store.remove_asset(aid)
    return jsonify({"ok": True, "removed": len(ids)})


@app.post("/api/tags")
def new_tag():
    data = request.get_json(force=True)
    store.create_tag(data["name"], data.get("color", "#8A8F9A"))
    return jsonify({"ok": True, "tags": store.list_tags()})


@app.post("/api/collections")
def new_collection():
    store.create_collection(request.get_json(force=True)["name"])
    return jsonify({"ok": True, "collections": store.list_collections()})


@app.post("/api/categories")
def new_category():
    data = request.get_json(force=True)
    store.create_category(
        data.get("name", ""), data.get("icon", ""),
        data.get("keywords", ""), data.get("kind", ""),
    )
    return jsonify({"ok": True, "categories": store.list_categories()})


@app.post("/api/categories/auto")
def auto_categorize():
    """Re-apply category keyword rules across the whole library (back-fill)."""
    result = store.auto_categorize_all()
    return jsonify({"ok": True, **result, "categories": store.list_categories()})


@app.post("/api/categories/<int:category_id>/keywords")
def update_category_keywords(category_id):
    data = request.get_json(force=True)
    store.update_category(category_id, data.get("keywords", ""))
    return jsonify({"ok": True, "categories": store.list_categories()})


@app.delete("/api/categories/<int:category_id>")
def delete_category(category_id):
    store.remove_category(category_id)
    return jsonify({"ok": True, "categories": store.list_categories()})


@app.post("/api/categories/reorder")
def reorder_categories_route():
    """Persist a drag-reordered sidebar. Body: {"order": [id, id, …]}."""
    data = request.get_json(force=True)
    store.reorder_categories(data.get("order", []))
    return jsonify({"ok": True, "categories": store.list_categories()})


@app.post("/api/categories/<int:category_id>/parent")
def set_category_parent_route(category_id):
    """Nest a category under another (Furniture > Chairs), or clear its nesting.
    Body: {"parent_id": <id> | null}."""
    data = request.get_json(force=True)
    parent_id = data.get("parent_id")
    parent_id = int(parent_id) if parent_id not in (None, "") else None
    ok, error = store.set_category_parent(category_id, parent_id)
    if not ok:
        return jsonify({"ok": False, "error": error}), 400
    return jsonify({"ok": True, "categories": store.list_categories()})


@app.post("/api/assets/batch/category")
def batch_category():
    data = request.get_json(force=True)
    ids = [int(i) for i in data.get("ids", []) if str(i).isdigit()]
    category = (data.get("category") or "").strip()
    add = data.get("add", True)
    if not ids or not category:
        return jsonify({"error": "ids and category required"}), 400
    for aid in ids:
        store.set_category_membership(category, aid, add=add)
    return jsonify({"ok": True, "count": len(ids)})


# ---- OS integration -------------------------------------------------------

@app.get("/api/assets/<int:asset_id>/file")
def serve_asset_file(asset_id):
    """Stream a GLB/GLTF/FBX file to the in-drawer three.js viewer."""
    asset = store.get_asset(asset_id)
    if not asset:
        return "", 404
    if asset["ext"] not in (".glb", ".gltf", ".fbx"):
        return jsonify({"error": "Only GLB/GLTF/FBX files are viewable"}), 400
    path = asset["path"]
    if not os.path.exists(path):
        return "", 404
    mime = {
        ".glb": "model/gltf-binary",
        ".gltf": "model/gltf+json",
        ".fbx": "application/octet-stream",
    }[asset["ext"]]
    return send_file(path, mimetype=mime)


@app.post("/api/assets/<int:asset_id>/thumb")
def save_thumb(asset_id):
    """Cache a viewer-rendered preview (data URL) as this asset's thumbnail, so
    the grid shows it and re-opening is instant."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    data = request.get_json(force=True) or {}
    img = data.get("image", "")
    if "," in img:  # strip a data:image/...;base64, prefix
        img = img.split(",", 1)[1]
    import base64
    try:
        raw = base64.b64decode(img)
    except Exception:
        return jsonify({"error": "Bad image data."}), 400
    ok = thumbs.save_thumbnail_bytes(asset, raw)
    return jsonify({"ok": bool(ok)})


@app.post("/api/assets/<int:asset_id>/reveal")
def reveal(asset_id):
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    path = asset["path"]
    sysname = platform.system()
    devnull = subprocess.DEVNULL
    try:
        if sysname == "Darwin":
            subprocess.Popen(["open", "-R", path], stdin=devnull, stdout=devnull, stderr=devnull)
        elif sysname == "Windows":
            # NOTE: do NOT pass _no_window() here — its STARTUPINFO carries
            # SW_HIDE, which Explorer honours by opening its own window hidden, so
            # the reveal appears to do nothing. Explorer is a GUI app with no
            # console to suppress, so a plain launch is correct.
            subprocess.Popen(["explorer", "/select,", os.path.normpath(path)],
                             stdin=devnull, stdout=devnull, stderr=devnull)
        else:
            import shutil as _shutil
            fm = (["nautilus", "--select", path] if _shutil.which("nautilus") else
                  ["dolphin", "--select", path] if _shutil.which("dolphin") else
                  ["nemo", path] if _shutil.which("nemo") else
                  ["thunar", path] if _shutil.which("thunar") else
                  ["xdg-open", os.path.dirname(path)])
            subprocess.Popen(fm, stdin=devnull, stdout=devnull, stderr=devnull)
    except Exception as e:
        return jsonify({"error": f"Couldn't open the file manager: {e}"}), 500
    return jsonify({"ok": True})


@app.post("/api/assets/<int:asset_id>/preview/clear")
def clear_preview(asset_id):
    """Delete this asset's cached thumbnail and immediately re-bake it from the
    source. For a .blend that means falling back to the preview embedded in the
    file (Blender's own thumbnail) — the fix for a tile that cached blank or
    stale. Returns whether a file was removed and whether a fresh thumb was made."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    removed = thumbs.delete_cached_thumb(asset)
    rebaked = thumbs.get_or_make(asset) is not None
    return jsonify({"ok": True, "removed": bool(removed), "rebaked": bool(rebaked)})


@app.post("/api/assets/<int:asset_id>/rename")
def rename_asset(asset_id):
    """Rename the asset's file on disk (keeping its extension and folder) and
    update the library row. Body: {"name": "<new base name, no extension>"}."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    raw = (request.get_json(silent=True) or {}).get("name", "")
    new_base = str(raw).strip()
    # Strip an extension the user may have typed; we always keep the original one.
    if new_base.lower().endswith(asset["ext"].lower()):
        new_base = new_base[: -len(asset["ext"])]
    new_base = new_base.strip()
    if not new_base:
        return jsonify({"error": "Please enter a name."}), 400
    # No path traversal or directory separators — this renames in place only.
    if any(c in new_base for c in '/\\:*?"<>|') or new_base in (".", ".."):
        return jsonify({"error": "Name contains characters that aren't allowed."}), 400
    old_path = asset["path"]
    if not os.path.exists(old_path):
        return jsonify({"error": "File isn't accessible right now."}), 400
    new_path = os.path.join(os.path.dirname(old_path), new_base + asset["ext"])
    if os.path.normcase(new_path) == os.path.normcase(old_path):
        return jsonify({"ok": True, "name": asset["name"], "path": old_path,
                        "unchanged": True})
    if os.path.exists(new_path):
        return jsonify({"error": "A file with that name already exists here."}), 409
    try:
        os.rename(old_path, new_path)
    except OSError as e:
        return jsonify({"error": f"Couldn't rename the file: {e}"}), 500
    store.rename_asset(asset_id, new_path, new_base)
    return jsonify({"ok": True, "name": new_base, "path": new_path})


@app.post("/api/assets/<int:asset_id>/move-to-folder")
def move_to_folder(asset_id):
    """Physically move the asset's file into an existing folder (keeping its
    name) and update the library row. Body: {"folder": "<destination dir>"}.

    Used by the right-click "Move to category → folder" action, so a file can be
    filed into one of the folders already represented in that category."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    dest_dir = str((request.get_json(silent=True) or {}).get("folder", "")).strip()
    if not dest_dir or not os.path.isdir(dest_dir):
        return jsonify({"error": "That folder isn't accessible."}), 400
    old_path = asset["path"]
    if not os.path.exists(old_path):
        return jsonify({"error": "File isn't accessible right now."}), 400
    new_path = os.path.join(dest_dir, os.path.basename(old_path))
    if os.path.normcase(os.path.normpath(new_path)) == os.path.normcase(os.path.normpath(old_path)):
        return jsonify({"ok": True, "path": old_path, "unchanged": True})
    if os.path.exists(new_path):
        return jsonify({"error": "A file with that name already exists in that folder."}), 409
    try:
        shutil.move(old_path, new_path)          # handles cross-drive moves
    except OSError as e:
        return jsonify({"error": f"Couldn't move the file: {e}"}), 500
    store.rename_asset(asset_id, new_path, asset["name"])
    return jsonify({"ok": True, "path": new_path})


@app.post("/api/assets/<int:asset_id>/open-file")
def open_file(asset_id):
    """Open the asset's file with the OS default application (what double-clicking
    it would do). Backs the clickable path in the detail drawer."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    path = asset["path"]
    if not os.path.exists(path):
        return jsonify({"error": "File isn't accessible right now."}), 400
    sysname = platform.system()
    devnull = subprocess.DEVNULL
    try:
        if sysname == "Windows":
            os.startfile(os.path.normpath(path))     # noqa: only exists on Windows
        elif sysname == "Darwin":
            subprocess.Popen(["open", path], stdin=devnull, stdout=devnull, stderr=devnull)
        else:
            subprocess.Popen(["xdg-open", path], stdin=devnull, stdout=devnull, stderr=devnull)
    except Exception as e:
        return jsonify({"error": f"Couldn't open the file: {e}"}), 500
    return jsonify({"ok": True})


def _blend_info(asset):
    """Merge the pure-Python .blend inspection (marked-asset names + missing
    textures) with the exported preview manifest (which assets have a thumbnail
    cached). Returns the dict the drawer renders, or None if not a .blend."""
    if asset["ext"] != ".blend" or not _accessible(asset["path"]):
        return None
    info = thumbs.inspect_blend(asset["path"]) or {
        "count": 0, "assets": [], "missing_textures": []}
    preview_list = thumbs.blend_asset_previews(asset["path"])
    previews = {p["name"]: p for p in preview_list}
    # The render manifest keys previews on Blender's object name; the DNA parse
    # derives names from the raw datablock. They usually agree, but a normalized
    # (case/punctuation-insensitive) index is a safety net so a rendered preview
    # is never hidden by a trivial name difference.
    def _norm(s):
        return re.sub(r"[^a-z0-9]", "", (s or "").lower())
    previews_norm = {_norm(p["name"]): p for p in preview_list}

    # Marked datablocks that have been extracted to their own .blend file get a
    # green tick in the drawer. We match on base name: "bed_01_01" is "owned" if
    # a "bed_01_01.blend" exists anywhere in the library (excluding self).
    self_name = asset["name"].lower()
    blend_names = store.existing_blend_names()
    matched = set()
    for a in info["assets"]:
        preview = previews.get(a["name"]) or previews_norm.get(_norm(a["name"]), {})
        a["has_thumb"] = preview.get("has_thumb", False)
        # The exact manifest key to request the PNG with (may differ from the
        # DNA-parsed display name when the normalized fallback matched).
        a["preview_name"] = preview.get("name", a["name"])
        a["thumb_mtime"] = preview.get("mtime", 0)
        a["preview_source"] = preview.get(
            "preview_source",
            "No rendered asset preview; showing type badge",
        )
        name_l = a["name"].lower()
        a["has_individual"] = name_l in blend_names and name_l != self_name
        if preview:
            matched.add(_norm(preview.get("name", a["name"])))
    # A successful render must never be hidden by a name-match miss (or by the DNA
    # parse coming back empty): surface any manifest preview the loop above didn't
    # already attach to an asset, so what Blender rendered always appears.
    for p in preview_list:
        if p.get("has_thumb") and _norm(p["name"]) not in matched:
            info["assets"].append({
                "name": p["name"], "kind": p.get("kind", "Object"),
                "has_thumb": True, "preview_name": p["name"],
                "thumb_mtime": p.get("mtime", 0),
                "preview_source": p.get("preview_source", ""),
                "has_individual": p["name"].lower() in blend_names
                                  and p["name"].lower() != self_name,
            })
            matched.add(_norm(p["name"]))
    info["previews_ready"] = any(p.get("has_thumb") for p in preview_list)
    # What the main tile preview for this .blend is currently sourced from
    # (embedded thumbnail vs a Hangar render, and which engine) so the drawer can
    # tell the user instead of leaving them guessing.
    info["preview"] = thumbs.preview_source(asset)
    # Keep the file's searchable metadata blob current whenever we inspect it.
    try:
        store.set_blend_meta(
            asset["id"],
            _blend_search_text(info),
            len(info.get("missing_textures") or []),
            info.get("packed_textures"),
            info.get("external_textures"),
            info.get("packed_texture_maps"),
            info.get("packed_hdris"),
            info.get("external_texture_maps"),
            info.get("external_hdris"),
        )
    except Exception:
        pass
    return info


def _blend_search_text(info):
    """Flatten a .blend's marked-asset metadata into one searchable string
    (asset names, tags, authors, catalogs, descriptions) for the search index."""
    parts = []
    for a in (info.get("assets") or []):
        for key in ("name", "author", "catalog", "description"):
            v = a.get(key)
            if v:
                parts.append(str(v))
        for t in (a.get("tags") or []):
            parts.append(str(t))
    # De-dup while preserving order, cap length so a huge scene can't bloat the row.
    seen, out = set(), []
    for p in parts:
        k = p.lower()
        if k not in seen:
            seen.add(k); out.append(p)
    return " ".join(out)[:4000]


# ---- background: index .blend metadata for search -------------------------
_META_LOCK = threading.Lock()
_META_GEN = 0


def _run_meta_index(generation):
    """Inspect every indexed .blend (cheap once inspect_blend is cached) and store
    its aggregated metadata so search reaches inside files the user hasn't opened."""
    try:
        targets = store.blend_meta_targets()
    except Exception:
        return
    for t in targets:
        if generation != _META_GEN:
            return                                   # a newer scan superseded us
        try:
            info = thumbs.inspect_blend(t["path"])
            if info is not None:
                store.set_blend_meta(
                    t["id"],
                    _blend_search_text(info),
                    len(info.get("missing_textures") or []),
                    info.get("packed_textures"),
                    info.get("external_textures"),
                    info.get("packed_texture_maps"),
                    info.get("packed_hdris"),
                    info.get("external_texture_maps"),
                    info.get("external_hdris"),
                )
        except Exception:
            pass
        time.sleep(0.02)                             # stay low-priority


def _start_meta_index():
    global _META_GEN
    with _META_LOCK:
        _META_GEN += 1
        gen = _META_GEN
    threading.Thread(target=_run_meta_index, args=(gen,), daemon=True).start()


@app.get("/api/assets/<int:asset_id>/blend-info")
def blend_info(asset_id):
    """Marked-asset names (+ whether a preview is cached) and missing textures
    for a .blend. Parsed on demand so it's always current."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    info = _blend_info(asset)
    if info is None:
        return jsonify({"error": "Not a reachable .blend file."}), 400
    return jsonify(info), 200, _NO_CACHE


@app.get("/api/assets/<int:asset_id>/blend-asset-thumb")
def blend_asset_thumb(asset_id):
    """Serve one marked datablock's exported preview PNG (by ?name=)."""
    asset = store.get_asset(asset_id)
    if not asset:
        return "", 404, _NO_CACHE
    name = request.args.get("name", "")
    p = thumbs.blend_asset_thumb_path(asset["path"], name) if name else None
    if not p:
        return "", 404, _NO_CACHE
    # URL carries the preview's mtime (?v=), so it's safe to cache for a week and
    # skip the per-image revalidation when reopening a .blend's asset gallery.
    return send_file(str(p), mimetype="image/png", max_age=604800)


@app.post("/api/assets/<int:asset_id>/mark-assets")
def mark_assets(asset_id):
    """Mark this .blend's top-level objects (or collections) as Asset-Browser
    assets, generate per-asset previews, and save the file in place. Modifies
    the source .blend. `target` body field: "objects" (default) | "collections"."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["ext"] != ".blend":
        return jsonify({"error": "Only .blend files can be marked."}), 400
    if not thumbs.blender_available():
        return jsonify({"ok": False, "blender": False,
                        "error": "Blender wasn't found — set its path first."}), 200
    target = (request.get_json(silent=True) or {}).get("target", "objects")
    if target not in ("objects", "collections"):
        target = "objects"
    result = thumbs.mark_blend_assets(asset["path"], target)
    if result.get("ok"):
        # Refresh the cached marked-asset count so the drawer/grid badge updates.
        n = thumbs.count_blend_marked_assets(asset["path"])
        store.save_blend_asset_count(asset_id, n)
        result["blend_assets"] = n
    return jsonify(result), 200


@app.post("/api/assets/<int:asset_id>/unmark-assets")
def unmark_assets(asset_id):
    """Clear Blender Asset-Browser marks from a .blend by datablock type.
    Modifies the source .blend. `target`: objects | collections | materials | all."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["ext"] != ".blend":
        return jsonify({"error": "Only .blend files can be unmarked."}), 400
    if not thumbs.blender_available():
        return jsonify({"ok": False, "blender": False,
                        "error": "Blender wasn't found â€” set its path first."}), 200
    target = (request.get_json(silent=True) or {}).get("target", "collections")
    if target not in ("objects", "collections", "materials", "all"):
        target = "collections"
    result = thumbs.unmark_blend_assets(asset["path"], target)
    if result.get("ok"):
        n = thumbs.count_blend_marked_assets(asset["path"])
        store.save_blend_asset_count(asset_id, n)
        result["blend_assets"] = n
    return jsonify(result), 200


@app.post("/api/assets/<int:asset_id>/pack-textures")
def pack_textures(asset_id):
    """Embed a .blend's external textures into the file and save it in place, so
    the .blend becomes self-contained. Textures missing on disk can't be packed
    and are reported in `failed`. Modifies the source .blend (via Blender)."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["ext"] != ".blend":
        return jsonify({"error": "Only .blend files can pack textures."}), 400
    if not thumbs.blender_available():
        return jsonify({"ok": False, "blender": False,
                        "error": "Blender wasn't found — set its path first."}), 200
    result = thumbs.pack_blend_textures(asset["path"])
    if result.get("ok"):
        # Saving bumps mtime → inspect_blend re-parses; refresh the packed/external/
        # missing counts and the search index.
        _blend_info(asset)
    return jsonify(result), 200


@app.post("/api/assets/<int:asset_id>/asset-meta")
def set_asset_meta(asset_id):
    """Write Asset-Browser metadata (author/description/license/copyright/tags)
    onto one marked datablock in a .blend and save in place. Body: {name, kind,
    author?, description?, license?, copyright?, tags?[]}. Modifies the source."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["ext"] != ".blend":
        return jsonify({"error": "Only .blend assets carry metadata."}), 400
    if not thumbs.blender_available():
        return jsonify({"ok": False, "blender": False,
                        "error": "Blender wasn't found — set its path first."}), 200
    body = request.get_json(silent=True) or {}
    name = (body.get("name") or "").strip()
    kind = (body.get("kind") or "Object").strip()
    if not name:
        return jsonify({"error": "Which asset? (missing name)"}), 400
    meta = {k: body.get(k, "") for k in ("author", "description", "license", "copyright")}
    tags = body.get("tags")
    if isinstance(tags, list):
        meta["tags"] = [str(t).strip() for t in tags if str(t).strip()]
    result = thumbs.write_blend_asset_meta(asset["path"], name, kind, meta)
    if result.get("ok"):
        # Saving the .blend bumps its mtime, so inspect_blend re-parses; refresh the
        # search index and hand back the updated per-asset info.
        info = _blend_info(asset)
        if info is not None:
            result["assets"] = info.get("assets", [])
    return jsonify(result), 200


@app.post("/api/assets/<int:asset_id>/extract-asset")
def extract_asset(asset_id):
    """Save one marked datablock out to its own .blend next to the source file,
    then index it so it appears in the library (and lights its green tick).
    Body: {"name": "<datablock name>", "kind": "Object"|"Collection"}."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["ext"] != ".blend":
        return jsonify({"error": "Only .blend files can be extracted from."}), 400
    if not thumbs.blender_available():
        return jsonify({"ok": False, "blender": False,
                        "error": "Blender wasn't found — set its path first."}), 200
    body = request.get_json(silent=True) or {}
    name = str(body.get("name", "")).strip()
    kind = body.get("kind", "Object")
    if not name:
        return jsonify({"error": "No asset name given."}), 400
    if kind not in ("Object", "Collection"):
        kind = "Object"
    # Sanitise the datablock name into a safe sibling filename.
    safe = "".join("_" if c in '/\\:*?"<>|' else c for c in name).strip()
    if not safe:
        return jsonify({"error": "That asset name can't be used as a filename."}), 400
    out_path = os.path.join(os.path.dirname(asset["path"]), safe + ".blend")
    if os.path.exists(out_path):
        return jsonify({"error": f"“{safe}.blend” already exists here."}), 409
    result = thumbs.extract_blend_asset(asset["path"], name, kind, out_path)
    if not result.get("ok"):
        return jsonify(result), 200
    # Index the new file immediately so the library + green tick update without
    # waiting for a rescan.
    try:
        st = os.stat(out_path)
        store.upsert_asset({
            "path": out_path, "name": safe, "ext": ".blend",
            "kind": scanner.EXT_KIND.get(".blend", "model"),
            "size": st.st_size, "mtime": st.st_mtime,
        })
    except Exception:
        pass
    result["extracted_name"] = safe
    return jsonify(result), 200


def _safe_blend_stem(name):
    safe = "".join("_" if c in '/\\:*?"<>|' else c for c in str(name or "")).strip()
    safe = re.sub(r"\s+", " ", safe).strip(" .")
    return safe or "asset"


def _bulk_extract_output_dir(asset):
    stem = _safe_blend_stem(asset.get("name") or Path(asset["path"]).stem)
    return os.path.join(os.path.dirname(asset["path"]), stem)


def _bulk_extract_entries(asset, only_missing=True):
    info = _blend_info(asset)
    if not info:
        return [], "This .blend could not be inspected."
    existing_names = store.existing_blend_names()
    out_dir = _bulk_extract_output_dir(asset)
    used = set()
    entries = []
    for item in info.get("assets") or []:
        kind = item.get("kind") or "Object"
        if kind not in ("Object", "Collection", "Material"):
            continue
        name = (item.get("name") or "").strip()
        if not name:
            continue
        if only_missing and item.get("has_individual"):
            continue
        if only_missing and name.lower() in existing_names:
            continue
        base = _safe_blend_stem(name)
        candidate = base
        n = 2
        while candidate.lower() in used:
            candidate = f"{base}_{n}"
            n += 1
        used.add(candidate.lower())
        out_path = os.path.join(out_dir, candidate + ".blend")
        if only_missing and os.path.exists(out_path):
            continue
        entries.append({"name": name, "kind": kind, "out_path": out_path})
    return entries, ""


def _run_bulk_extract(asset, entries, categories):
    def progress(update):
        update = update or {}
        _blend_extract_update(
            done_count=update.get("done", BLEND_EXTRACT.get("done_count", 0)),
            total=update.get("total", BLEND_EXTRACT.get("total", 0)),
            current=update.get("current", BLEND_EXTRACT.get("current", "")),
        )

    try:
        result = thumbs.extract_blend_assets_bulk(asset["path"], entries, progress=progress)
        indexed = 0
        if result.get("ok"):
            for row in result.get("results") or []:
                if not row.get("ok"):
                    continue
                out_path = row.get("path")
                try:
                    st = os.stat(out_path)
                    aid = store.upsert_asset({
                        "path": out_path,
                        "name": Path(out_path).stem,
                        "ext": ".blend",
                        "kind": scanner.EXT_KIND.get(".blend", "model"),
                        "size": st.st_size,
                        "mtime": st.st_mtime,
                        "author": asset.get("author") or "",
                    })
                    store.replace_asset_categories(aid, categories)
                    indexed += 1
                except Exception:
                    pass
            result["indexed"] = indexed
        _blend_extract_update(
            running=False, done=True, error=None if result.get("ok") else result.get("error"),
            result=result, done_count=result.get("created", 0),
            total=len(entries), current="", created=result.get("created", 0),
            failed=result.get("failed", 0), skipped=result.get("skipped", 0),
        )
    except Exception as e:
        _blend_extract_update(running=False, done=False, error=str(e), current="")


@app.post("/api/assets/<int:asset_id>/extract-assets")
def extract_assets_bulk(asset_id):
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["ext"] != ".blend":
        return jsonify({"error": "Only .blend files can be extracted from."}), 400
    if not thumbs.blender_available():
        return jsonify({"ok": False, "blender": False,
                        "error": "Blender wasn't found - set its path first."}), 200
    body = request.get_json(silent=True) or {}
    only_missing = body.get("only_missing", True) is not False
    entries, error = _bulk_extract_entries(asset, only_missing=only_missing)
    if error:
        return jsonify({"ok": False, "error": error}), 200
    if not entries:
        return jsonify({"ok": True, "running": False,
                        "result": {"ok": True, "created": 0, "failed": 0, "skipped": 0,
                                   "indexed": 0, "results": []}})
    out_dir = _bulk_extract_output_dir(asset)
    with BLEND_EXTRACT_LOCK:
        if BLEND_EXTRACT.get("running"):
            return jsonify({"ok": True, "running": True, "status": dict(BLEND_EXTRACT)})
        BLEND_EXTRACT.update({
            "running": True, "done": False, "error": None, "result": None,
            "asset_id": asset_id, "source": asset["path"], "output_dir": out_dir,
            "started_at": time.time(), "updated_at": time.time(),
            "done_count": 0, "total": len(entries), "current": "",
            "created": 0, "failed": 0, "skipped": 0,
        })
    threading.Thread(
        target=_run_bulk_extract,
        args=(asset, entries, list(asset.get("categories") or [])),
        daemon=True,
    ).start()
    return jsonify({"ok": True, "running": True, "status": _blend_extract_snapshot()})


@app.get("/api/assets/<int:asset_id>/extract-assets/status")
def extract_assets_bulk_status(asset_id):
    st = _blend_extract_snapshot()
    if st.get("asset_id") not in (None, asset_id):
        return jsonify({"ok": True, "running": False})
    return jsonify({"ok": True, **st})


@app.post("/api/assets/<int:asset_id>/generate-asset-previews")
def generate_asset_previews(asset_id):
    """Render a 256×256 EEVEE thumbnail for each marked mesh object in a .blend
    and cache them. Non-destructive — never modifies the source file."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["ext"] != ".blend":
        return jsonify({"error": "Only .blend files are supported."}), 400
    if not thumbs.blender_available():
        return jsonify({"ok": False, "blender": False,
                        "error": "Blender wasn't found — set its path first."}), 200
    result = thumbs.generate_blend_asset_previews(asset["path"])
    return jsonify(result), 200


@app.post("/api/open-data-dir")
def open_data_dir():
    """Open Hangar's data folder (~/.hangar: SQLite index, thumbnail cache,
    Blender queue) in the OS file manager so the user can inspect it."""
    folder = str(store.DATA_DIR)
    sysname = platform.system()
    try:
        if sysname == "Darwin":
            subprocess.run(["open", folder], check=False)
        elif sysname == "Windows":
            subprocess.run(["explorer", os.path.normpath(folder)], check=False)
        else:
            subprocess.run(["xdg-open", folder], check=False)
    except Exception as e:
        return jsonify({"error": f"Couldn't open the folder: {e}"}), 500
    return jsonify({"ok": True, "path": folder})


def _queue_blender(entry):
    """Append one instruction to the Blender bridge queue file."""
    entry.setdefault("ts", time.time())
    with open(BLENDER_QUEUE, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry) + "\n")


def _import_entry(asset, place_at_cursor=False, mode="append"):
    # "mode" only matters for .blend (Append copies the datablock in; Link keeps
    # a live reference to the source file, like Blender's own Asset Browser
    # drag-drop) — the bridge ignores it for every other format.
    if mode not in ("append", "link"):
        mode = "append"
    return {"action": "import", "path": asset["path"], "ext": asset["ext"],
            "place_at_cursor": bool(place_at_cursor), "mode": mode}


def _material_entry(asset, to_selection=True):
    """Assemble an apply_material queue entry from an asset's texture set."""
    members = store.set_members(asset["id"]) or [asset]
    maps = {}
    for m in members:
        role = (m.get("map_role") or "").strip()
        if role and role != "other" and role not in maps:
            maps[role] = m["path"]
    if not maps:  # lone texture with no recognised role — use it as base colour
        maps["diffuse"] = asset["path"]
    # set_key is "folder|basename"; the basename is the nicer material name.
    name = (asset.get("set_key") or asset["name"]).split("|")[-1]
    return {"action": "apply_material", "name": name, "maps": maps,
            "to_selection": bool(to_selection)}


def _hdri_entry(asset, strength=1.0):
    return {"action": "set_world_hdri", "path": asset["path"],
            "strength": float(strength)}


@app.post("/api/assets/<int:asset_id>/send-blender")
def send_blender(asset_id):
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["kind"] != "model":
        return jsonify({"error": "Only model files can be sent to Blender."}), 400
    data = request.get_json(silent=True) or {}
    _queue_blender(_import_entry(asset, data.get("place_at_cursor", False),
                                 data.get("mode", "append")))
    return jsonify({"ok": True, "queued": asset["name"]})


# Per-extension Blender import operators, newest-API first with an older
# fallback (4.x renamed several to the `wm.*_import` family). A .blend is opened
# directly and never appears here.
_IMPORT_OPS = {
    ".fbx":  ["bpy.ops.import_scene.fbx(filepath=P)"],
    ".obj":  ["bpy.ops.wm.obj_import(filepath=P)", "bpy.ops.import_scene.obj(filepath=P)"],
    ".gltf": ["bpy.ops.import_scene.gltf(filepath=P)"],
    ".glb":  ["bpy.ops.import_scene.gltf(filepath=P)"],
    ".stl":  ["bpy.ops.wm.stl_import(filepath=P)", "bpy.ops.import_mesh.stl(filepath=P)"],
    ".ply":  ["bpy.ops.wm.ply_import(filepath=P)", "bpy.ops.import_mesh.ply(filepath=P)"],
    ".dae":  ["bpy.ops.wm.collada_import(filepath=P)"],
    ".usd":  ["bpy.ops.wm.usd_import(filepath=P)"],
    ".usda": ["bpy.ops.wm.usd_import(filepath=P)"],
    ".usdc": ["bpy.ops.wm.usd_import(filepath=P)"],
    ".usdz": ["bpy.ops.wm.usd_import(filepath=P)"],
}


def _blender_import_expr(ext, path):
    """A --python-expr script that imports `path` into a fresh Blender session,
    trying each operator until one succeeds (Blender-version tolerance). Returns
    None for an extension Blender can't import on its own."""
    ops = _IMPORT_OPS.get(ext)
    if not ops:
        return None
    lines = ["import bpy", f"P = {path!r}", "ok = False"]
    for op in ops:
        lines += ["if not ok:", "    try:", f"        {op}", "        ok = True",
                  "    except Exception as e:", "        print('Hangar import failed:', e)"]
    return "\n".join(lines)


@app.post("/api/assets/<int:asset_id>/open-blender")
def open_blender(asset_id):
    """Launch Blender on this asset: a .blend opens directly; any other model
    opens a fresh Blender and imports it. Unlike send-blender (which needs the
    add-on running in an already-open Blender), this starts Blender itself."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["kind"] != "model":
        return jsonify({"error": "Only model files can be opened in Blender."}), 400
    blender = thumbs.find_blender()
    if not blender:
        return jsonify({"error": "Blender not found — set its path first.",
                        "need_blender": True}), 400
    ext = (asset["ext"] or "").lower()
    devnull = subprocess.DEVNULL
    try:
        if ext == ".blend":
            subprocess.Popen([blender, asset["path"]],
                             stdin=devnull, stdout=devnull, stderr=devnull,
                             **thumbs._no_window())
        else:
            expr = _blender_import_expr(ext, asset["path"])
            if not expr:
                return jsonify({"error": f"Blender can't open {ext} directly."}), 400
            subprocess.Popen([blender, "--python-expr", expr],
                             stdin=devnull, stdout=devnull, stderr=devnull,
                             **thumbs._no_window())
    except Exception as e:
        return jsonify({"error": f"Couldn't launch Blender: {e}"}), 500
    return jsonify({"ok": True, "opened": asset["name"]})


@app.post("/api/assets/<int:asset_id>/send-material")
def send_material(asset_id):
    """Send a texture set to Blender as a ready-built Principled-BSDF material.

    Gathers every map in the asset's texture set (diffuse/roughness/normal/…)
    and hands the role→path mapping to the bridge addon, which wires the node
    graph and (by default) applies it to the current selection.
    """
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["kind"] not in ("texture", "material"):
        return jsonify({"error": "Only textures or materials can be sent as a material."}), 400
    data = request.get_json(silent=True) or {}
    entry = _material_entry(asset, data.get("to_selection", True))
    _queue_blender(entry)
    return jsonify({"ok": True, "maps": sorted(entry["maps"].keys())})


@app.post("/api/assets/<int:asset_id>/send-hdri")
def send_hdri(asset_id):
    """Set an HDRI as the Blender scene's world/environment lighting."""
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["kind"] != "hdri":
        return jsonify({"error": "Only HDRIs can be set as world lighting."}), 400
    data = request.get_json(silent=True) or {}
    _queue_blender(_hdri_entry(asset, data.get("strength", 1.0)))
    return jsonify({"ok": True})


@app.post("/api/assets/batch/send-blender")
def batch_send_blender():
    """Send a multi-selection to Blender in one go. Each asset is dispatched by
    kind: models import, textures/materials build a material, HDRIs set the
    world. Texture maps that belong to the same set are sent once, as one
    material, rather than per-map."""
    data = request.get_json(force=True)
    ids = [int(i) for i in data.get("ids", []) if str(i).isdigit()]
    if not ids:
        return jsonify({"error": "ids required"}), 400
    counts = {"model": 0, "material": 0, "hdri": 0, "skipped": 0}
    seen_sets = set()  # collapse a selected texture set to a single material
    for aid in ids:
        asset = store.get_asset(aid)
        if not asset:
            counts["skipped"] += 1
            continue
        kind = asset["kind"]
        if kind == "model":
            _queue_blender(_import_entry(asset))
            counts["model"] += 1
        elif kind in ("texture", "material"):
            key = asset.get("set_key") or f"id:{aid}"
            if key in seen_sets:
                continue
            seen_sets.add(key)
            _queue_blender(_material_entry(asset))
            counts["material"] += 1
        elif kind == "hdri":
            _queue_blender(_hdri_entry(asset))
            counts["hdri"] += 1
        else:
            counts["skipped"] += 1
    return jsonify({"ok": True, **counts})


@app.post("/api/assets/<int:asset_id>/render-blend")
@app.post("/api/assets/<int:asset_id>/render")
def render_model_preview(asset_id):
    asset = store.get_asset(asset_id)
    if not asset:
        return jsonify({"error": "Asset not found."}), 404
    if asset["kind"] != "model" or asset["ext"] not in thumbs.BLENDER_RENDER_EXTS:
        return jsonify({"error": "This file can't be rendered by Blender."}), 400
    if not thumbs.blender_available():
        return jsonify({
            "blender": False,
            "error": "Blender wasn't found. Click “Set Blender path” and "
                     "point Hangar at your blender executable.",
        }), 200
    # Auto-triggered renders (drawer open, background tile fill) don't repeat an
    # attempt that already failed for this exact file state; the explicit
    # "Render preview" button sends force=1 to try again regardless.
    force = bool((request.get_json(silent=True) or {}).get("force"))
    if not force:
        fail = thumbs.get_thumb_failure(asset)
        if fail:
            return jsonify({
                "blender": True, "cached_failure": True,
                "error": fail.get("reason") or "A previous render attempt failed.",
                "log": str(thumbs.RENDER_LOG),
            }), 200
    path = thumbs.render_model_preview(asset)
    if not path:
        return jsonify({
            "blender": True,
            "error": thumbs.LAST_RENDER_ERROR or "Render didn't produce an image.",
            "log": str(thumbs.RENDER_LOG),
        }), 200
    return jsonify({"ok": True})


# ---- batch preview regeneration -------------------------------------------
# Right-click → "Regenerate previews" on a multi-selection. A POOL of up to
# RENDER_WORKERS background threads drains the queue, each running its own Blender
# render concurrently, and reports progress through /status so the status bar
# shows live feedback. Firing another selection while one is running APPENDS to
# the queue (total grows, pool tops up) — it doesn't get rejected.
REGEN = {"running": False, "done": 0, "total": 0, "ok": 0, "failed": 0,
         "current": "", "last_error": "", "finished_at": 0}
REGEN_LOCK = threading.Lock()
REGEN_QUEUE = []          # pending asset ids, drained concurrently by the pool
REGEN_ACTIVE = 0          # live LOCAL worker threads

# ---- render farm (LAN/Tailscale workers sharing the same queue) ------------
# Remote workers (other machines that can see the same asset paths, e.g. the NAS
# over Tailscale) claim chunks off REGEN_QUEUE, render locally and post the JPEG
# back. They share the queue with the local pool, so progress accounting and the
# status bar cover both. All farm state lives under REGEN_LOCK with the queue.
FARM = {}                 # worker_id -> {name, gpu, last_seen, done, failed}
FARM_LEASES = {}          # asset_id -> {"worker": id, "ts": float}
FARM_LOCAL_ONLY = set()   # ids a remote couldn't reach (path not visible) → local
FARM_CHUNK = 30           # jobs handed out per claim (tunable from the UI)
FARM_TOKEN = os.environ.get("HANGAR_FARM_TOKEN", "")
LEASE_TIMEOUT = 300       # requeue a job if its worker goes silent this long


def _regen_maybe_finish():
    """Caller holds REGEN_LOCK. The run is done only when the queue is empty, no
    local worker is rendering, AND no farm worker has an outstanding lease."""
    if (REGEN["running"] and not REGEN_QUEUE
            and REGEN_ACTIVE == 0 and not FARM_LEASES):
        REGEN.update(running=False, current="", finished_at=time.time())


def _regen_topup_locked():
    """Caller holds REGEN_LOCK. Returns how many local workers to spawn to cover
    the pending queue (capped at RENDER_WORKERS). Start the threads outside the
    lock."""
    global REGEN_ACTIVE
    want = min(RENDER_WORKERS, len(REGEN_QUEUE))
    n = max(0, want - REGEN_ACTIVE)
    REGEN_ACTIVE += n
    return n


def _regen_worker():
    global REGEN_ACTIVE
    while True:
        with REGEN_LOCK:
            if not REGEN_QUEUE:
                # Decrement and the queue-empty check happen under the SAME lock
                # as batch_render's top-up, so a late append can never strand
                # work: either we still see it here, or batch_render sees
                # running=False and starts a fresh pool.
                REGEN_ACTIVE -= 1
                _regen_maybe_finish()
                return
            aid = REGEN_QUEUE.pop(0)
        asset = store.get_asset(aid)
        ok = False
        err = ""
        if not asset:
            err = f"Asset {aid} not found."
        elif asset["kind"] != "model" or asset["ext"] not in thumbs.BLENDER_RENDER_EXTS:
            err = f"Can't render {asset.get('path', aid)}"
        elif not thumbs.blender_available():
            err = "Blender not found — set its path in settings."
        else:
            with REGEN_LOCK:
                REGEN["current"] = asset["path"]
            try:
                if thumbs.render_model_preview(asset):
                    ok = True
                else:
                    err = (thumbs.LAST_RENDER_ERROR
                           or "Render produced no image") + f"  [{asset['path']}]"
            except Exception as e:
                err = f"{e}  [{asset['path']}]"
        with REGEN_LOCK:
            REGEN["done"] += 1
            if ok:
                REGEN["ok"] += 1
            else:
                REGEN["failed"] += 1
                REGEN["last_error"] = err
        time.sleep(0.02)              # tiny yield so the UI stays responsive


@app.post("/api/assets/batch/render")
def batch_render():
    global REGEN_ACTIVE
    data = request.get_json(force=True)
    ids = data.get("ids") or []
    if not ids:
        return jsonify({"ok": False, "error": "No assets selected."}), 200
    if not thumbs.blender_available():
        return jsonify({"ok": False, "blender": False,
                        "error": "Blender wasn't found. Set its path in settings "
                                 "to regenerate previews."}), 200
    with REGEN_LOCK:
        fresh = not REGEN["running"]
        if fresh:
            # Previous run (if any) is finished — start counters over.
            REGEN.update(running=True, done=0, total=0, ok=0, failed=0,
                         current="", last_error="", finished_at=0)
            REGEN_QUEUE.clear()
        REGEN_QUEUE.extend(ids)
        REGEN["total"] += len(ids)
        total = REGEN["total"]
        # Top the local pool up (capped at RENDER_WORKERS). Remote farm workers,
        # if any are connected, also claim from this same queue.
        to_start = _regen_topup_locked()
    for _ in range(to_start):
        threading.Thread(target=_regen_worker, daemon=True).start()
    return jsonify({"ok": True, "count": len(ids), "total": total,
                    "queued": not fresh, "workers": RENDER_WORKERS})


@app.get("/api/assets/batch/render/status")
def batch_render_status():
    now = time.time()
    with REGEN_LOCK:
        s = dict(REGEN)
        s["farm_workers"] = sum(
            1 for w in FARM.values() if now - w.get("last_seen", 0) < LEASE_TIMEOUT)
        s["farm_inflight"] = len(FARM_LEASES)
    s["pct"] = round(100 * s["done"] / s["total"]) if s["total"] else 0
    return jsonify(s)


# ---- render-farm coordinator endpoints ------------------------------------
def _farm_authed():
    supplied = request.headers.get("X-Hangar-Farm-Token", "")
    if FARM_TOKEN:
        return supplied == FARM_TOKEN
    # Keep single-machine usage zero-config, but don't accept unauthenticated
    # render-farm calls from LAN/Tailscale clients.
    remote = request.remote_addr or ""
    return remote in ("127.0.0.1", "::1", "localhost")


def _farm_touch_locked(wid):
    """Refresh a worker's last_seen and keep all its in-flight leases alive — any
    contact from a worker proves it's still chewing through its chunk."""
    now = time.time()
    w = FARM.get(wid)
    if w is not None:
        w["last_seen"] = now
    for v in FARM_LEASES.values():
        if v["worker"] == wid:
            v["ts"] = now


@app.post("/api/farm/register")
def farm_register():
    if not _farm_authed():
        return jsonify({"ok": False, "error": "bad token"}), 403
    d = request.get_json(force=True)
    wid = (d.get("worker_id") or "").strip()
    if not wid:
        return jsonify({"ok": False, "error": "worker_id required"}), 200
    with REGEN_LOCK:
        w = FARM.setdefault(wid, {"done": 0, "failed": 0})
        w.update(name=d.get("name") or wid, gpu=d.get("gpu") or "?",
                 last_seen=time.time())
    return jsonify({"ok": True, "lease_timeout": LEASE_TIMEOUT, "chunk": FARM_CHUNK})


@app.post("/api/farm/claim")
def farm_claim():
    if not _farm_authed():
        return jsonify({"ok": False, "error": "bad token"}), 403
    wid = (request.get_json(force=True).get("worker_id") or "").strip()
    jobs = []
    with REGEN_LOCK:
        if wid not in FARM:
            return jsonify({"ok": False, "error": "register first"}), 200
        _farm_touch_locked(wid)
        taken, skipped = [], []
        while REGEN_QUEUE and len(taken) < FARM_CHUNK:
            aid = REGEN_QUEUE.pop(0)
            (skipped if aid in FARM_LOCAL_ONLY else taken).append(aid)
        for aid in reversed(skipped):     # local-only — leave for the local pool
            REGEN_QUEUE.insert(0, aid)
        now = time.time()
        for aid in taken:
            asset = store.get_asset(aid)
            if asset:
                FARM_LEASES[aid] = {"worker": wid, "ts": now}
                jobs.append({"id": aid, "path": asset["path"], "ext": asset["ext"]})
            elif REGEN["running"]:        # unknown asset — count it off
                REGEN["done"] += 1
                REGEN["failed"] += 1
        # Local-only items may have been left behind with no local worker running.
        to_start = _regen_topup_locked()
        _regen_maybe_finish()
    for _ in range(to_start):
        threading.Thread(target=_regen_worker, daemon=True).start()
    return jsonify({"ok": True, "jobs": jobs})


@app.post("/api/farm/result/<int:asset_id>")
def farm_result(asset_id):
    if not _farm_authed():
        return jsonify({"ok": False, "error": "bad token"}), 403
    wid = request.args.get("worker", "")
    data = request.get_data()             # raw JPEG bytes
    asset = store.get_asset(asset_id)
    saved = False
    if asset and data:
        try:
            saved = thumbs.save_thumbnail_bytes(asset, data)
        except Exception:
            saved = False
    with REGEN_LOCK:
        lease = FARM_LEASES.pop(asset_id, None)
        _farm_touch_locked(wid)
        w = FARM.get(wid)
        if lease is not None:
            REGEN["done"] += 1
            if saved:
                REGEN["ok"] += 1
                if w:
                    w["done"] = w.get("done", 0) + 1
            else:
                REGEN["failed"] += 1
                if w:
                    w["failed"] = w.get("failed", 0) + 1
                REGEN["last_error"] = f"farm result not saved for asset {asset_id}"
        _regen_maybe_finish()
    return jsonify({"ok": saved})


@app.post("/api/farm/fail/<int:asset_id>")
def farm_fail(asset_id):
    if not _farm_authed():
        return jsonify({"ok": False, "error": "bad token"}), 403
    wid = request.args.get("worker", "")
    reason = (request.get_json(silent=True) or {}).get("reason", "")
    to_start = 0
    with REGEN_LOCK:
        lease = FARM_LEASES.pop(asset_id, None)
        _farm_touch_locked(wid)
        w = FARM.get(wid)
        if reason == "unreachable":
            # The remote can't see this path (e.g. a local-drive asset) — hand it
            # back for LOCAL rendering only so it doesn't bounce around the farm.
            FARM_LOCAL_ONLY.add(asset_id)
            REGEN_QUEUE.append(asset_id)
            to_start = _regen_topup_locked()
        elif lease is not None:
            REGEN["done"] += 1
            REGEN["failed"] += 1
            if w:
                w["failed"] = w.get("failed", 0) + 1
            REGEN["last_error"] = f"farm: {reason or 'render failed'} [asset {asset_id}]"
        _regen_maybe_finish()
    for _ in range(to_start):
        threading.Thread(target=_regen_worker, daemon=True).start()
    return jsonify({"ok": True})


@app.get("/api/farm/workers")
def farm_workers():
    now = time.time()
    with REGEN_LOCK:
        workers = [{
            "id": wid, "name": w.get("name", wid), "gpu": w.get("gpu", "?"),
            "done": w.get("done", 0), "failed": w.get("failed", 0),
            "claimed": sum(1 for v in FARM_LEASES.values() if v["worker"] == wid),
            "online": (now - w.get("last_seen", 0)) < LEASE_TIMEOUT,
        } for wid, w in FARM.items()]
        chunk = FARM_CHUNK
    workers.sort(key=lambda x: (not x["online"], x["name"]))
    return jsonify({"workers": workers, "chunk": chunk, "token_required": bool(FARM_TOKEN)})


@app.post("/api/farm/chunk")
def farm_set_chunk():
    global FARM_CHUNK
    try:
        n = int(request.get_json(force=True).get("chunk"))
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "chunk must be a number"}), 200
    with REGEN_LOCK:
        FARM_CHUNK = max(1, min(500, n))
        chunk = FARM_CHUNK
    return jsonify({"ok": True, "chunk": chunk})


# Source modules a standalone render worker needs. Resolved from BASE_DIR so the
# bundle works both from source and from the frozen build (added via --add-data).
_WORKER_BUNDLE_FILES = ["worker_main.py", "worker.py", "store.py", "thumbs.py", "scanner.py"]


def _worker_run_bat(coord, token):
    tok = f" --token {token}" if token else ""
    return ("@echo off\r\n"
            "REM Hangar render worker - needs Python 3.10+ and Blender installed.\r\n"
            "pip install -r requirements.txt\r\n"
            f"python worker_main.py --coordinator {coord}{tok}\r\n"
            "pause\r\n")


def _worker_run_sh(coord, token):
    tok = f" --token {token}" if token else ""
    return ("#!/usr/bin/env bash\n"
            "# Hangar render worker - needs Python 3.10+ and Blender installed.\n"
            "set -e\n"
            'cd "$(dirname "$0")"\n'
            "pip install -r requirements.txt\n"
            f"exec python3 worker_main.py --coordinator {coord}{tok}\n")


def _worker_readme(coord, token):
    tok = f"Farm token: {token}\n" if token else ""
    return (
        "Hangar render worker\n====================\n\n"
        "Runs on another machine to help Hangar generate previews. It must be\n"
        "able to SEE THE SAME ASSET PATHS as Hangar (e.g. the NAS share over\n"
        "Tailscale) and have Blender installed.\n\n"
        "Requirements: Python 3.10+, Blender, and `pip install -r requirements.txt`.\n\n"
        f"Coordinator (this Hangar): {coord}\n{tok}\n"
        "Run it:\n"
        "  Windows:      double-click run.bat\n"
        "  macOS/Linux:  ./run.sh\n\n"
        "Or manually:\n"
        f"  python worker_main.py --coordinator {coord}\n\n"
        "It registers, claims chunks of render jobs, renders each with Blender,\n"
        "and posts the JPEG back. Leave it running; Ctrl+C to stop.\n")


@app.get("/api/farm/worker-download")
def farm_worker_download():
    """Bundle the standalone render worker (source modules + run scripts + readme,
    pre-filled with this Hangar's address) into a zip to copy onto a remote
    machine. Far lighter than shipping the whole GUI app."""
    import io
    import zipfile
    coord = request.host_url.rstrip("/")
    missing = []
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for f in _WORKER_BUNDLE_FILES:
            p = os.path.join(BASE_DIR, f)
            if os.path.exists(p):
                z.write(p, f"HangarWorker/{f}")
            else:
                missing.append(f)
        z.writestr("HangarWorker/requirements.txt", "Pillow>=10.0\nzstandard>=0.21\n")
        z.writestr("HangarWorker/run.bat", _worker_run_bat(coord, FARM_TOKEN))
        sh = zipfile.ZipInfo("HangarWorker/run.sh")
        sh.external_attr = 0o755 << 16            # keep the +x bit on unzip
        z.writestr(sh, _worker_run_sh(coord, FARM_TOKEN))
        z.writestr("HangarWorker/README.txt", _worker_readme(coord, FARM_TOKEN))
    if missing:
        app.logger.warning("worker bundle missing source files "
                           "(frozen build needs --add-data): %s", missing)
    buf.seek(0)
    return send_file(buf, mimetype="application/zip", as_attachment=True,
                     download_name="HangarWorker.zip")


def _farm_reaper():
    """Requeue jobs whose worker has gone silent past the lease timeout, and make
    sure the local pool is running to pick them up. Runs forever in the background."""
    while True:
        time.sleep(15)
        to_start = 0
        with REGEN_LOCK:
            now = time.time()
            stale = [aid for aid, v in FARM_LEASES.items()
                     if now - v["ts"] > LEASE_TIMEOUT]
            for aid in stale:
                del FARM_LEASES[aid]
                REGEN_QUEUE.append(aid)
            if stale:
                REGEN["last_error"] = f"requeued {len(stale)} stalled farm job(s)"
                to_start = _regen_topup_locked()
            _regen_maybe_finish()
        for _ in range(to_start):
            threading.Thread(target=_regen_worker, daemon=True).start()


threading.Thread(target=_farm_reaper, daemon=True).start()


@app.post("/api/settings/blender")
def set_blender():
    """Set (or clear) the Blender executable path used for previews."""
    data = request.get_json(force=True)
    ok, resolved = thumbs.set_blender_path(data.get("path", ""))
    if not ok:
        return jsonify({"ok": False,
                        "error": "That path doesn't exist."}), 200
    return jsonify({"ok": True, "blender": resolved,
                    "available": thumbs.blender_available()})


# ---- in-app updater -------------------------------------------------------
# Checks GitHub Releases, downloads + extracts the new build to a SIBLING folder
# (never overwrites the running install, so a failed update can't brick it), then
# reveals/launches it. The new instance binds a free port (see desktop.py), so it
# can run alongside the old one.
GITHUB_REPO = "4s0ck3t/Hangar"
UPDATE = {"running": False, "pct": 0, "done": False, "path": None,
          "folder": None, "exe": None, "error": None, "stage": None}
UPDATE_LOCK = threading.Lock()

_RELEASE_CACHE: dict = {}          # {"data": ..., "ts": float}
_RELEASE_CACHE_TTL = 6 * 3600      # automatic checks re-fetch at most every 6h
_RELEASE_MANUAL_COOLDOWN = 10 * 60 # button clicks can refresh at most every 10m


def _cached_release(max_age=None):
    now = time.time()
    cached = _RELEASE_CACHE.get("data")
    ts = float(_RELEASE_CACHE.get("ts") or 0)
    if cached and (max_age is None or now - ts < max_age):
        return cached, ts
    raw = store.get_setting("update_latest_release_json", "")
    raw_ts = float(store.get_setting("update_latest_release_ts", "0") or 0)
    if not raw:
        return None, 0
    if max_age is not None and now - raw_ts >= max_age:
        return None, raw_ts
    try:
        data = json.loads(raw)
    except Exception:
        return None, raw_ts
    _RELEASE_CACHE["data"] = data
    _RELEASE_CACHE["ts"] = raw_ts
    return data, raw_ts


def _remember_release(data):
    now = time.time()
    _RELEASE_CACHE["data"] = data
    _RELEASE_CACHE["ts"] = now
    try:
        store.set_setting("update_latest_release_json", json.dumps(data))
        store.set_setting("update_latest_release_ts", str(now))
    except Exception:
        pass


def _version_tuple(s):
    import re
    nums = re.findall(r"\d+", s or "")
    return tuple(int(n) for n in nums) if nums else (0,)


def _fetch_latest_release(force=False, min_interval=0):
    import urllib.request
    now = time.time()
    cached, ts = _cached_release(None if force else _RELEASE_CACHE_TTL)
    if cached and not force:
        return cached
    if cached and min_interval and now - ts < min_interval:
        cached = dict(cached)
        cached["_hangar_cached"] = True
        cached["_hangar_retry_after"] = int(max(1, min_interval - (now - ts)))
        return cached
    url = f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest"
    req = urllib.request.Request(url, headers={
        "User-Agent": "Hangar-updater",
        "Accept": "application/vnd.github+json",
    })
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except Exception:
        fallback, _ts = _cached_release(None)
        if fallback:
            fallback = dict(fallback)
            fallback["_hangar_cached"] = True
            fallback["_hangar_stale"] = True
            return fallback
        raise
    _remember_release(data)
    return data


def _install_dir():
    """The running frozen install's root folder (contains Hangar.exe/_internal),
    or None outside a frozen build (dev runs have no install to overlay onto)."""
    if not getattr(sys, "frozen", False):
        return None
    return os.path.dirname(sys.executable)


def _local_runtime_sig():
    """This install's runtime signature, written by CI into _internal/runtime_sig.txt
    at build time. None for dev runs or any install that predates this feature —
    both cases fall back to a full download, which is always safe."""
    d = _install_dir()
    if not d:
        return None
    p = os.path.join(d, "_internal", "runtime_sig.txt")
    try:
        with open(p, "r", encoding="utf-8") as fh:
            return fh.read().strip() or None
    except Exception:
        return None


def _fetch_update_manifest(rel):
    """Fetch+parse the small update-manifest.json release asset (runtime_sig +
    app/full asset names+sizes). Returns None if the release predates this
    feature (e.g. an older tag, or the Linux build which doesn't publish one) —
    callers must treat that as "no delta available", not an error."""
    import urllib.request
    asset = next((a for a in rel.get("assets", [])
                  if (a.get("name") or "") == "update-manifest.json"), None)
    if not asset:
        return None
    url = asset.get("browser_download_url")
    if not url:
        return None
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Hangar-updater"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def _downloads_dir():
    home = os.path.expanduser("~")
    dl = os.path.join(home, "Downloads")
    if os.path.isdir(dl):
        return dl
    return home if os.path.isdir(home) else str(store.DATA_DIR)


def _reveal_path(path):
    sysname = platform.system()
    try:
        if sysname == "Windows":
            subprocess.run(["explorer", "/select,", os.path.normpath(path)], check=False)
        elif sysname == "Darwin":
            subprocess.run(["open", "-R", path], check=False)
        else:
            opener = "xdg-open"
            subprocess.run([opener, os.path.dirname(path)], check=False)
    except Exception:
        pass


def _platform_asset(assets):
    """Pick the FULL-package release asset for the current OS: Windows -> the
    .zip, Linux -> the .tar.gz, falling back to any archive if the named one is
    missing. Always excludes the small app-only delta zip (name contains
    "-app"), which is a separate, non-standalone package picked via the update
    manifest instead — never as the "download everything" fallback."""
    sysname = platform.system()
    ext = {"Windows": ".zip", "Linux": ".tar.gz", "Darwin": ".zip"}.get(sysname, ".zip")
    kw = {"Windows": "windows", "Linux": "linux", "Darwin": "mac"}.get(sysname, "")
    names = [(a, (a.get("name") or "").lower()) for a in assets if "-app" not in (a.get("name") or "").lower()]
    by_ext = [(a, n) for a, n in names if n.endswith(ext)]
    preferred = [a for a, n in by_ext if kw and kw in n]
    if preferred:
        return preferred[0]
    if kw:
        return None
    return by_ext[0][0] if by_ext else None


def _is_platform_update_asset(name, url, mode):
    n = (name or "").lower()
    u = (url or "").lower()
    sysname = platform.system()
    if mode == "delta":
        return n == "hangar-app-update.zip" and u.endswith("/hangar-app-update.zip")
    if sysname == "Windows":
        return n.endswith(".zip") and "windows" in n and "linux" not in n and u.endswith(".zip")
    if sysname == "Linux":
        return n.endswith((".tar.gz", ".tgz")) and "linux" in n
    if sysname == "Darwin":
        return n.endswith(".zip") and ("mac" in n or "darwin" in n)
    return n.endswith((".zip", ".tar.gz", ".tgz"))


@app.get("/api/update/check")
def update_check():
    force = request.args.get("force") in ("1", "true", "yes")
    manual = request.args.get("manual") in ("1", "true", "yes")
    try:
        rel = _fetch_latest_release(
            force=force,
            min_interval=_RELEASE_MANUAL_COOLDOWN if manual else 0,
        )
    except Exception as e:
        import urllib.error
        if isinstance(e, urllib.error.HTTPError) and e.code == 403:
            msg = ("GitHub is rate-limiting update checks (HTTP 403). This resets "
                   "within an hour — try again shortly, or download the latest "
                   "release manually from the GitHub releases page.")
        elif isinstance(e, urllib.error.HTTPError):
            msg = f"GitHub returned HTTP {e.code} when checking for updates."
        elif "CERTIFICATE" in str(e).upper() or "SSL" in str(e).upper():
            msg = ("Couldn't verify GitHub's SSL certificate — a proxy/antivirus "
                   "or missing system certificates may be blocking HTTPS.")
        else:
            msg = f"Couldn't reach GitHub to check for updates: {e}"
        return jsonify({"ok": False, "error": msg}), 200
    latest = (rel.get("tag_name") or "").lstrip("v")
    asset = _platform_asset(rel.get("assets", []))
    # A tag-triggered GitHub release can briefly exist before Actions has
    # uploaded Hangar-windows.zip / update-manifest.json. If the boot-time check
    # caches that asset-less release, the frontend only has html_url and the
    # update pill opens the GitHub webpage for up to an hour. Refresh once when
    # a newer release is known but no downloadable package was present.
    if not force and _version_tuple(latest) > _version_tuple(__version__) and not asset:
        try:
            rel = _fetch_latest_release(force=True, min_interval=60)
            latest = (rel.get("tag_name") or "").lstrip("v")
            asset = _platform_asset(rel.get("assets", []))
        except Exception:
            pass
    # Prefer the small app-only package when this install's runtime matches the
    # release's — the normal case, since most releases only touch our own code
    # and the UI, not the heavy bundled runtime (Python/numpy/trimesh/Pillow/…).
    # Any mismatch (a real runtime bump, an install that predates this feature,
    # a non-Windows build without a manifest, or any fetch hiccup) safely falls
    # back to the full package.
    mode = "full"
    if platform.system() == "Windows" and asset:
        manifest = _fetch_update_manifest(rel)
        local_sig = _local_runtime_sig()
        if manifest and local_sig and manifest.get("runtime_sig") == local_sig:
            app_name = manifest.get("app_asset")
            app_asset = next((a for a in rel.get("assets", [])
                               if (a.get("name") or "") == app_name), None)
            if app_asset:
                asset = app_asset
                mode = "delta"
    return jsonify({
        "ok": True,
        "current": __version__,
        "latest": latest,
        "update_available": _version_tuple(latest) > _version_tuple(__version__),
        "notes": rel.get("body", ""),
        "html_url": rel.get("html_url", ""),
        "mode": mode,
        "asset_url": asset.get("browser_download_url") if asset else None,
        "asset_name": asset.get("name") if asset else None,
        "asset_size": asset.get("size") if asset else None,
        "cached": bool(rel.get("_hangar_cached")),
        "stale": bool(rel.get("_hangar_stale")),
        "retry_after": rel.get("_hangar_retry_after", 0),
    })


def _do_update_download(url, name, version, mode="full"):
    import urllib.request
    import tarfile
    import shutil
    dest = os.path.join(_downloads_dir(), name)
    try:
        folder = os.path.join(_downloads_dir(), f"Hangar-{version}")
        if os.path.isdir(folder):
            shutil.rmtree(folder, ignore_errors=True)
        src_dir = _install_dir() if mode == "delta" else None
        if mode == "delta" and src_dir and os.path.isdir(src_dir):
            # Seed the sibling folder from a local copy of the CURRENT install —
            # no network involved for the (unchanged) runtime — then overlay only
            # the small downloaded package on top. The running install itself is
            # never touched, same as a full update.
            with UPDATE_LOCK:
                UPDATE["stage"] = "copying"
            shutil.copytree(src_dir, folder)
        else:
            mode = "full"  # no local install to overlay onto — always safe to fall back
        with UPDATE_LOCK:
            UPDATE["stage"] = "downloading"
        req = urllib.request.Request(url, headers={"User-Agent": "Hangar-updater"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            total = int(resp.headers.get("Content-Length", 0) or 0)
            got = 0
            with open(dest, "wb") as fh:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    fh.write(chunk)
                    got += len(chunk)
                    with UPDATE_LOCK:
                        UPDATE["pct"] = int(got * 100 / total) if total else 0
        with UPDATE_LOCK:
            UPDATE["stage"] = "extracting"
        # Full mode extracts into a fresh empty folder (the extractors create it);
        # delta mode overlays onto the just-copied install (overwriting only the
        # small set of changed files — the extractors write-and-overwrite by design).
        low = name.lower()
        if low.endswith((".tar.gz", ".tgz")):
            _safe_extract_tar(dest, folder)
        else:
            _safe_extract_zip(dest, folder)
        # The launcher binary: Hangar.exe on Windows, Hangar on Linux/macOS.
        exe_name = "Hangar.exe" if platform.system() == "Windows" else "Hangar"
        exe = os.path.join(folder, exe_name)
        if not os.path.exists(exe):
            # Some archives nest everything under a top folder — search one level.
            for root, _dirs, files in os.walk(folder):
                if exe_name in files:
                    exe = os.path.join(root, exe_name)
                    break
            else:
                exe = None
        if exe and platform.system() != "Windows":
            try:
                os.chmod(exe, 0o755)
            except Exception:
                pass
        # Integrity gate: a frozen onedir build is only runnable if the exe has
        # its _internal runtime beside it (python DLL, packages…). Without this
        # check, downloading the wrong/partial asset produces a folder that dies
        # at launch with a missing-python-DLL error AFTER the old instance has
        # already handed over — exactly what happened when a pre-0.15 updater
        # grabbed the app-only delta zip as if it were a full build.
        # base_library.zip is PyInstaller's bundled-stdlib marker: present in every
        # onedir _internal, absent from the app-only delta zip (which carries just
        # our .py files + static). "Folder exists / non-empty" is NOT enough —
        # a delta zip extracted alone also creates a non-empty _internal.
        if exe and not os.path.exists(os.path.join(os.path.dirname(exe),
                                                   "_internal", "base_library.zip")):
            raise RuntimeError(
                "Downloaded update is incomplete (no Python runtime beside the "
                "executable) — not installing it. Please retry, or download "
                "the full package from the GitHub releases page.")
        with UPDATE_LOCK:
            UPDATE.update(running=False, done=True, pct=100,
                          path=dest, folder=folder, exe=exe)
        # Don't pop an Explorer window here — the "Restart" button launches the
        # new exe directly (update_launch). Explorer is only used as a fallback
        # there if the exe can't be found.
    except Exception as e:
        with UPDATE_LOCK:
            UPDATE.update(running=False, done=False, error=str(e))


def _is_within_dir(base, candidate):
    base = os.path.abspath(base)
    candidate = os.path.abspath(candidate)
    try:
        return os.path.commonpath([base, candidate]) == base
    except ValueError:
        return False


def _safe_member_name(name):
    """Normalized relative path for an archive entry, or None if it's unsafe
    (absolute, drive-lettered, or escaping via ..). Tolerates the backslash
    separators that Windows-produced zips (Compress-Archive) can carry."""
    n = (name or "").replace("\\", "/")
    if not n or n.startswith("/"):
        return None
    if len(n) >= 2 and n[1] == ":":                  # drive letter, e.g. C:...
        return None
    parts = [p for p in n.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        return None
    return parts                                     # list of clean components


def _safe_extract_tar(archive, folder):
    import tarfile
    os.makedirs(folder, exist_ok=True)
    with tarfile.open(archive, "r:gz") as t:
        for member in t.getmembers():
            parts = _safe_member_name(member.name)
            if parts is None or member.issym() or member.islnk() \
                    or not _is_within_dir(folder, os.path.join(folder, *parts)):
                raise RuntimeError(f"Unsafe path in update archive: {member.name!r}")
            if member.isdir():
                continue
            target = os.path.join(folder, *parts)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            src = t.extractfile(member)
            if src is None:
                continue
            with src, open(target, "wb") as dst:
                shutil.copyfileobj(src, dst)


def _safe_extract_zip(archive, folder):
    os.makedirs(folder, exist_ok=True)
    with zipfile.ZipFile(archive) as z:
        for member in z.infolist():
            parts = _safe_member_name(member.filename)
            if parts is None or not _is_within_dir(folder, os.path.join(folder, *parts)):
                raise RuntimeError(f"Unsafe path in update archive: {member.filename!r}")
            if member.is_dir() or not parts:
                continue
            # Extract by the sanitized relative path, so a backslash-separated entry
            # still lands in the right nested folder (not one flat weird filename).
            target = os.path.join(folder, *parts)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with z.open(member) as src, open(target, "wb") as dst:
                shutil.copyfileobj(src, dst)


@app.post("/api/update/download")
def update_download():
    data = request.get_json(force=True) or {}
    url = data.get("url")
    name = data.get("name") or "Hangar-windows.zip"
    version = (data.get("version") or "latest").lstrip("v")
    mode = data.get("mode") if data.get("mode") in ("delta", "full") else "full"
    if not url:
        return jsonify({"ok": False, "error": "No download URL provided."}), 200
    # Only ever download release assets of this repo — the URL arrives from the
    # client, and extracting an attacker-hosted archive next to the install
    # would hand them code execution on the next "Restart into new version".
    if not url.startswith(f"https://github.com/{GITHUB_REPO}/releases/download/"):
        return jsonify({"ok": False,
                        "error": "Update URL is not a GitHub release asset for this app."}), 200
    if not _is_platform_update_asset(name, url, mode):
        msg = ("That update link was for a different operating system. "
               "Please click Check for updates again in a moment.")
        with UPDATE_LOCK:
            UPDATE.update(running=False, pct=0, done=False, path=None,
                          folder=None, exe=None, error=msg, stage=None)
        return jsonify({"ok": False, "error": msg}), 200
    with UPDATE_LOCK:
        if UPDATE["running"]:
            return jsonify({"ok": True, "running": True})
        UPDATE.update(running=True, pct=0, done=False, path=None,
                      folder=None, exe=None, error=None, stage=None)
    threading.Thread(target=_do_update_download, args=(url, name, version, mode),
                     daemon=True).start()
    return jsonify({"ok": True, "running": True})


@app.get("/api/update/status")
def update_status():
    with UPDATE_LOCK:
        return jsonify(dict(UPDATE))


@app.post("/api/update/launch")
def update_launch():
    with UPDATE_LOCK:
        exe = UPDATE.get("exe")
        folder = UPDATE.get("folder")
    if not exe or not os.path.exists(exe):
        if folder:
            _reveal_path(folder)
        return jsonify({"ok": False,
                        "error": "Couldn't find the new Hangar.exe — opening the folder so you can run it."}), 200
    try:
        subprocess.Popen([exe], cwd=os.path.dirname(exe))
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 200
    # Hand over: close this (old) instance + its window once the response is sent,
    # so the freshly launched version takes over without two windows lingering.
    _schedule_self_shutdown()
    return jsonify({"ok": True})


# Set by desktop.py to the Edge/Chrome --app window subprocess (if that path is
# used), so we can close the window on handover. None for the in-process
# pywebview window (os._exit closes it) or a plain browser tab.
WINDOW_PROC = None
WINDOW_PROFILE = None


def _terminate_window_processes():
    """Best-effort close for the Chromium --app window used by frozen builds.

    Chromium's launcher process often exits immediately after handing off to the
    real browser process, so WINDOW_PROC alone is not enough. The app window uses
    a unique user-data-dir per Hangar launch; matching that command-line flag lets
    us close the old window during update handoff without touching other browser
    windows.
    """
    try:
        if WINDOW_PROC is not None and WINDOW_PROC.poll() is None:
            WINDOW_PROC.terminate()
    except Exception:
        pass
    profile = WINDOW_PROFILE
    if not profile:
        return
    try:
        if platform.system() == "Windows":
            quoted = "'" + os.path.normpath(profile).replace("'", "''") + "'"
            ps = (
                "$profile = " + quoted + "; "
                "Get-CimInstance Win32_Process | "
                "Where-Object { $_.CommandLine -and $_.CommandLine.Contains($profile) } | "
                "ForEach-Object { Invoke-CimMethod -InputObject $_ -MethodName Terminate | Out-Null }"
            )
            subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                            "-Command", ps],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, check=False)
        else:
            subprocess.run(["pkill", "-f", profile], stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           check=False)
    except Exception:
        pass


def _schedule_self_shutdown(delay=0.8):
    def _bye():
        time.sleep(delay)
        _terminate_window_processes()
        os._exit(0)
    threading.Thread(target=_bye, daemon=True).start()


def _open_browser():
    time.sleep(0.8)
    webbrowser.open(f"http://{HOST}:{PORT}")


def run_server(open_browser=False):
    if open_browser:
        threading.Thread(target=_open_browser, daemon=True).start()
    # Keep the index fresh for files added while Hangar was closed. This runs in
    # the same background scan path as Rescan all, so the UI shows progress and
    # startup itself is not blocked. If disabled/no libraries, just run the cheap
    # thumbnail and metadata warmers.
    if not _start_startup_scan():
        _start_warm()
        _start_meta_index()   # index .blend asset metadata for search
    app.run(host=HOST, port=PORT, debug=False, threaded=True)


if __name__ == "__main__":
    print(f"\n  Hangar running at http://{HOST}:{PORT}")
    print(f"  Library + index stored in {store.DATA_DIR}\n")
    run_server(open_browser="--no-browser" not in sys.argv)
