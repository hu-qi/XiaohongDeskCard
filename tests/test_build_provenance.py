"""Issue #7 关卡 1：构建溯源必须可验证且不臆造。

重点断言三条：
1. 能从真实形状的 `repo manifest -r` 与 build.log 里解析出锁定 commit 与工具链；
2. 未钉死的 revision（分支名）会被识别为 missing，**不**被当成 commit；
3. 缺输入时输出全 null/缺失清单，不使用默认值填空。
"""
from __future__ import annotations

import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
TOOL = ROOT / "tools" / "record_build_provenance.py"
FIXTURES = ROOT / "tests" / "fixtures" / "build-provenance"


def load_tool():
    spec = importlib.util.spec_from_file_location("record_build_provenance", TOOL)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class BuildProvenanceTest(unittest.TestCase):
    def setUp(self):
        self.tool = load_tool()

    def test_parses_locked_manifest_and_log(self):
        fields, missing = self.tool.parse_log(FIXTURES / "build.log")
        manifest_fields, manifest_missing = self.tool.parse_manifest(
            FIXTURES / "manifest-locked.xml"
        )
        self.assertEqual(fields["vendor_commit"], "25ca698acc5c50ac57096a451e4d0073c737742f")
        self.assertEqual(fields["gn_current_toolchain"], "//build/lite/toolchain:riscv32-linux-musl")
        self.assertEqual(fields["node_version"], "v14.21.1")
        self.assertTrue(fields["sdk_compiled_in_this_log"])
        self.assertEqual(fields["log_error_lines"], 0)
        self.assertEqual(manifest_fields["project_count"], 3)
        pins = manifest_fields["projects_of_interest"]
        self.assertEqual(
            pins["vendor/atomgit/xiaohong/xiaohong"],
            "25ca698acc5c50ac57096a451e4d0073c737742f",
        )
        # 工具链编译器版本不在日志里 → 必须进 missing，而不是被猜一个
        self.assertIn("riscv_cc_version", missing)
        # 只关心两个关键工程；未钉死的 base/startup/init 不在关注列表内
        self.assertFalse(
            [item for item in manifest_missing if item.startswith("manifest_project_missing")]
        )

    def test_branch_revision_is_reported_not_treated_as_a_commit(self):
        with tempfile.TemporaryDirectory() as tmp:
            manifest = pathlib.Path(tmp) / "manifest.xml"
            manifest.write_text(
                '<?xml version="1.0"?><manifest>'
                '<project name="vendor/atomgit/xiaohong/xiaohong" '
                'revision="OpenHarmony-7.0.0.38-Release"/>'
                '<project name="device/soc/hisilicon/ws63v100/sdkv106" '
                'revision="abc123"/>'
                "</manifest>",
                encoding="utf-8",
            )
            fields, missing = self.tool.parse_manifest(manifest)
            self.assertEqual(fields["project_count"], 2)
            self.assertEqual(fields["projects_of_interest"]["vendor/atomgit/xiaohong/xiaohong"],
                             "OpenHarmony-7.0.0.38-Release")
            joined = " ".join(missing)
            self.assertIn("manifest_revisions_not_pinned", joined)

    def test_missing_inputs_are_null_not_invented(self):
        record = self.tool.build_record(None, None, [], [])
        self.assertEqual(record["fields"], {})
        self.assertTrue(record["missing"])
        self.assertTrue(any("build_log" in item for item in record["missing"]))
        self.assertTrue(any("manifest_locked_xml" in item for item in record["missing"]))

    def test_cli_require_complete_fails_when_something_is_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = pathlib.Path(tmp) / "prov.json"
            result = subprocess.run(
                [
                    sys.executable,
                    str(TOOL),
                    "--log",
                    str(FIXTURES / "build.log"),
                    "--manifest-xml",
                    str(FIXTURES / "manifest-locked.xml"),
                    "--json",
                    str(out),
                    "--require-complete",
                ],
                capture_output=True,
                text=True,
            )
            # 工具链编译器版本缺失 → 非零退出，提示信息里带缺失项
            self.assertEqual(result.returncode, 1, result.stdout)
            self.assertIn("riscv_cc_version", result.stderr)
            record = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(record["schema"], "xiaohong-deskcard/build-provenance/1")
            self.assertNotIn("riscv_cc_version", record["fields"])


if __name__ == "__main__":
    unittest.main()
