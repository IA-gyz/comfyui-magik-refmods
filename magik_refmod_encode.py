"""RefMod consumers: put a bundle into H3 conditioning.

Two ways in:

* Text Encode — presents each reference to H3's native text/vision encoder
  during tokenization, so the prompt can cite <Picture n> / <Video n> /
  <Audio n>. This is the path the model was trained on.
* Apply — appends the reference blocks to conditioning that was encoded
  elsewhere. No labels; the model sees the references but the prompt
  cannot name them.
"""

import hashlib
import inspect
import math
import time

import torch

import comfy.model_management as mm

from .magik_core import (check_bundle, decode_for_encoder, pack_frames, unpack_frames,
                          stored_record, soften)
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
    "MagikRefModApply": MagikRefModApply,
    "MagikReferenceMap": MagikReferenceMap,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "MagikRefModTextEncode": "Magik RefMod Text Encode",
    "MagikRefModApply": "Magik RefMod Apply",
    "MagikReferenceMap": "Magik Reference Map",
}
