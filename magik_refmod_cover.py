"""Set a RefMod's cover picture from inside a workflow.

The cover is the image the library shows on a RefMod's card: a sidecar file
next to the `.safetensors` in models/magik_refmods, named after it
(`<stem>.png` — the same file the library's "Add preview" button and Magik
RefMod Create's write_preview option produce). One image per RefMod file.

This node writes that sidecar from an IMAGE input, so a cover can come from
anywhere in a workflow (a Load Image, a rendered frame, another RefMod
inspected) instead of only from an upload. It takes the RefMod either as a
file name or as an entry of a bundle, and passes the bundle through
unchanged so it can sit inline before Text Encode.
"""

import io
import os

from .magik_refmod_stack import resolve_file, split_member, set_preview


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


NODE_CLASS_MAPPINGS = {"MagikRefModSetCoverPic": MagikRefModSetCoverPic}
NODE_DISPLAY_NAME_MAPPINGS = {"MagikRefModSetCoverPic": "Magik Refmod Set Cover Pic"}
