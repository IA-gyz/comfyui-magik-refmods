"""Get and set a RefMod's cover picture from inside a workflow.

The cover is the image the library shows on a RefMod's card: a sidecar file
next to the `.safetensors` in models/magik_refmods, named after it
(`<stem>.png` — the same file the library's "Add preview" button and Magik
RefMod Create's write_preview option produce). One image per RefMod file.

Magik Refmod Set Cover Pic writes that sidecar from an IMAGE input, so a
cover can come from anywhere in a workflow (a Load Image, a rendered frame,
another RefMod inspected) instead of only from an upload. Magik Refmod
Get Cover Pic reads it back as an IMAGE. Both take the RefMod either as a file
name or as an entry of a bundle.
"""

import io
import os

from .magik_refmod_stack import resolve_file, split_member, set_preview, PREVIEW_EXT


def _rel_of_mod(mod):
    """A loaded RefMod's stem relative to its RefMod root, or None when the
    mod has no file on disk (a hand-built bundle entry)."""
    path = getattr(mod, "path", "") or ""
    if not path:
        return None
    from .magik_refmod_stack import _root_of
    root = _root_of(path + ".safetensors")
    if root is None:
        return None
    return os.path.relpath(path, root).replace("\\", "/")


def cover_rel(file, mods, index):
    """The relative stem whose sidecar image is the cover: `file` when given,
    otherwise the `index`-th entry of the `mods` bundle. A '#i' member suffix
    addresses the bundle's file, whose one cover the members share."""
    if file and file.strip():
        rel, _member = split_member(file.strip().replace("\\", "/"))
        return rel
    from .magik_core import check_bundle
    rows = check_bundle(mods, "Magik Refmod Set Cover Pic")
    if not rows:
        raise ValueError("Give a RefMod file name, or connect a bundle to 'mods'.")
    if not 0 <= index < len(rows):
        raise ValueError(f"'index' {index} is outside the bundle (0\u2013{len(rows) - 1}).")
    rel = _rel_of_mod(rows[index][0])
    if not rel:
        raise ValueError("That bundle entry has no file on disk; give the RefMod's name in 'file' instead.")
    return rel


def image_to_png(image):
    """First frame of an IMAGE batch ([N, H, W, 3] float in 0..1) as PNG bytes."""
    import numpy as np
    import torch
    from PIL import Image
    if not isinstance(image, torch.Tensor) or image.ndim != 4 or image.shape[-1] != 3:
        raise ValueError(f"Expected an IMAGE batch [N, H, W, 3], got {type(image).__name__}.")
    arr = (image[0].float().clamp(0, 1).cpu().numpy() * 255).round().astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(arr).save(buf, "PNG")
    return buf.getvalue()


def _load_cover_tensor(path):
    """A cover image file as [1, H, W, 3] float in 0..1, the IMAGE shape."""
    import numpy as np
    import torch
    from PIL import Image, ImageOps
    img = ImageOps.exif_transpose(Image.open(path)).convert("RGB")
    arr = np.asarray(img).astype(np.float32) / 255.0
    return torch.from_numpy(arr)[None, ...]


def _mod_for(rel):
    """The loaded RefMod behind a relative stem (a '#i' suffix picks a bundle
    member)."""
    from .magik_core import load_cached
    base, member = split_member(rel)
    saf = resolve_file(base, (".safetensors",))
    if not saf:
        raise FileNotFoundError(f"RefMod '{base}' was not found under models/magik_refmods.")
    return load_cached(saf[:-len(".safetensors")], member)


