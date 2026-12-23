"""Thin CLI wrapper around Microsoft MarkItDown for opengit bot attachments.

Always emits a single UTF-8 JSON object on stdout:
  {"ok": true, "markdown": "...", "title": "...", "truncated": false}
  {"ok": false, "error": "..."}
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

VERSION = "0.1.0"
DEFAULT_MAX_CHARS = 512_000


def _emit(payload: dict[str, object], exit_code: int = 0) -> int:
    reconfigure = getattr(sys.stdout, "reconfigure", None)
    if callable(reconfigure):
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    sys.stdout.write(json.dumps(payload, ensure_ascii=True) + "\n")
    sys.stdout.flush()
    return exit_code


def _build_converter(
    llm_model: str | None,
    llm_base_url: str | None,
    llm_api_key: str | None,
    llm_prompt: str | None,
):
    from markitdown import MarkItDown  # type: ignore[import-not-found]

    kwargs: dict[str, object] = {}
    if llm_model and llm_base_url:
        try:
            from openai import OpenAI  # type: ignore[import-not-found]

            kwargs["llm_client"] = OpenAI(
                base_url=llm_base_url,
                api_key=llm_api_key or "unused",
            )
            kwargs["llm_model"] = llm_model
            if llm_prompt:
                kwargs["llm_prompt"] = llm_prompt
        except Exception:
            # Optional OpenAI client unavailable; proceed with non-LLM extraction.
            pass
    return MarkItDown(**kwargs)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="opengit-extract",
        description="Extract Markdown text from documents using MarkItDown.",
    )
    parser.add_argument("file_path", nargs="?", help="Path to the input file to extract.")
    parser.add_argument(
        "--max-chars",
        type=int,
        default=DEFAULT_MAX_CHARS,
        help="Maximum number of Markdown characters to emit.",
    )
    parser.add_argument("--llm-model", default=None, help="Optional vision LLM model for image descriptions.")
    parser.add_argument("--llm-base-url", default=None, help="Optional OpenAI-compatible base URL.")
    parser.add_argument("--llm-api-key", default=None, help="Optional API key for the LLM endpoint.")
    parser.add_argument("--llm-prompt", default=None, help="Optional prompt override for image descriptions.")
    parser.add_argument("--version", action="store_true", help="Print extractor version and exit.")
    args = parser.parse_args(argv)

    if args.version:
        return _emit({"ok": True, "version": VERSION})

    if not args.file_path:
        return _emit({"ok": False, "error": "Missing file_path argument."}, exit_code=2)

    target = Path(args.file_path)
    if not target.is_file():
        return _emit({"ok": False, "error": f"File not found: {target}"}, exit_code=1)

    try:
        converter = _build_converter(
            llm_model=args.llm_model,
            llm_base_url=args.llm_base_url,
            llm_api_key=args.llm_api_key,
            llm_prompt=args.llm_prompt,
        )
        result = converter.convert(str(target))
        markdown = getattr(result, "text_content", "") or ""
        title = getattr(result, "title", None)
        max_chars = max(1, int(args.max_chars))
        truncated = len(markdown) > max_chars
        if truncated:
            markdown = markdown[:max_chars]
        return _emit(
            {
                "ok": True,
                "markdown": markdown,
                "title": title if isinstance(title, str) else None,
                "truncated": truncated,
            }
        )
    except Exception as exc:
        return _emit({"ok": False, "error": str(exc)}, exit_code=1)


if __name__ == "__main__":
    raise SystemExit(main())
