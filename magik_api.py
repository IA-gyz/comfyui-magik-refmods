"""HTTP routes backing the Magik RefMods UI: the library, the Create tab's
uploads, and saved stacks (presets)."""

import asyncio
import filecmp
import hashlib
import hmac
import json
import os
import re
import secrets
import time

from . import magik_io as media_io

try:
    from server import PromptServer
    from aiohttp import web
except Exception:  # pragma: no cover - only outside ComfyUI
    PromptServer = None
    web = None

try:
    import folder_paths
except Exception:  # pragma: no cover
    folder_paths = None

SUBFOLDER = "magik"
# The RefMod Create tab's own uploads: a RefMod holds all it needs once made,
# so they are deleted then, or swept when stale.
REFMOD_UPLOADS = f"{SUBFOLDER}/refmod_uploads"

# One random token per server process. Every state-changing route demands it
# in a request header; the frontend fetches it from a same-origin GET. A page
# on another origin can send a POST but cannot read that GET's response, so it
# can never learn the header value. That is the synchronizer-token pattern,
# and unlike the Sec-Fetch-Site check it does not fall open for requests that
# arrive without browser headers.
_TOKEN = secrets.token_urlsafe(32)
TOKEN_HEADER = "X-Magik-Token"

IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"}
VIDEO_EXT = {".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".mpg", ".mpeg"}
AUDIO_EXT = {".wav", ".mp3", ".flac", ".ogg", ".m4a", ".aac", ".opus"}

MAX_UPLOAD_BYTES = 2 << 30


class _TooLarge(Exception):
    pass


def kind_for(name):
    ext = os.path.splitext(name)[1].lower()
    if ext in IMAGE_EXT:
        return "picture"
    if ext in VIDEO_EXT:
        return "video"
    if ext in AUDIO_EXT:
        return "audio"
    return None


def _safe(name):
    name = os.path.basename(name or "")
    name = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("._") or "upload"
    return name[:120]


def _target_dir(sub=SUBFOLDER):
    base = folder_paths.get_input_directory() if folder_paths else "input"
    path = os.path.join(base, sub)
    os.makedirs(path, exist_ok=True)
    return path


def _storage_base():
    """The user-data root every store hangs off: user dir, else output dir,
    else the pack dir (dev fallback — wiped on update, better than nothing)."""
    base = None
    if folder_paths is not None:
        for getter in ("get_user_directory", "get_output_directory"):
            fn = getattr(folder_paths, getter, None)
            if callable(fn):
                try:
                    base = fn()
                    break
                except Exception:
                    continue
    return base


def _refmod_preset_dir():
    """Saved RefMod stacks (picks with their weights), with the user's data so
    they survive extension updates."""
    base = _storage_base()
    if not base:
        base = os.path.dirname(os.path.abspath(__file__))
    path = os.path.join(base, "magik_refmod_presets")
    os.makedirs(path, exist_ok=True)
    return path


def _slug(text):
    out = re.sub(r"[^A-Za-z0-9 ._-]+", "_", str(text or "")).strip(" ._-")
    return out[:80] or None


def _host_port(value):
    """('host', port or None) from a Host header or an Origin's authority.

    Parsed by hand rather than with a URL library: a browser only ever sends
    `host[:port]` or `[ipv6]:port`, and anything else is refused rather
    than guessed at. Userinfo never appears in either header."""
    v = (value or "").strip().lower()
    if not v or "@" in v:
        return "", None
    if v.startswith("["):                       # [ipv6] or [ipv6]:port
        end = v.find("]")
        if end < 0:
            return "", None
        host, rest = v[1:end], v[end + 1:]
    else:
        host, sep, port = v.partition(":")
        rest = (":" + port) if sep else ""
    if not host:
        return "", None
    if not rest:
        return host, None
    if not rest.startswith(":") or not rest[1:].isdigit():
        return "", None
    return host, int(rest[1:])


def _same_authority(origin, host_header):
    """Does an Origin header name the host this request arrived at?

    `Origin: null` (an opaque or sandboxed origin) never matches. A default
    port left implicit on one side still matches the same port stated on
    the other, so `http://host` and `Host: host:80` agree."""
    origin = (origin or "").strip()
    if not origin or origin.lower() == "null":
        return False
    scheme, sep, rest = origin.partition("://")
    if not sep:
        return False
    o_host, o_port = _host_port(rest.split("/", 1)[0])
    h_host, h_port = _host_port(host_header)
    if not o_host or not h_host or o_host != h_host:
        return False
    default = 443 if scheme.strip().lower() == "https" else 80
    return (o_port or default) == (h_port or default)


def _contained(path, directory):
    """True when `path` resolves to a file strictly inside `directory`.

    _slug() already strips separators, so these paths cannot escape today —
    but that guarantee lives two functions away from the os.remove that
    depends on it. Asserting it again where the path is minted (and once more
    beside each destructive call) keeps the property local and survivable
    through refactors.
    """
    real = os.path.realpath(path)
    root = os.path.realpath(directory)
    return real.startswith(root + os.sep)


def _read_json(path):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _write_json(path, record):
    """Write via a sibling tmp file: a crash mid-write must not corrupt the
    file, because the readers treat corrupt JSON as "no entry" and the preset
    silently vanishes from its list."""
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(record, fh, indent=1)
    os.replace(tmp, path)


def _refmod_preset_path(name):
    safe = re.sub(r"[^A-Za-z0-9 ._-]+", "_", str(name or "")).strip(" ._-")
    if not safe:
        return None, None
    directory = _refmod_preset_dir()
    path = os.path.join(directory, safe[:80] + ".json")
    if not _contained(path, directory):
        return None, None
    return safe[:80], path


def _clean_picks(picks):
    """The parts of a RefMod stack a preset keeps: what the stack node reads.
    Previews and ids are re-derived on load."""
    out = []
    for p in picks if isinstance(picks, list) else []:
        if not isinstance(p, dict):
            continue
        item = {"name": str(p.get("name") or "")[:300], "label": str(p.get("label") or "")[:200],
                "on": p.get("on") is not False}
        for key in ("visual", "audio"):
            ch = p.get(key)
            if not isinstance(ch, dict) or not ch.get("file"):
                continue
            keep = {"file": str(ch["file"])[:300], "kind": str(ch.get("kind") or "")[:16],
                    "mode": "sc" if ch.get("mode") == "sc" else "weight"}
            for k in ("w", "s", "c", "tokens", "seconds"):
                if ch.get(k) is not None:
                    try:
                        keep[k] = float(ch[k])
                    except (TypeError, ValueError):
                        pass
            item[key] = keep
        if "visual" in item or "audio" in item:
            out.append(item)
    return out


def _picks_digest(picks):
    """What the model would receive: files and strengths in send order."""
    from . import magik_refmod_stack as refmods
    canon = [refmods.pick_channels(p) for p in _clean_picks(picks) if p.get("on") is not False]
    blob = json.dumps(canon, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()[:16]


def _unique(directory, name):
    stem, ext = os.path.splitext(name)
    candidate = name
    if os.path.exists(os.path.join(directory, candidate)):
        candidate = f"{stem}_{int(time.time() * 1000) % 100000}{ext}"
    return candidate


def _same_file(directory, path, size, kind, wanted):
    """A file already in `directory` with exactly the bytes of `path`: the
    same media loaded again, under its own name or another. Only files of
    the same size are read. Of several copies, `wanted` (the name it would
    get) comes first, then the shortest name, so the original wins over the
    _12345 copies older versions made."""
    names = sorted((e.name for e in os.scandir(directory) if e.is_file() and not e.name.startswith(".")
                    and kind_for(e.name) == kind and e.stat().st_size == size),
                   key=lambda n: (n != wanted, len(n), n))
    return next((n for n in names if filecmp.cmp(os.path.join(directory, n), path, shallow=False)), None)


if PromptServer is not None and web is not None:

    routes = PromptServer.instance.routes

    def _cross_origin(request):
        """Is this request provably from another web origin?

        ComfyUI core's origin_only_middleware rejects Sec-Fetch-Site:
        cross-site, but its Host/Origin comparison is deliberately limited to
        loopback hosts — on a `--listen` LAN install only the Sec-Fetch-Site
        half applies, and every route here mutates state, so each carries its
        own guard rather than inheriting one from core.

        Modern browsers always send Sec-Fetch-Site; when it is present it is
        authoritative, and only `same-origin` (this pack's own frontend) and
        `none` (the user typing the URL) pass. `same-site` is refused too: it
        is still another origin — another port on the same host, another
        service on the same LAN address, a sibling subdomain — and under
        `--enable-cors-header` such a page could otherwise read the token.
        That matches the fallback for older browsers that omit the header,
        where Origin must name this exact host and port. Requests with
        neither header (curl, scripts, the queue itself) are not
        browser-mediated and pass.
        """
        sfs = (request.headers.get("Sec-Fetch-Site") or "").strip().lower()
        if sfs:
            return sfs not in ("same-origin", "none")
        origin = (request.headers.get("Origin") or "").strip()
        if not origin:
            return False
        return not _same_authority(origin, request.headers.get("Host"))

    # A refused request only ever reached the browser, so a user reporting
    # "missing or stale session token" left nothing in the ComfyUI log to go
    # on. Each refusal now prints one line naming the route and which check
    # failed — never the token — at most once a minute per route and reason,
    # so a page retrying in a loop can't flood the console.
    _REFUSAL_WINDOW = 60.0
    _refusals = {}

    def _log_refusal(request, kind, reason):
        key = (request.method, request.path, kind)
        now = time.monotonic()
        last, quiet = _refusals.get(key, (None, 0))
        if last is not None and now - last < _REFUSAL_WINDOW:
            _refusals[key] = (last, quiet + 1)
            return
        _refusals[key] = (now, 0)
        more = f" ({quiet} more like it in the last minute)" if quiet else ""
        print(f"[Magik] refused {request.method} {request.path}: {reason}{more}", flush=True)

    def _guard(json_only=True):
        """Route decorator: refuse cross-origin or token-less requests before
        the handler runs.

        Three checks, cheapest first. The Sec-Fetch-Site/Origin test rejects
        anything a browser marks as another origin. The token check rejects
        anything that did not first read /magik/token from this origin
        — which is every other origin's page, and every request that simply
        omits browser headers. `json_only` additionally requires
        Content-Type: application/json, which makes the request non-"simple"
        under CORS so a cross-origin page cannot send it without a preflight
        these routes never approve.
        """
        def wrap(handler):
            async def inner(request):
                if _cross_origin(request):
                    _log_refusal(request, "cross-origin", "cross-origin request (Sec-Fetch-Site "
                                 f"{request.headers.get('Sec-Fetch-Site') or 'absent'}, Origin "
                                 f"{(request.headers.get('Origin') or 'absent')[:80]}, Host "
                                 f"{(request.headers.get('Host') or 'absent')[:80]})")
                    return web.json_response(
                        {"error": "cross-origin request refused"}, status=403)
                sent = request.headers.get(TOKEN_HEADER) or ""
                if not hmac.compare_digest(sent, _TOKEN):
                    _log_refusal(request, "token-absent" if not sent else "token-mismatch", (
                        f"session token: the {TOKEN_HEADER} header never arrived — a proxy, "
                        "tunnel or another custom node may be removing it" if not sent else
                        f"session token: {TOKEN_HEADER} does not match this server's — expected once "
                        "from a page left open across a restart (it fetches a fresh token and retries); "
                        "if it repeats, requests are reaching a different ComfyUI process"))
                    return web.json_response(
                        {"error": "missing or stale session token",
                         "token_required": True}, status=403)
                if json_only:
                    ctype = (request.headers.get("Content-Type") or "") \
                        .split(";")[0].strip().lower()
                    if ctype != "application/json":
                        _log_refusal(request, "content-type", f"content type: expected application/json, got "
                                              f"{ctype[:60] or 'none'}")
                        return web.json_response(
                            {"error": "expected Content-Type: application/json"},
                            status=415)
                return await handler(request)
            inner.__name__ = handler.__name__
            inner.__doc__ = handler.__doc__
            return inner
        return wrap

    @routes.get("/magik/token")
    async def token(request):
        """Hand the session token to same-origin callers only.

        The cross-origin check matters here even though this is a GET: with
        `--enable-cors-header` a permissive CORS policy would otherwise let
        another origin read this response and defeat the token.
        """
        if _cross_origin(request):
            _log_refusal(request, "cross-origin", "cross-origin token request (Sec-Fetch-Site "
                         f"{request.headers.get('Sec-Fetch-Site') or 'absent'}, Origin "
                         f"{(request.headers.get('Origin') or 'absent')[:80]})")
            return web.json_response(
                {"error": "cross-origin request refused"}, status=403)
        return web.json_response({"token": _TOKEN},
                                 headers={"Cache-Control": "no-store"})

    @routes.post("/magik/upload")
    @_guard(json_only=False)
    async def upload(request):
        """Accept one file for the RefMod Create tab, store it under
        input/magik/refmod_uploads, return its metadata."""
        try:
            reader = await request.multipart()
        except Exception:
            return web.json_response({"error": "expected multipart form data"},
                                     status=400)
        field = await reader.next()
        while field is not None and field.name != "file":
            field = await reader.next()
        if field is None:
            return web.json_response({"error": "no file field in request"}, status=400)

        original = field.filename or "upload"
        kind = kind_for(original)
        if kind is None:
            return web.json_response(
                {"error": f"unsupported file type: {os.path.splitext(original)[1]}"},
                status=400)

        directory = _target_dir(REFMOD_UPLOADS)
        part = os.path.join(directory, f".upload-{secrets.token_hex(8)}.part")
        size = 0
        try:
            with open(part, "wb") as fh:
                while True:
                    chunk = await field.read_chunk()
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > MAX_UPLOAD_BYTES:
                        raise _TooLarge
                    fh.write(chunk)
            # the same media again keeps the one copy already here, like the input folder
            name = await asyncio.to_thread(_same_file, directory, part, size, kind, _safe(original))
            if name:
                os.remove(part)
            else:
                name = _unique(directory, _safe(original))
                os.replace(part, os.path.join(directory, name))
        except _TooLarge:
            if os.path.exists(part):
                os.remove(part)
            return web.json_response(
                {"error": f"file over {MAX_UPLOAD_BYTES // (1 << 30)} GiB not accepted"}, status=413)
        except Exception as exc:
            if os.path.exists(part):
                os.remove(part)
            return web.json_response({"error": f"write failed: {exc}"}, status=500)

        annotated = f"{REFMOD_UPLOADS}/{name} [input]"
        info = media_io.probe(annotated) if kind in ("video", "audio") else {}
        return web.json_response({
            "file": annotated,
            "name": name,
            "original": original,
            "kind": kind,
            "size": size,
            "duration": info.get("duration"),
            "has_audio": bool(info.get("has_audio")),
            "width": info.get("width"),
            "height": info.get("height"),
        })

    @routes.post("/magik/refmod_uploads/sweep")
    @_guard()
    async def refmod_uploads_sweep(request):
        """Delete the Create tab's uploads nothing needs now: with `files`, the
        ones a finished job (`prompt_id`) used; without, any left over a day.
        Files the tab still lists (`keep`) and any a queued or running prompt
        names stay."""
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "expected JSON body"}, status=400)
        prefix = REFMOD_UPLOADS + "/"
        mine = lambda f: os.path.basename(str(f).split(" [")[0]) if str(f).startswith(prefix) else None
        folder = _target_dir(REFMOD_UPLOADS)
        files = body.get("files")
        if isinstance(files, list):
            names = {mine(f) for f in files} - {None}
        else:
            stale = time.time() - 86400
            names = {e.name for e in os.scandir(folder) if e.is_file() and e.stat().st_mtime < stale}
        running, pending = PromptServer.instance.prompt_queue.get_current_queue()
        queued = json.dumps([q[2] for q in running + pending if q[1] != body.get("prompt_id")], default=str)
        removed = 0
        for name in names - {mine(f) for f in body.get("keep") or []}:
            path = os.path.join(folder, name)
            if not name.startswith(".") and name not in queued and os.path.isfile(path):
                os.remove(path)
                removed += 1
        return web.json_response({"removed": removed})

    # -- the RefMod library ------------------------------------------------
    # routes resolve names through magik_refmod_stack.resolve_file, which
    # refuses anything that does not land inside a registered RefMod root.

    @routes.get("/magik/refmods")
    async def refmod_library(request):
        """Every RefMod on disk, paired and costed, for the stack's browser."""
        try:
            from . import magik_refmod_stack as refmods
            data = dict(refmods.scan_library())
            return web.json_response(data, headers={"Cache-Control": "no-store"})
        except Exception as exc:
            return web.json_response({"error": f"scan failed: {exc}"}, status=500)

    @routes.get("/magik/refmods/preview")
    async def refmod_preview(request):
        """The image saved beside a RefMod, for its thumbnail."""
        from . import magik_refmod_stack as refmods
        path = refmods.resolve_file(request.query.get("name", ""),
                                    refmods.PREVIEW_EXT)
        if not path:
            return web.json_response({"error": "no preview"}, status=404)
        return web.FileResponse(path, headers={"Cache-Control": "max-age=60"})

    @routes.post("/magik/refmods/rename")
    @_guard()
    async def refmod_rename(request):
        """Move an item (its files, pair suffixes kept) to a new name/folder."""
        from . import magik_refmod_stack as refmods
        try:
            body = await request.json()
            moved = refmods.rename_item(body.get("files"), body.get("preview"),
                                        body.get("new_name", ""))
            return web.json_response({"moved": moved})
        except (ValueError, FileNotFoundError, FileExistsError) as exc:
            return web.json_response({"error": str(exc)}, status=400)
        except Exception as exc:
            return web.json_response({"error": f"rename failed: {exc}"}, status=500)

    @routes.post("/magik/refmods/meta")
    @_guard()
    async def refmod_meta(request):
        """Rewrite description / concept_type in each file's header."""
        from . import magik_refmod_stack as refmods
        try:
            body = await request.json()
            fields = {}
            if "description" in body:
                fields["description"] = str(body.get("description") or "")[:2000]
            if "concept_type" in body:
                fields["concept_type"] = str(body.get("concept_type") or "generic")[:40]
            if "subject_name" in body:
                fields["subject_name"] = refmods.clean_subject_name(body.get("subject_name"))
            for key in ("appearance", "voice_description", "retained_attributes"):
                if key in body:
                    fields[key] = refmods.clean_description(body.get(key), key.replace("_", " "))
            refmods.rewrite_meta(body.get("files"), **fields)
            return web.json_response({"ok": True})
        except (ValueError, FileNotFoundError) as exc:
            return web.json_response({"error": str(exc)}, status=400)
        except Exception as exc:
            return web.json_response({"error": f"update failed: {exc}"}, status=500)

    @routes.post("/magik/refmods/delete")
    @_guard()
    async def refmod_delete(request):
        from . import magik_refmod_stack as refmods
        try:
            body = await request.json()
            removed = refmods.delete_item(body.get("files"), body.get("preview"))
            return web.json_response({"removed": removed})
        except (ValueError, FileNotFoundError) as exc:
            return web.json_response({"error": str(exc)}, status=400)
        except Exception as exc:
            return web.json_response({"error": f"delete failed: {exc}"}, status=500)

    @routes.post("/magik/refmods/set_preview")
    @_guard(json_only=False)
    async def refmod_set_preview(request):
        """Multipart: `stem` (relative name) + `file` (an image) -> <stem>.png."""
        from . import magik_refmod_stack as refmods
        try:
            reader = await request.multipart()
            stem, data = "", None
            field = await reader.next()
            while field is not None:
                if field.name == "stem":
                    stem = (await field.text()).strip()
                elif field.name == "file":
                    chunks = []
                    total = 0
                    while True:
                        chunk = await field.read_chunk()
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > 32 << 20:
                            return web.json_response({"error": "image too large"}, status=413)
                        chunks.append(chunk)
                    data = b"".join(chunks)
                field = await reader.next()
            if not data:
                return web.json_response({"error": "no image"}, status=400)
            saved = refmods.set_preview(stem, data)
            return web.json_response({"preview": saved})
        except (ValueError, FileNotFoundError) as exc:
            return web.json_response({"error": str(exc)}, status=400)
        except Exception as exc:
            return web.json_response({"error": f"preview failed: {exc}"}, status=500)

    # -- saved stacks (presets) --------------------------------------------
    # A saved stack: picks with weights and switches. One flat namespace,
    # categories as a view.

    def _refmod_names():
        base = _refmod_preset_dir()
        try:
            return sorted((f[:-5] for f in os.listdir(base) if f.endswith(".json")), key=str.lower)
        except Exception:
            return []

    @routes.get("/magik/refmod_presets")
    async def list_refmod_presets(request):
        entries, categories = [], set()
        base = _refmod_preset_dir()
        for n in _refmod_names():
            data = _read_json(os.path.join(base, n + ".json")) or {}
            cat = (data.get("category") or "").strip()
            if cat:
                categories.add(cat)
            picks = [p for p in (data.get("picks") or []) if isinstance(p, dict)]
            entries.append({"name": n, "category": cat, "count": len(picks),
                            "on": sum(1 for p in picks if p.get("on") is not False)})
        return web.json_response({"presets": entries, "categories": sorted(categories, key=str.lower)})

    @routes.post("/magik/refmod_presets/save")
    @_guard()
    async def save_refmod_preset(request):
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "expected JSON body"}, status=400)
        name, path = _refmod_preset_path(body.get("name"))
        if not path:
            return web.json_response({"error": "give the preset a name"}, status=400)
        if not isinstance(body.get("picks"), list):
            return web.json_response({"error": "picks must be a list"}, status=400)
        picks = _clean_picks(body["picks"])
        previous = _read_json(path) or {}
        category = body.get("category")
        if category is None:
            category = previous.get("category") or ""
        record = {"version": 1, "picks": picks, "category": str(category).strip()}
        try:
            _write_json(path, record)
        except Exception as exc:
            return web.json_response({"error": f"save failed: {exc}"}, status=500)
        return web.json_response({"name": name, "count": len(picks), "category": record["category"],
                                  "digest": _picks_digest(picks)})

    @routes.post("/magik/refmod_presets/meta")
    @_guard()
    async def refmod_preset_meta(request):
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "expected JSON body"}, status=400)
        name, path = _refmod_preset_path(body.get("name"))
        if not path or not os.path.exists(path):
            return web.json_response({"error": "preset not found"}, status=404)
        data = _read_json(path)
        if not data:
            return web.json_response({"error": "preset unreadable"}, status=500)
        data["category"] = str(body.get("category") or "").strip()
        try:
            _write_json(path, data)
        except Exception as exc:
            return web.json_response({"error": f"save failed: {exc}"}, status=500)
        return web.json_response({"name": name, "category": data["category"]})

    @routes.post("/magik/refmod_presets/category")
    @_guard()
    async def refmod_preset_category(request):
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "expected JSON body"}, status=400)
        src_cat = (body.get("from") or "").strip()
        dst_cat = (body.get("to") or "").strip()
        if not src_cat:
            return web.json_response({"error": "missing category"}, status=400)
        base = _refmod_preset_dir()
        changed = 0
        for n in _refmod_names():
            p = os.path.join(base, n + ".json")
            data = _read_json(p)
            if not data or (data.get("category") or "").strip() != src_cat:
                continue
            data["category"] = dst_cat
            try:
                _write_json(p, data)
                changed += 1
            except Exception:
                pass
        return web.json_response({"changed": changed})

    @routes.post("/magik/refmod_presets/match")
    @_guard()
    async def match_refmod_preset(request):
        """Which saved preset, if any, IS this stack? Compared on what the
        model receives, so weights count and switched-off picks don't."""
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "expected JSON body"}, status=400)
        if not isinstance(body.get("picks"), list):
            return web.json_response({"error": "picks must be a list"}, status=400)
        want = _picks_digest(body["picks"])
        base = _refmod_preset_dir()
        for n in _refmod_names():
            data = _read_json(os.path.join(base, n + ".json")) or {}
            if _picks_digest(data.get("picks")) == want:
                return web.json_response({"name": n, "digest": want})
        return web.json_response({"name": None, "digest": want})

    @routes.post("/magik/refmod_presets/load")
    @_guard()
    async def load_refmod_preset(request):
        from . import magik_refmod_stack as refmods
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "expected JSON body"}, status=400)
        name, path = _refmod_preset_path(body.get("name"))
        if not path or not os.path.exists(path):
            return web.json_response({"error": "preset not found"}, status=404)
        data = _read_json(path)
        picks = data.get("picks") if isinstance(data, dict) else None
        if not isinstance(picks, list):
            return web.json_response({"error": "preset has no picks"}, status=500)
        # Previews and token costs come from the library as it stands now;
        # files that have gone are reported rather than failing at queue time.
        library = {}
        try:
            for it in refmods.scan_library()["items"]:
                for k in ("visual", "audio"):
                    if it.get(k):
                        library[it[k]["file"]] = (it, it[k])
        except Exception:
            library = {}
        kept, missing = [], []
        for p in _clean_picks(picks):
            gone = []
            for k in ("visual", "audio"):
                ch = p.get(k)
                if not ch:
                    continue
                hit = library.get(ch["file"])
                if hit:
                    it, lc = hit
                    ch["kind"] = lc.get("kind") or ch.get("kind")
                    ch["tokens"] = lc.get("tokens", 0)
                    if lc.get("seconds") is not None:
                        ch["seconds"] = lc["seconds"]
                    p["preview"] = it.get("preview")
                elif not refmods.resolve_file(ch["file"], (".safetensors",)):
                    gone.append(ch["file"])
            if gone:
                missing.extend(gone)
                p["missing"] = gone
            kept.append(p)
        return web.json_response({"name": name, "picks": kept, "missing": missing,
                                 "category": (data.get("category") or "").strip(),
                                 "digest": _picks_digest(picks)})

    @routes.post("/magik/refmod_presets/delete")
    @_guard()
    async def delete_refmod_preset(request):
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "expected JSON body"}, status=400)
        name, path = _refmod_preset_path(body.get("name"))
        if not path or not os.path.exists(path):
            return web.json_response({"error": "preset not found"}, status=404)
        if not _contained(path, _refmod_preset_dir()):
            return web.json_response({"error": "refused"}, status=400)
        try:
            os.remove(path)
        except Exception as exc:
            return web.json_response({"error": f"delete failed: {exc}"}, status=500)
        return web.json_response({"deleted": name})
