"""字体覆盖检查：既要有正例，也要证明它能抓到缺字（否则等于没检查）。"""
from __future__ import annotations

import importlib.util
import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
TOOL = ROOT / "tools" / "check_font_coverage.py"


def load_tool():
    spec = importlib.util.spec_from_file_location("check_font_coverage", TOOL)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FontCoverageTest(unittest.TestCase):
    def setUp(self):
        self.tool = load_tool()

    def test_repository_font_covers_every_ui_character(self):
        covered = self.tool.declared_coverage(ROOT / self.tool.FONT_FILE)
        per_source = self.tool.used_characters(
            [ROOT / self.tool.VIEW_FILE, ROOT / self.tool.CORE_FILE])
        self.assertGreater(len(covered), 3000, "declared coverage looks truncated")
        for source, chars in per_source.items():
            gaps = sorted(ch for ch in chars if ch not in covered)
            self.assertEqual(gaps, [], f"{source} uses characters with no glyph")

    def test_missing_glyph_is_reported_and_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "firmware/display").mkdir(parents=True)
            (root / "firmware/core/src").mkdir(parents=True)
            # 只声明 ASCII 范围 + 一个“鸿”字，UI 里却用了“牌”
            (root / "firmware/display/desk_font_cn_12.c").write_text(
                "/*\n * Opts: --bpp 1 --size 12 --range 0x20-0x7E --symbols 鸿\n */\n",
                encoding="utf-8")
            (root / "firmware/display/desk_view_lvgl.c").write_text(
                'static const char *t = "小鸿桌牌";\n', encoding="utf-8")
            (root / "firmware/core/src/desk_core.c").write_text("", encoding="utf-8")
            result = subprocess.run(
                [sys.executable, str(TOOL), "--root", str(root)],
                capture_output=True, text=True)
            self.assertEqual(result.returncode, 1, result.stdout)
            self.assertIn("missing glyphs", result.stderr)
            for char in ("小", "桌", "牌"):
                self.assertIn(char, result.stderr)

    def test_comments_and_format_specifiers_are_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "firmware/display").mkdir(parents=True)
            (root / "firmware/core/src").mkdir(parents=True)
            (root / "firmware/display/desk_font_cn_12.c").write_text(
                "/*\n * Opts: --range 0x20-0x7E --symbols 鸿\n */\n", encoding="utf-8")
            (root / "firmware/display/desk_view_lvgl.c").write_text(
                '/* "未覆盖的注释" */\nstatic const char *t = "HI %%d";\n', encoding="utf-8")
            (root / "firmware/core/src/desk_core.c").write_text("", encoding="utf-8")
            result = subprocess.run(
                [sys.executable, str(TOOL), "--root", str(root)],
                capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
