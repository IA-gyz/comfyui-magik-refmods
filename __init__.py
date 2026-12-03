from .magik_refmod_encode import NODE_CLASS_MAPPINGS, NODE_DISPLAY_NAME_MAPPINGS

# Every node module lives behind a failure-isolated import, so one broken
# dependency costs its node, not the whole pack.
NODE_CLASS_MAPPINGS = dict(NODE_CLASS_MAPPINGS)
NODE_DISPLAY_NAME_MAPPINGS = dict(NODE_DISPLAY_NAME_MAPPINGS)

try:
    from . import magik_refmod_stack  # noqa: F401  (also registers models/magik_refmods)
    NODE_CLASS_MAPPINGS.update(magik_refmod_stack.NODE_CLASS_MAPPINGS)
    NODE_DISPLAY_NAME_MAPPINGS.update(magik_refmod_stack.NODE_DISPLAY_NAME_MAPPINGS)
except Exception as exc:  # pragma: no cover
    print(f"[Magik] RefMod Stack unavailable: {exc}")

try:
    from . import magik_refmod_create  # noqa: F401
    NODE_CLASS_MAPPINGS.update(magik_refmod_create.NODE_CLASS_MAPPINGS)
    NODE_DISPLAY_NAME_MAPPINGS.update(magik_refmod_create.NODE_DISPLAY_NAME_MAPPINGS)
except Exception as exc:  # pragma: no cover
    print(f"[Magik] RefMod Create unavailable: {exc}")

try:
    from . import magik_refmod_inspect  # noqa: F401
    NODE_CLASS_MAPPINGS.update(magik_refmod_inspect.NODE_CLASS_MAPPINGS)
    NODE_DISPLAY_NAME_MAPPINGS.update(magik_refmod_inspect.NODE_DISPLAY_NAME_MAPPINGS)
except Exception as exc:  # pragma: no cover
    print(f"[Magik] RefMod Inspect unavailable: {exc}")

try:
    from . import magik_refmod_edit  # noqa: F401
    NODE_CLASS_MAPPINGS.update(magik_refmod_edit.NODE_CLASS_MAPPINGS)
    NODE_DISPLAY_NAME_MAPPINGS.update(magik_refmod_edit.NODE_DISPLAY_NAME_MAPPINGS)
except Exception as exc:  # pragma: no cover
    print(f"[Magik] RefMod Edit unavailable: {exc}")

try:
    from . import magik_refmod_cover  # noqa: F401
    NODE_CLASS_MAPPINGS.update(magik_refmod_cover.NODE_CLASS_MAPPINGS)
    NODE_DISPLAY_NAME_MAPPINGS.update(magik_refmod_cover.NODE_DISPLAY_NAME_MAPPINGS)
except Exception as exc:  # pragma: no cover
    print(f"[Magik] RefMod Cover unavailable: {exc}")

# Registers the token / upload / library / preset routes when running inside
# ComfyUI. Import failures here must never take the nodes down with them.
try:
    from . import magik_api  # noqa: F401
except Exception as exc:  # pragma: no cover
    print(f"[Magik] API routes unavailable: {exc}")

WEB_DIRECTORY = "./web"

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
