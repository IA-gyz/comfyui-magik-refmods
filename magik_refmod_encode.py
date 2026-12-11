"""RefMod consumers: put a bundle into H3 conditioning.

Two ways in:

* Text Encode — presents each reference to H3's native text/vision encoder
  during tokenization, so the prompt can cite <Picture n> / <Video n> /
  <Audio n>. This is the path the model was trained on.
* Apply — appends the reference blocks to conditioning that was encoded
  elsewhere. No labels; the model sees the references but the prompt
  cannot name them.

A third consumer, OPSD Text Encode, is Text Encode plus CodecOPSD's codec
pruning and VLM token drop (needs the ComfyUI-CodecOPSD pack installed).
"""

import bisect
import hashlib
import importlib
import inspect
import math
import os
import sys
import time
import types
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import torch

import comfy.model_management as mm
import folder_paths

from .magik_core import (check_bundle, decode_for_encoder, pack_frames, unpack_frames,
                          stored_record, soften, _decoded)
from .magik_refmod_stack import KIND_LABEL, PAIR_SUFFIX, read_meta, refmod_label
from . import magik_latent_cache as latent_cache

CATEGORY = "Magik/RefMods"


def _budget(rows, limit):
    total = sum(m.token_count for m, s in rows if s > 0)
    if limit and total > limit:
        raise ValueError(
            f"RefMods require {total} tokens after copies; the limit is {limit}. "
            "Lower a weight, drop a pick, or raise the limit.")
    return total



def reference_lines(active, captions=None):
    """reference_map's lines: the RefMods in bundle order, numbered per kind.
    `active` holds the (mod, strength) pairs that send something; `captions`
    maps id(mod) to what the Text Encode wrote at that RefMod's label."""
    counters = {"image": 0, "video": 0, "audio": 0}
    lines = []

    def add(kind, what):
        counters[kind] += 1
        lines.append(f"<{KIND_LABEL[kind]} {counters[kind]}> = {what}")

    for mod, _strength in active:
        if mod.kind not in counters:
            raise ValueError(f"Reference '{mod.name}' has kind '{mod.kind}', which can't be labelled "
                             "(expected image, video or audio).")
        caption = (captions or {}).get(id(mod), "")
        add(mod.kind, refmod_label(mod) + (f" \u00b7 at label: {caption}" if caption else ""))
    return lines


def encoder_view(mod, vae, fps):
    """A visual RefMod's frames for H3's text encoder, at full strength, with
    their timestamps and where they came from: stored in the RefMod when it
    has them, else decoded once and kept in the cache, so no RefMod is
    decoded on every run."""
    rate = None if mod.source == "stack" else fps     # a stack's pictures don't depend on the rate
    if mod.enc_times and (rate is None or abs(mod.enc_fps - rate) < 1e-6):
        packed, times, _fps = stored_record(mod)
        return unpack_frames(packed), times, "stored in the RefMod"
    key = {"v": 1, "latent": hashlib.sha1(mod.latent.detach().cpu().contiguous().view(torch.uint8).numpy()).hexdigest(),
           "shape": list(mod.latent.shape), "kind": mod.kind, "fps": rate, "vae": latent_cache.vae_tag(vae)}
    path = latent_cache.path_for("encframes", key)
    saved = latent_cache.load(path)
    how = "cached"
    if saved is None:
        frames, times = decode_for_encoder(mod, vae, fps)
        saved = {**pack_frames(frames), "times": torch.tensor(times, dtype=torch.float64)}
        latent_cache.save(path, saved)
        how = "decoded once, now cached"
    # every run is shown the same frames: the kept copy, not this run's decode
    return unpack_frames(saved), saved["times"].tolist(), how


STACK_PICTURES = ("every 4th", "up to N", "all")


def stack_picks(n, mode, count):
    """Which of a stack's n pictures the encoder is shown, by stack_pictures;
    `count` is the N of "up to N", spread from the first picture to the last."""
    if mode == "every 4th":
        return list(range(0, n, 4))
    if mode == "up to N" and n > count:
        return [round(i * (n - 1) / (count - 1)) for i in range(count)] if count > 1 else [0]
    return list(range(n))


def person_name(mod):
    """A voice RefMod's subject name when the RefMod is a person: its look,
    saved beside it, is set to identity. Create gives a pair's voice a voice
    concept, so the look's header decides; a voice alone answers for itself."""
    name = str(getattr(mod, "subject_name", "") or "").strip()
    if not name:
        return ""
    concept = getattr(mod, "concept_type", "")
    path = str(getattr(mod, "path", "") or "")
    for suffix, role in PAIR_SUFFIX.items():
        if role == "audio" and path.endswith(suffix):
            looks = (read_meta(path[:-len(suffix)] + s)[0] for s, r in PAIR_SUFFIX.items() if r == "visual")
            look = next((m for m in looks if m), None)
            if look:
                concept = look.get("concept_type", concept)
            break
    return name if concept == "identity" else ""