class MagikRefModCoverPic:
    CATEGORY = "Magik/RefMods"
    DESCRIPTION = (
        "Output a RefMod's cover picture as an IMAGE: the image saved beside "
        "its file under models/magik_refmods (<name>.png, the library card's "
        "thumbnail — set with Magik Refmod Set Cover Pic or the library's "
        "preview button). Give the RefMod as 'file' or as entry 'index' of a "
        "connected 'mods' bundle. When no cover image exists, the RefMod's "
        "first frame is decoded through the H3 video VAE instead, if 'vae' "
        "is connected; a voice RefMod always needs a cover set first."
    )
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("cover",)
    FUNCTION = "get_cover"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "file": ("STRING", {"default": "", "tooltip": "RefMod file name under models/magik_refmods, e.g. characters/hero_visual. Leave empty to use entry 'index' of 'mods'."}),
            },
            "optional": {
                "mods": ("MAGIK_REF_MODS", {"tooltip": "A stack's bundle; entry 'index' of it is read."}),
                "index": ("INT", {"default": 0, "min": 0, "max": 10000, "tooltip": "Which entry of 'mods' to read the cover of."}),
                "vae": ("VAE", {"tooltip": "MiniMax H3 video VAE, to decode the first frame when no cover image is saved."}),
            },
        }

    @classmethod
    def IS_CHANGED(cls, file="", mods=None, index=0, **kwargs):
        # Re-run when the cover file on disk is rewritten.
        try:
            path = resolve_file(cover_rel(file, mods, index), PREVIEW_EXT)
            if path:
                st = os.stat(path)
                return (path, st.st_size, st.st_mtime_ns)
        except Exception:
            pass
        return float("nan")

    def get_cover(self, file, mods=None, index=0, vae=None):
        from .magik_core import check_bundle, decode_for_encoder
        rel = cover_rel(file, mods, index)
        path = resolve_file(rel, PREVIEW_EXT)
        if path:
            return (_load_cover_tensor(path),)
        if file and file.strip():
            mod = _mod_for(file.strip().replace("\\", "/"))
        else:
            rows = check_bundle(mods, "Magik Refmod Get Cover Pic")
            mod = rows[index][0]
        if mod.kind == "audio":
            raise ValueError(f"'{rel}' is a voice RefMod and has no cover picture; "
                             "set one with Magik Refmod Set Cover Pic.")
        if vae is None:
            raise FileNotFoundError(f"'{rel}' has no cover image beside its file; "
                                    "set one with Magik Refmod Set Cover Pic, or connect "
                                    "the H3 video VAE to 'vae' to use its first frame.")
        frames, _times = decode_for_encoder(mod, vae)
        return (frames[:1],)


class MagikRefModSetCoverPic:
    CATEGORY = "Magik/RefMods"
    DESCRIPTION = (
        "Save an image as a RefMod's cover picture: the first frame of 'image' "
        "is written as <name>.png beside the RefMod's file under "
        "models/magik_refmods, replacing any other cover image there \u2014 the "
        "picture the library shows on the card. Give the RefMod as 'file' "
        "(e.g. characters/hero_visual) or as entry 'index' of a connected "
        "'mods' bundle; the bundle is passed through unchanged, so the node "
        "can sit inline in a stack-to-encode flow."
    )
    OUTPUT_NODE = True
    RETURN_TYPES = ("MAGIK_REF_MODS",)
    RETURN_NAMES = ("mods",)
    FUNCTION = "set_cover"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "file": ("STRING", {"default": "", "tooltip": "RefMod file name under models/magik_refmods, e.g. characters/hero_visual. Leave empty to use entry 'index' of 'mods'."}),
                "image": ("IMAGE", {"tooltip": "The cover: its first frame becomes <name>.png beside the RefMod's file."}),
            },
            "optional": {
                "mods": ("MAGIK_REF_MODS", {"tooltip": "A stack's bundle; entry 'index' of it gets the cover. Passed through unchanged."}),
                "index": ("INT", {"default": 0, "min": 0, "max": 10000, "tooltip": "Which entry of 'mods' to set the cover of."}),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")

    def set_cover(self, file, image, mods=None, index=0):
        from .magik_core import check_bundle
        rel = cover_rel(file, mods, index)
        saved = set_preview(rel, image_to_png(image))
        print(f"[MagikRefModSetCoverPic] cover for '{rel}' saved as {os.path.basename(saved)}")
        return (check_bundle(mods, "Magik Refmod Set Cover Pic"),)


NODE_CLASS_MAPPINGS = {"MagikRefModCoverPic": MagikRefModCoverPic,
                       "MagikRefModSetCoverPic": MagikRefModSetCoverPic}
NODE_DISPLAY_NAME_MAPPINGS = {"MagikRefModCoverPic": "Magik Refmod Get Cover Pic",
                              "MagikRefModSetCoverPic": "Magik Refmod Set Cover Pic"}
