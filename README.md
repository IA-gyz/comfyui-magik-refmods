# Magik RefMods

A standalone ComfyUI pack for **MiniMax H3 RefMods**: saved references you can
make from a few photos of a character, a clip of a place, or a recording of a
voice, then drop into any prompt from then on. Much like a LoRA, but without
the training cost — no re-uploading, no re-cropping, and it looks the same
every time you use it.

This is the **minimal variant**: it contains only the RefMod pipeline.
Compared to the pack it was extracted from there is no Media Loader node, no
SAM subject masking, no visual crop editor and no masked-clip editing
support. What remains is the full create → save → select → apply loop.

Encoding steps were adapted from ComfyUI-MiniMaxH3Mod by Luisa
(luisacaotica), MIT License — see LICENSE and the header notes in
`magik_core.py`.

## Before you start

- **An H3 reference-capable model.** RefMods are references: use a `ref2va`
  H3 model, or one of the fl2va/ref2va hybrid models that enable reference
  capabilities with fl2va quality (direct drop-ins, no special nodes).
- The **H3 video VAE** (for looks) and optionally the **H3 audio VAE**
  (voices arrive pre-encoded, but the audio VAE is used on creation).
- ComfyUI with native MiniMax H3 support (`comfy_extras/nodes_minimax_h3`).

## Install

Copy this folder into `ComfyUI/custom_nodes/` and restart. Requirements
(`av`, for reference videos) install via the Manager or
`pip install -r requirements.txt`.

## The nodes (category: Magik → RefMods)

| Node | File | What it does |
|---|---|---|
| **Magik RefMod Create** | `magik_refmod_create.py` | Encode pictures / clips / a voice into one RefMod and save it under `models/magik_refmods`, with a preview image. `OUTPUT_NODE`; returns the fresh bundle too. |
| **Magik RefMod Stack** | `magik_refmod_stack.py` | Pick saved RefMods from a thumbnail library panel on the node; per-channel weights (up to 1 = strength, above 1 = copies); token budget. Returns `(MAGIK_REF_MODS, STRING)` = mods, labels. |
| **Magik RefMod Text Encode** | `magik_refmod_encode.py` | The apply step: presents the bundle to H3's native text/vision encoder so the prompt can cite `<Picture n>` / `<Audio n>`. Returns conditioning, the reference map, and the empty AV latent for the sampler. |
| **Magik OPSD Refmod Text Encode** | `magik_refmod_encode.py` | Text Encode plus CodecOPSD codec pruning and VLM token drop: prunes each visual RefMod's tokens, lets the VLM read only the kept vision tokens, and attaches the keep masks for the *CodecOPSD LoRA* node. Needs the ComfyUI-CodecOPSD pack. |
| **Magik RefMod Apply** | `magik_refmod_encode.py` | Append reference blocks to conditioning encoded elsewhere (no labels). |
| **Magik Reference Map** | `magik_refmod_encode.py` | The labels the Text Encode will assign, without encoding — handy for an LLM prompt writer. |
| **Magik RefMod Inspect** | `magik_refmod_inspect.py` | Decode a RefMod back into pictures / sound to see what the model is given. |
| **Magik RefMod Edit** + **Magik RefMod Store Encoder Frames** | `magik_refmod_edit.py` | Reorder / drop / add stored frames, replace the voice, edit header fields; store encoder frames into older files so Text Encode runs faster. |
| **Magik Refmod Set Cover Pic** | `magik_refmod_cover.py` | Save an image as a RefMod's cover (`<name>.png` beside the file, the card thumbnail). Takes a file name or a bundle entry; passes the bundle through. |
| **Magik Refmod Cover Pic** | `magik_refmod_cover.py` | Output a RefMod's cover image as `IMAGE`; falls back to the first decoded frame (H3 VAE) when no cover is saved. |

## OPSD Text Encode (CodecOPSD)

`Magik OPSD Refmod Text Encode` takes the same inputs as Text Encode and adds
`codec_pruning`, `drop_rate`, `vlm_drop` and `vlm_precision`. Use it with the
`CodecOPSD LoRA` node on the model (after your other LoRAs), exactly as in the
ComfyUI-CodecOPSD workflows.

- Install **ComfyUI-CodecOPSD** into `custom_nodes` and its `requirements.txt`
  with ComfyUI's Python. Nothing else in this pack needs it.
- Pictures and each picture of a stack are pruned as independent images. A clip
  is pruned as a 24 fps video, decoded in full from its latent once; the masks
  are cached in `input/magik/cache` (`opsdmask_*`), so prompt edits are fast.
- Masks follow the RefMod's own stored size, not CodecOPSD's 1024-2048 picture
  resizing, so they can differ a little from the CodecOPSD node's.
- `codec_pruning` off with `vlm_precision` fp32 is the same as Text Encode.
- Don't also run CodecOPSD's own Reference to Video node on the same references.

## Typical workflow

```
Upload files in the library's Create tab  →  Magik RefMod Create (queued for you)
        saved to models/magik_refmods
Magik RefMod Stack  (pick thumbnails, set weights)
        mods ──▶  Magik RefMod Text Encode (clip + prompt + H3 VAE)
        conditioning ──▶ sampler ──▶ VAE Decode ──▶ video
```

Stacks chain: a Stack's `mods` input accepts another Stack's bundle so two
characters can share one Text Encode.

## Where things live

- **RefMod files**: `models/magik_refmods/**` (registered as a ComfyUI model
  folder, so `extra_model_paths.yaml` mappings work). A legacy
  `models/refmods` folder is still *read* if it exists, so libraries made
  with the original pack remain usable; new saves always go to
  `magik_refmods`.
- **Saved stacks (presets)**: `<user dir>/magik_refmod_presets/*.json`.
- **Create-tab uploads**: `input/magik/refmod_uploads/` (swept once used).
- **Decoder cache**: `input/magik/cache/` (safe to delete).
- **Inspect previews**: `temp/magik_inspect/`.

## HTTP API

The frontend talks to `/magik/token`, `/magik/upload`,
`/magik/refmod_uploads/sweep`, `/magik/refmods*` (list / preview / rename /
meta / delete / set_preview) and `/magik/refmod_presets*`
(list / save / load / match / meta / category / delete). All mutating routes
require the `X-Magik-Token` session header fetched from
`/magik/token`; cross-origin requests are refused. See `magik_api.py`.

## Socket types

Bundles travel on `MAGIK_REF_MODS` sockets. The type is duck-typed at run
time (a list of `(mod, strength)` pairs), but the socket name is
Magik-specific: these nodes deliberately do **not** connect to the original
MiniMax H3 pack's `H3_REF_MODS` sockets.

## Minimal-variant limits

- No Media Loader: the Create tab uploads files directly; clips are used
  from their start (the node's `latent_frames` still applies); the Text
  Encode has no `references` input.
- No SAM masking: no subject blur on create/edit, no background-blur
  preview in Inspect, and the `stored_blur` inputs are gone.
- No masked-clip editing: the Text Encode always samples at the width ×
  height × length you set; there is no edit-latent passthrough.