def label_caption(mod):
    """What voice_description_at_label writes after a voice's <Audio N>:
    label: its saved Voice description, led by whose voice it is when the
    RefMod is a named person."""
    desc = " ".join(str(getattr(mod, "voice_description", "") or "").split())
    name = person_name(mod)
    if not name:
        return desc
    desc = desc.rstrip(" .")
    return f"It is {name}'s voice: {desc}." if desc else f"It is {name}'s voice."


def build_entries(tokenizer, prompt, items):
    """H3's token stream, built exactly as core's MiniMaxH3Tokenizer builds it
    (comfy/text_encoders/minimax.py), plus one thing: an audio item may carry
    a `caption`, written right after its "<Audio j>: " label. Used for
    voice_description_at_label; with no captions the stream is core's to the token."""
    from comfy.text_encoders.minimax import MiniMaxH3Tokenizer, VISION_START, VISION_END
    import torch
    if not isinstance(tokenizer, MiniMaxH3Tokenizer):
        raise ValueError("Connect an H3 CLIP.")
    sub = tokenizer.qwen3vl_32b
    entries = []

    def add_text(text):
        if not text:
            return
        batches = sub.tokenize_with_weights(text, return_word_ids=False, disable_weights=True)
        if len(batches) != 1:
            raise ValueError("MiniMax H3 text segment exceeds the supported prompt length.")
        entries.extend(batches[0])

    def add_vision(data, video_block=False):
        entries.append((VISION_START, 1.0))
        entries.append((tokenizer._vision_entry(data, video_block), 1.0))
        entries.append((VISION_END, 1.0))

    counters = {"image": 0, "audio": 0, "video": 0}
    for item in items:
        kind = item["type"]
        if kind == "image":
            counters["image"] += 1
            add_text("<Picture %d>: " % counters["image"])
            add_vision(item["data"])
        elif kind == "audio":
            counters["audio"] += 1
            add_text("<Audio %d>: " % counters["audio"])
            cap = " ".join(str(item.get("caption") or "").split())
            if cap:
                add_text(f"{cap} ")
        elif kind == "video":
            frames = item["data"]
            timestamps = item.get("timestamps")
            if timestamps is None:
                timestamps = [i / 2.0 for i in range(frames.shape[0])]
            if frames.shape[0] % 2 == 1:
                frames = torch.cat([frames, frames[-1:]], dim=0)
                timestamps = list(timestamps) + [timestamps[-1]]
            counters["video"] += 1
            add_text("<Video %d>: " % counters["video"])
            for i in range(0, frames.shape[0], 2):
                add_text("<%.1f seconds>" % ((timestamps[i] + timestamps[i + 1]) / 2.0))
                add_vision(frames[i:i + 2], video_block=True)
        else:
            raise ValueError(f"Unknown reference kind {kind!r}.")
    add_text(prompt)
    if not entries:
        entries.append((151643, 1.0))
    return {"qwen3vl_32b": [entries]}


class MagikRefModTextEncode:
    CATEGORY = CATEGORY
    DESCRIPTION = (
        "Encode the prompt with the RefMod bundle presented to H3's native "
        "encoder, so <Picture n>, <Video n> and <Audio n> in the prompt name "
        "them, each kind counted in one sequence. Stands in for MiniMax H3 "
        "Reference to Video: its conditioning already carries the references "
        "(do not Apply the same bundle again) and 'latent' is the empty AV "
        "latent for the sampler. Needs the H3 video VAE for pictures and the "
        "audio VAE is never needed — voices arrive already encoded inside the "
        "bundle."
    )
    RETURN_TYPES = ("CONDITIONING", "STRING", "LATENT")
    RETURN_NAMES = ("conditioning", "reference_map", "latent")
    FUNCTION = "encode"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "clip": ("CLIP",),
            "prompt": ("STRING", {"multiline": True, "dynamicPrompts": True}),
            "width": ("INT", {"default": 1344, "min": 32, "max": 16384, "step": 32,
                "tooltip": "Generation width: sizes the empty latent."}),
            "height": ("INT", {"default": 768, "min": 32, "max": 16384, "step": 32}),
            "length": ("INT", {"default": 124, "min": 5, "max": 3600, "step": 17,
                "tooltip": "Frame count at 24 fps (124 = ~5 s)."}),
            "reference_fps": ("FLOAT", {"default": 24.0, "min": 1.0, "max": 120.0,
                "tooltip": "Playback rate assumed for a RefMod clip, to pick the frames H3's encoder "
                           "is shown (two a second). Stacks use stack_pictures instead."}),
            "max_total_tokens": ("INT", {"default": 0, "min": 0, "max": 2147483647,
                "tooltip": "Refuse RefMod bundles over this many reference tokens. 0 = no limit."}),
        }, "optional": {
            "mods": ("MAGIK_REF_MODS", {"tooltip": "RefMod bundle from a Magik RefMod Stack."}),
            "vae": ("VAE", {"tooltip": "H3 video VAE: reconstructs visual RefMods for the encoder. "
                                       "Not needed for audio-only bundles."}),
            "audio_vae": ("VAE", {"tooltip": "Unused in this pack: RefMod voices are already encoded. Kept so "
                                             "graphs wired like the original pack still connect."}),
            "voice_description_at_label": ("BOOLEAN", {"default": False,
                "tooltip": "Your voice references are used either way; this only decides where their descriptions "
                           "go. On: each voice RefMod's saved Voice description is also written right after its "
                           "<Audio N>: label, where H3's encoder is introduced to the reference. A RefMod set to "
                           "identity with a subject name leads with \"It is <name>'s voice\". Off: the bare "
                           "label, exactly as core writes it."}),
            "stack_pictures": (list(STACK_PICTURES), {"default": "every 4th",
                "tooltip": "EXPERIMENTAL: How many pictures of a RefMod the text encoder sees (only RefMods made "
                           "from several pictures; clips and single pictures aren't affected). More pictures may "
                           "help lock in identity and reduce bleeding when using several RefMods, but increase "
                           "memory use and generation time.\n\n"
                           "• every 4th (default): the first picture and every 4th after it. Fewest tokens; good "
                           "for a single RefMod.\n"
                           "• up to N: N pictures spread across the stack (set N in stack_pictures_n). Costs more, "
                           "possibly better identity retention.\n"
                           "• all: every picture. The most expensive, and can greatly increase generation time, "
                           "but early tests suggest it helps with bleed between similar-looking characters."}),
            "stack_pictures_n": ("INT", {"default": 8, "min": 1, "max": 1024,
                "tooltip": "How many pictures 'up to N' shows the text encoder, spread evenly across the stack. "
                           "Only used when stack_pictures is 'up to N'."}),
        }, "hidden": {"extra_pnginfo": "EXTRA_PNGINFO"}}

    def encode(self, clip, prompt, width=1344, height=768, length=124,
               reference_fps=24.0, max_total_tokens=0, mods=None, vae=None, audio_vae=None,
               voice_description_at_label=False, stack_pictures="every 4th", stack_pictures_n=8, extra_pnginfo=None):
        try:
            from comfy.text_encoders.minimax import MiniMaxH3Tokenizer
            from comfy.ldm.minimax.vae import MiniMaxH3VideoVAE
            from comfy_extras.nodes_minimax_h3 import _empty_av_latent
        except Exception as exc:
            raise RuntimeError("This ComfyUI has no native MiniMax H3 support; update it.") from exc

        native = isinstance(clip.tokenizer, MiniMaxH3Tokenizer)
        if not native and "minimax_ref_items" not in inspect.signature(clip.tokenize).parameters:
            raise ValueError("Connect an H3 CLIP (or a projected CLIP that accepts minimax_ref_items).")
        if not math.isfinite(reference_fps) or not 1 <= reference_fps <= 120:
            raise ValueError("reference_fps must be between 1 and 120.")

        active = [(m, s) for m, s in check_bundle(mods, "RefMod Text Encode") if s > 0]
        _budget(active, max_total_tokens)
        visual = any(getattr(m, "kind", None) != "audio" for m, _s in active)
        if visual and vae is None:
            raise ValueError("Connect the H3 video VAE to present pictures and clips to the encoder.")
        if visual and not isinstance(vae.first_stage_model, MiniMaxH3VideoVAE):
            raise ValueError("Visual references need the MiniMax H3 video VAE.")

        items, blocks, captions = [], [], {}
        t_start = time.perf_counter()
        # A copy is the same RefMod again: fetch its frames once and reuse
        # them for every label it gets.
        shown = {}
        voiced = 0
        if voice_description_at_label and not native:
            print("[MagikRefModTextEncode] voice_description_at_label needs the native H3 CLIP; ignored")
        for mod, strength in active:
            block = mod.ref_block(strength)
            if block is None:
                continue
            block["refmod"] = True          # lets a step-curve wrapper find it
            kind = block["kind"]
            if kind not in KIND_LABEL:
                raise ValueError(f"Reference '{mod.name}' has kind '{kind}', which this "
                                 "node cannot label (expected image, video or audio).")
            item = {"type": kind}
            caption = label_caption(mod) if kind == "audio" and voice_description_at_label and native else ""
            if caption:
                item["caption"] = caption
                captions[id(mod)] = caption
                voiced += 1
            if kind != "audio":
                first = id(mod) not in shown
                if first:
                    t0 = time.perf_counter()
                    shown[id(mod)] = encoder_view(mod, vae, reference_fps)
                frames, times, how = shown[id(mod)]
                # weakened as the latent the DiT receives is
                frames = soften(frames, strength, mod.latent_h, mod.latent_w)
                if kind == "image":
                    item["data"] = frames[:1].clone()
                    what = "1 picture"
                elif mod.source == "stack":
                    idx = stack_picks(frames.shape[0], stack_pictures, stack_pictures_n)
                    if stack_pictures == "every 4th":
                        # two to a block, as a clip sampled at two frames a second
                        item["data"], item["timestamps"] = frames[idx], [i / 2 for i in range(len(idx))]
                    else:
                        # a block each: every picture held for its second, sampled twice
                        item["data"] = frames[idx].repeat_interleave(2, dim=0)
                        item["timestamps"] = [k + d for k in range(len(idx)) for d in (0.0, 0.5)]
                    what = f"{len(idx)} of {frames.shape[0]} pictures"
                else:
                    item["data"] = frames.clone()
                    item["timestamps"] = times
                    what = f"{frames.shape[0]} frame{'s' if frames.shape[0] != 1 else ''}"
                if first:
                    print(f"[MagikRefModTextEncode] {refmod_label(mod)} for the encoder: {what}, {how} "
                          f"({time.perf_counter() - t0:.1f}s)")
            items.append(item)
            blocks.append(block)
        del shown
        if blocks:
            # Let the VAE's working memory go before the text encoder loads.
            mm.soft_empty_cache()
            refmod_tokens = sum(m.token_count for m, _s in active)
            print(f"[MagikRefModTextEncode] references ready in {time.perf_counter() - t_start:.1f}s: "
                  f"RefMods {refmod_tokens} tokens riding through every sampling step")

        if voiced:
            tokens = build_entries(clip.tokenizer, prompt, items)
            print(f"[MagikRefModTextEncode] voices described at their labels: {voiced}")
        else:
            tokens = clip.tokenize(prompt, minimax_ref_items=items)
        conditioning = clip.encode_from_tokens_scheduled(tokens)
        if blocks:
            print(f"[MagikRefModTextEncode] conditioning: {conditioning[0][0].shape[1]:,} tokens "
                  "(the prompt plus what the encoder was shown), also riding through every sampling step")
        out = []
        for embedding, metadata in conditioning:
            if "minimax_token_tags" not in metadata:
                raise ValueError("The encoder returned no H3 token tags; use an H3 CLIP.")
            metadata = dict(metadata)
            if blocks:
                metadata["minimax_refs"] = list(metadata.get("minimax_refs", [])) + blocks
            out.append([embedding, metadata])
        latent = _empty_av_latent(width, height, length)[0]
        return out, "\n".join(reference_lines(active, captions)) or "No references.", latent


# ------------------------------------------------------------------ OPSD
#
# Magik OPSD RefMod Text Encode = Text Encode + CodecOPSD (ComfyUI-CodecOPSD):
# codec pruning of each visual RefMod's tokens, the VLM reading only the kept
# vision tokens, and the keep masks attached to the minimax_refs blocks for the
# CodecOPSD LoRA node. CodecOPSD is found at run time, so the rest of this
# file works without it.

OPSD_PRUNING = ["default", "priority", "threshold", "off"]
OPSD_PRECISIONS = ["bf16", "fp32"]
_OPSD = None


def _load_opsd():
    """(codecopsd_glue, vlm) of the installed ComfyUI-CodecOPSD pack. Reuses the copy ComfyUI
    already imported; otherwise imports the two modules from the pack's folder without running its
    __init__ (which registers nodes)."""
    global _OPSD
    if _OPSD is not None:
        return _OPSD
    for name, module in list(sys.modules.items()):
        if module is None or not (name == "codecopsd_glue" or name.endswith(".codecopsd_glue")):
            continue
        other = sys.modules.get(name[:-len("codecopsd_glue")] + "vlm")
        if hasattr(module, "submit_gazes") and other is not None and hasattr(other, "check_clip"):
            _OPSD = (module, other)
            return _OPSD
    roots = [str(Path(__file__).resolve().parent.parent)]
    try:
        roots = list(folder_paths.get_folder_paths("custom_nodes")) + roots
    except Exception:
        pass
    pack = None
    for root in roots:
        try:
            entries = sorted(os.listdir(root))
        except OSError:
            continue
        for entry in entries:
            d = Path(root) / entry
            if all((d / f).is_file() for f in ("codecopsd_glue.py", "vlm.py", "patch.py")):
                pack = d
                break
        if pack is not None:
            break
    if pack is None:
        raise RuntimeError("OPSD Text Encode needs the ComfyUI-CodecOPSD pack in custom_nodes "
                           "(set codec_pruning to off and vlm_precision to fp32 to run without it).")
    pkg = "_magik_codecopsd"
    stub = types.ModuleType(pkg)
    stub.__path__ = [str(pack)]
    stub.__package__ = pkg
    sys.modules[pkg] = stub
    try:
        glue = importlib.import_module(pkg + ".codecopsd_glue")
        vlm = importlib.import_module(pkg + ".vlm")
    except Exception as exc:
        for name in [n for n in sys.modules if n == pkg or n.startswith(pkg + ".")]:
            del sys.modules[name]
        raise RuntimeError(f"Could not load ComfyUI-CodecOPSD from {pack}: {exc}. Install its "
                           "requirements.txt with the Python that runs ComfyUI.") from exc
    _OPSD = (glue, vlm)
    return _OPSD


def _or_pool(keep, height, width):
    """Pool a bool token mask [h, w] onto [height, width]: a cell is kept when any source token in it is."""
    def spans(n_out, n_in):
        return [(i * n_in // n_out, max(-(-(i + 1) * n_in // n_out), i * n_in // n_out + 1))
                for i in range(n_out)]
    rows = torch.stack([keep[lo:hi].any(0) for lo, hi in spans(height, keep.shape[0])])
    return torch.stack([rows[:, lo:hi].any(1) for lo, hi in spans(width, keep.shape[1])], 1)


def _latent_digest(mod):
    return hashlib.sha1(mod.latent.detach().cpu().contiguous().view(torch.uint8).numpy()).hexdigest()


def _opsd_masks(glue, mod, kind, frames, vae, mode, drop, vlm_on):
    """CodecOPSD keep masks of one visual RefMod: (keep, vlm_keep or None, pixel frames or None), bool
    [token frames, H/32, W/32] with exactly the RefMod's latent token grid.

    * picture: pruned as one image.
    * stack (its pictures are independent latent frames): every picture pruned as its own image, so
      x264 never runs motion search across unrelated photos.
    * clip: pruned as a 24 fps video on H3's token frames. The encoder frames of a clip are only two
      a second, so the clip is decoded in full from its latent (once: the masks are cached).
    """
    gazer = glue.gazer
    is_stack = kind != "image" and getattr(mod, "source", "") == "stack"
    is_clip = kind != "image" and not is_stack
    key = {"v": 1, "op": "opsd_mask", "latent": _latent_digest(mod), "shape": list(mod.latent.shape),
           "kind": kind, "stack": is_stack, "mode": mode,
           "drop": None if drop is None else round(float(drop), 6), "vlm": bool(vlm_on),
           "source": "decoded" if is_clip else ("stored" if mod.enc_times else "decoded"),
           "vae": latent_cache.vae_tag(vae) if is_clip else None,
           "settings": gazer.SETTINGS, "priority": [gazer.PRIORITY_SELECT, gazer.PRIORITY_DROP]}
    path = latent_cache.path_for("opsdmask", key)
    expected = int(mod.token_count)

    def finish(keep, vlm_keep, n_frames):
        if keep.numel() != expected:
            raise ValueError(
                f"{refmod_label(mod)}: codec pruning gave {keep.numel()} tokens but the RefMod has {expected} "
                f"(its pixel size must be a multiple of 32; the mask is {tuple(keep.shape)}).")
        return keep.bool(), (None if vlm_keep is None else vlm_keep.bool()), n_frames

    saved = latent_cache.load(path)
    if saved is not None and "keep" in saved and (not vlm_on or "vlm_keep" in saved) and (not is_clip or "frames" in saved):
        try:
            return finish(saved["keep"], saved.get("vlm_keep") if vlm_on else None,
                          int(saved["frames"]) if is_clip else None)
        except ValueError:
            pass                                    # a stale cache file: prune again

    n_frames = None
    if kind == "image":
        u8 = glue.to_uint8(frames[:1])[0]
        cond = torch.from_numpy(np.ascontiguousarray(u8)).permute(2, 0, 1)
        res = gazer.prune(cond, "image", gazer.MINIMAX_H3, None, vlm=vlm_on)
        keep, vlm_keep = res.keep, res.vlm_keep
    elif is_stack:
        if frames.shape[0] != mod.latent_t:
            raise ValueError(f"{refmod_label(mod)}: {frames.shape[0]} stack pictures for {mod.latent_t} latent frames.")
        u8 = glue.to_uint8(frames)
        with ThreadPoolExecutor(max(1, min(3, len(u8))), thread_name_prefix="magik_opsd_gaze") as pool:
            futures = [gazer.submit_prune(pool, torch.from_numpy(np.ascontiguousarray(u8[i])).permute(2, 0, 1),
                                          "image", gazer.MINIMAX_H3, None, vlm=vlm_on) for i in range(len(u8))]
            results = [f.result() for f in futures]
        keep = torch.cat([r.keep for r in results], dim=0)
        vlm_keep = torch.cat([r.vlm_keep for r in results], dim=0) if vlm_on else None
    else:
        pixels = _decoded(vae, mod.latent)
        u8 = glue.to_uint8(pixels)
        del pixels
        n_frames = int(u8.shape[0])
        if len(gazer.frame_groups(n_frames, gazer.MINIMAX_H3)) != mod.latent_t:
            raise ValueError(f"{refmod_label(mod)}: {n_frames} decoded frames do not match its {mod.latent_t} "
                             "latent frames on H3's 17n+5 frame grid.")
        overrides = {"video": {"select": "exact"}} if mode == "priority" else None
        cond = torch.from_numpy(np.ascontiguousarray(u8)).permute(0, 3, 1, 2)
        res = gazer.prune(cond, "video", gazer.MINIMAX_H3, drop, vlm=vlm_on, overrides=overrides)
        keep, vlm_keep = res.keep, res.vlm_keep
    out = {"keep": keep.to(torch.uint8)}
    if vlm_keep is not None:
        out["vlm_keep"] = vlm_keep.to(torch.uint8)
    if n_frames is not None:
        out["frames"] = torch.tensor(n_frames, dtype=torch.int64)
    latent_cache.save(path, out)
    return finish(keep, vlm_keep, n_frames)


def _clip_block_groups(gazer, n_frames, times, fps):
    """For each vision block the encoder is shown of a clip (two sampled frames each), the token frames
    of its mask that cover the pixel frames the block stands for."""
    picked = [min(int(round(t * fps)), n_frames - 1) for t in times]
    starts = gazer.frame_groups(n_frames, gazer.MINIMAX_H3)
    token_frame = [bisect.bisect_right(starts, f) - 1 for f in range(n_frames)]
    groups = []
    for b in range(-(-len(picked) // 2)):
        first = 0 if b == 0 else picked[2 * b - 1] + 1
        last = picked[min(2 * b + 2, len(picked)) - 1]
        first = min(first, last)
        groups.append(sorted({token_frame[f] for f in range(first, last + 1)}))
    return groups


def _opsd_keep_fn(vlm_entries, merge=2):
    """keep_fn(block_grids) for CodecOPSD's vlm.encode: a bool over every vision token the encoder is
    shown, in presentation order. `vlm_entries`: one {"vlm_keep": [T', h, w], "groups": [token frames
    per vision block]} per visual item, in the order the items were presented (copies included)."""
    def keep_fn(block_grids):
        grids = iter(block_grids)
        out = []
        for entry in vlm_entries:
            vk = entry["vlm_keep"].bool().cpu()
            for group in entry["groups"]:
                grid = next(grids, None)
                if grid is None:
                    raise ValueError("The encoder was shown fewer vision blocks than the RefMods account for.")
                gh, gw = grid
                group = [min(g, vk.shape[0] - 1) for g in group]
                out.append(_or_pool(vk[group].any(0), gh // merge, gw // merge).reshape(-1))
        if next(grids, None) is not None:
            raise ValueError("The encoder was shown more vision blocks than the RefMods account for.")
        return torch.cat(out) if out else torch.empty(0, dtype=torch.bool)
    return keep_fn


class MagikOPSDRefModTextEncode:
    CATEGORY = CATEGORY
    DESCRIPTION = (
        "Magik RefMod Text Encode with CodecOPSD codec pruning. Presents the RefMod bundle to H3's "
        "encoder like Text Encode (so <Picture n>, <Video n> and <Audio n> work, with the same "
        "reference_map and latent), then prunes each visual RefMod's tokens with CodecOPSD and lets "
        "the VLM read only the kept vision tokens. The keep masks ride in the conditioning for the "
        "CodecOPSD LoRA node on the model. Needs the ComfyUI-CodecOPSD pack. codec_pruning off with "
        "vlm_precision fp32 is Text Encode again."
    )
    RETURN_TYPES = ("CONDITIONING", "STRING", "LATENT")
    RETURN_NAMES = ("conditioning", "reference_map", "latent")
    FUNCTION = "encode"

    @classmethod
    def INPUT_TYPES(cls):
        base = MagikRefModTextEncode.INPUT_TYPES()
        required = dict(base["required"])
        required.update({
            "codec_pruning": (OPSD_PRUNING, {"default": "default",
                "tooltip": "default: drop 66% of each clip's tokens at 480p (70% at 768p), or more where the "
                           "codec finds more redundancy.\npriority: drop exactly drop_rate % of each clip.\n"
                           "threshold: only what the codec finds redundant.\noff: keep every token. Pictures "
                           "and stack pictures always use the codec's threshold decision."}),
            "drop_rate": ("INT", {"default": 66, "min": 5, "max": 95, "step": 1,
                "tooltip": "Percent of each clip RefMod dropped. Only used when codec_pruning is priority."}),
            "vlm_drop": ("BOOLEAN", {"default": True,
                "tooltip": "The VLM reads only the kept vision tokens, as the CodecOPSD LoRA was trained. "
                           "Ignored when codec_pruning is off."}),
            "vlm_precision": (OPSD_PRECISIONS, {"default": "bf16",
                "tooltip": "bf16: the VLM computes in bfloat16, as MiniMax runs it (about 4x faster).\n"
                           "fp32: ComfyUI's own text encoder path (with codec_pruning off this is exactly "
                           "Magik RefMod Text Encode)."}),
        })
        return {"required": required, "optional": base["optional"], "hidden": base["hidden"]}

    def encode(self, clip, prompt, width=1344, height=768, length=124,
               reference_fps=24.0, max_total_tokens=0, codec_pruning="default", drop_rate=66,
               vlm_drop=True, vlm_precision="bf16", mods=None, vae=None, audio_vae=None,
               voice_description_at_label=False, stack_pictures="every 4th", stack_pictures_n=8,
               extra_pnginfo=None):
        try:
            from comfy.text_encoders.minimax import MiniMaxH3Tokenizer
            from comfy.ldm.minimax.vae import MiniMaxH3VideoVAE
            from comfy_extras.nodes_minimax_h3 import _empty_av_latent
        except Exception as exc:
            raise RuntimeError("This ComfyUI has no native MiniMax H3 support; update it.") from exc

        native = isinstance(clip.tokenizer, MiniMaxH3Tokenizer)
        if not native and "minimax_ref_items" not in inspect.signature(clip.tokenize).parameters:
            raise ValueError("Connect an H3 CLIP (or a projected CLIP that accepts minimax_ref_items).")
        if not math.isfinite(reference_fps) or not 1 <= reference_fps <= 120:
            raise ValueError("reference_fps must be between 1 and 120.")

        active = [(m, s) for m, s in check_bundle(mods, "OPSD RefMod Text Encode") if s > 0]
        _budget(active, max_total_tokens)
        visual = any(getattr(m, "kind", None) != "audio" for m, _s in active)
        if visual and vae is None:
            raise ValueError("Connect the H3 video VAE to present pictures and clips to the encoder.")
        if visual and not isinstance(vae.first_stage_model, MiniMaxH3VideoVAE):
            raise ValueError("Visual references need the MiniMax H3 video VAE.")

        gaze_on = codec_pruning != "off" and visual
        vlm_on = bool(vlm_drop) and gaze_on
        use_opsd_vlm = bool(active) and (gaze_on or vlm_precision == "bf16")
        glue = opsd_vlm = None
        drop = None
        if gaze_on or use_opsd_vlm:
            glue, opsd_vlm = _load_opsd()
            opsd_vlm.check_clip(clip)
        if gaze_on:
            problem = glue.reader_problem()
            if problem:
                raise RuntimeError(f"CodecOPSD: {problem}.")
            if codec_pruning == "default":
                drop = glue.video_drop_default(height, width)
            elif codec_pruning == "priority":
                drop = float(drop_rate) / 100.0

        items, blocks, captions = [], [], {}
        vlm_entries, visual_blocks = [], []
        pruned = {}
        t_start = time.perf_counter()
        shown = {}
        voiced = 0
        if voice_description_at_label and not native:
            print("[MagikOPSDRefModTextEncode] voice_description_at_label needs the native H3 CLIP; ignored")
        for mod, strength in active:
            block = mod.ref_block(strength)
            if block is None:
                continue
            block["refmod"] = True          # lets a step-curve wrapper find it
            kind = block["kind"]
            if kind not in KIND_LABEL:
                raise ValueError(f"Reference '{mod.name}' has kind '{kind}', which this "
                                 "node cannot label (expected image, video or audio).")
            item = {"type": kind}
            caption = label_caption(mod) if kind == "audio" and voice_description_at_label and native else ""
            if caption:
                item["caption"] = caption
                captions[id(mod)] = caption
                voiced += 1
            if kind != "audio":
                first = id(mod) not in shown
                if first:
                    t0 = time.perf_counter()
                    shown[id(mod)] = encoder_view(mod, vae, reference_fps)
                frames, times, how = shown[id(mod)]
                # masks come from the un-softened frames, once per RefMod (copies share them)
                if gaze_on and id(mod) not in pruned:
                    tp = time.perf_counter()
                    pruned[id(mod)] = _opsd_masks(glue, mod, kind, frames, vae, codec_pruning, drop, vlm_on)
                    print(f"[MagikOPSDRefModTextEncode] {refmod_label(mod)} codec pruning "
                          f"({time.perf_counter() - tp:.1f}s)")
                keep, vlm_keep, n_pixel_frames = pruned.get(id(mod), (None, None, None))
                frames = soften(frames, strength, mod.latent_h, mod.latent_w)
                groups = None
                if kind == "image":
                    item["data"] = frames[:1].clone()
                    what = "1 picture"
                    groups = [[0]]
                elif mod.source == "stack":
                    idx = stack_picks(frames.shape[0], stack_pictures, stack_pictures_n)
                    if stack_pictures == "every 4th":
                        item["data"], item["timestamps"] = frames[idx], [i / 2 for i in range(len(idx))]
                        groups = [idx[b:b + 2] for b in range(0, len(idx), 2)]
                    else:
                        item["data"] = frames[idx].repeat_interleave(2, dim=0)
                        item["timestamps"] = [k + d for k in range(len(idx)) for d in (0.0, 0.5)]
                        groups = [[i] for i in idx]
                    what = f"{len(idx)} of {frames.shape[0]} pictures"
                else:
                    item["data"] = frames.clone()
                    item["timestamps"] = times
                    what = f"{frames.shape[0]} frame{'s' if frames.shape[0] != 1 else ''}"
                    if vlm_on:
                        groups = _clip_block_groups(glue.gazer, n_pixel_frames, times, reference_fps)
                if vlm_on:
                    vlm_entries.append({"vlm_keep": vlm_keep, "groups": groups})
                if gaze_on:
                    block["codecopsd"] = {"keep": keep.reshape(-1).clone(), "text_rows": None}
                    visual_blocks.append(block)
                if first:
                    print(f"[MagikOPSDRefModTextEncode] {refmod_label(mod)} for the encoder: {what}, {how} "
                          f"({time.perf_counter() - t0:.1f}s)")
            items.append(item)
            blocks.append(block)
        del shown
        if blocks:
            # Let the VAE's working memory go before the text encoder loads.
            mm.soft_empty_cache()
            refmod_tokens = sum(m.token_count for m, _s in active)
            print(f"[MagikOPSDRefModTextEncode] references ready in {time.perf_counter() - t_start:.1f}s: "
                  f"RefMods {refmod_tokens} tokens before pruning")

        if voiced:
            tokens = build_entries(clip.tokenizer, prompt, items)
            print(f"[MagikOPSDRefModTextEncode] voices described at their labels: {voiced}")
        else:
            tokens = clip.tokenize(prompt, minimax_ref_items=items)
        state = {}
        if use_opsd_vlm and blocks:
            keep_fn = _opsd_keep_fn(vlm_entries) if vlm_on else None
            conditioning = opsd_vlm.encode(clip, tokens, keep_fn, state, vlm_precision)
        else:
            conditioning = clip.encode_from_tokens_scheduled(tokens)
        text_rows = state.get("text_rows")
        summary = None
        if gaze_on:
            for blk in visual_blocks:
                blk["codecopsd"]["text_rows"] = text_rows
            kept, total = glue.kept_share([b["codecopsd"]["keep"] for b in visual_blocks])
            summary = {"pruning": codec_pruning, "drop": drop, "vlm_drop": vlm_on, "kept": kept, "total": total}
            print(f"[MagikOPSDRefModTextEncode] OPSD ({codec_pruning}): kept {kept:,}/{total:,} reference tokens "
                  f"({100.0 * kept / max(total, 1):.1f}%)"
                  + (f", VLM kept {state.get('vision_kept'):,}/{state.get('vision_total'):,} vision tokens"
                     if vlm_on and state.get("vision_total") is not None else "")
                  + f" in {time.perf_counter() - t_start:.1f}s")
        if blocks:
            print(f"[MagikOPSDRefModTextEncode] conditioning: {conditioning[0][0].shape[1]:,} tokens")
        out = []
        for embedding, metadata in conditioning:
            if "minimax_token_tags" not in metadata:
                raise ValueError("The encoder returned no H3 token tags; use an H3 CLIP.")
            metadata = dict(metadata)
            if blocks:
                metadata["minimax_refs"] = list(metadata.get("minimax_refs", [])) + blocks
            if summary is not None:
                metadata["codecopsd"] = summary
            out.append([embedding, metadata])
        latent = _empty_av_latent(width, height, length)[0]
        return out, "\n".join(reference_lines(active, captions)) or "No references.", latent


class MagikRefModApply:
    CATEGORY = CATEGORY
    DESCRIPTION = (
        "Append the bundle's references to existing H3 conditioning. The prompt "
        "cannot name them this way; use Text Encode for <Picture n> labels. "
        "'retention' multiplies every entry's strength."
    )
    RETURN_TYPES = ("CONDITIONING",)
    RETURN_NAMES = ("conditioning",)
    FUNCTION = "apply"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "conditioning": ("CONDITIONING",),
            "mods": ("MAGIK_REF_MODS",),
            "retention": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01,
                "tooltip": "Master multiplier on every entry's strength. 1 = as picked."}),
            "max_total_tokens": ("INT", {"default": 0, "min": 0, "max": 2147483647,
                "tooltip": "Refuse bundles over this many reference tokens. 0 = no limit."}),
        }}

    def apply(self, conditioning, mods, retention=1.0, max_total_tokens=0):
        rows = check_bundle(mods, "RefMod Apply")
        factor = max(0.0, min(1.0, float(retention)))
        active = [(m, min(1.0, s * factor)) for m, s in rows if s * factor > 0]
        _budget(active, max_total_tokens)
        blocks = []
        for mod, strength in active:
            block = mod.ref_block(strength)
            if block is not None:
                block["refmod"] = True
                blocks.append(block)
        out = []
        for entry in conditioning:
            meta = dict(entry[1])
            meta["minimax_refs"] = list(meta.get("minimax_refs", [])) + blocks
            out.append([entry[0], meta])
        if blocks:
            print(f"[MagikRefModApply] attached {len(blocks)} reference "
                  f"block{'s' if len(blocks) != 1 else ''} "
                  f"({sum(m.token_count for m, _s in active)} tokens)")
        return (out,)


class MagikReferenceMap:
    DESCRIPTION = ("The Text Encode's reference_map without the encode: every reference's label in the order the "
                   "model reads them, the RefMods numbered per kind. Wire it the same mods as the Text Encode. "
                   "It shows the map as you edit the graph, with a Copy "
                   "button for pasting it into an LLM, and outputs it for an LLM node writing the prompt.")
    CATEGORY = CATEGORY
    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("reference_map",)
    FUNCTION = "reference_map"

    @classmethod
    def INPUT_TYPES(cls):
        return {"optional": {
            "mods": ("MAGIK_REF_MODS", {"tooltip": "The RefMod bundle the Text Encode gets."}),
        }}

    def reference_map(self, mods=None):
        active = [(m, s) for m, s in check_bundle(mods, "Reference Map") if s > 0]
        return ("\n".join(reference_lines(active)) or "No references.",)


NODE_CLASS_MAPPINGS = {
    "MagikRefModTextEncode": MagikRefModTextEncode,
    "MagikOPSDRefModTextEncode": MagikOPSDRefModTextEncode,
    "MagikRefModApply": MagikRefModApply,
    "MagikReferenceMap": MagikReferenceMap,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "MagikRefModTextEncode": "Magik RefMod Text Encode",
    "MagikOPSDRefModTextEncode": "Magik OPSD Refmod Text Encode",
    "MagikRefModApply": "Magik RefMod Apply",
    "MagikReferenceMap": "Magik Reference Map",
}
