"""协议身份一致性检查：必须能抓到真实的漂移，否则等于没检查。"""
from __future__ import annotations

import importlib.util
import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
TOOL = ROOT / "tools" / "check_protocol_identity.py"

APP_HEADER = """export class DeskServiceIds {{
  static readonly ADVERTISED_NAME: string = 'XiaohongDesk';
  static readonly SERVICE: string = '{service}';
  static readonly COMMAND: string = '{command}';
  static readonly ACK: string = '{ack}';
}}
"""

FW_TEMPLATE = """#define DESK_BLE_SERVICE_UUID \\
    {{ {service_bytes} }}
#define DESK_BLE_COMMAND_UUID \\
    {{ {command_bytes} }}
#define DESK_BLE_ACK_UUID \\
    {{ {ack_bytes} }}
"""


def load_tool():
    spec = importlib.util.spec_from_file_location("check_protocol_identity", TOOL)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def uuid_to_bytes(value: str) -> str:
    hexed = value.replace("-", "")
    return ", ".join(f"0x{hexed[i:i + 2]}" for i in range(0, 32, 2))


class ProtocolIdentityTest(unittest.TestCase):
    def setUp(self):
        self.tool = load_tool()

    def _fixture(self, root: pathlib.Path, *, app_service: str, fw_service: str,
                 name: str = "XiaohongDesk"):
        (root / "apps/harmony/entry/src/main/ets/desk").mkdir(parents=True)
        (root / "firmware/platform/ws63").mkdir(parents=True)
        service = "79b468bd-306c-58a8-9415-c9e9c993bdfa"
        command = "44b4cc5b-14fe-54c2-bc82-e980802e2052"
        ack = "e740d824-fa27-58c3-8bb9-085f74a31869"
        (root / "apps/harmony/entry/src/main/ets/desk/DeskServiceIds.ets").write_text(
            APP_HEADER.format(service=app_service, command=command, ack=ack), encoding="utf-8")
        (root / "firmware/platform/ws63/desk_ws63_adapters.h").write_text(
            FW_TEMPLATE.format(service_bytes=uuid_to_bytes(fw_service),
                               command_bytes=uuid_to_bytes(command),
                               ack_bytes=uuid_to_bytes(ack)), encoding="utf-8")
        (root / "firmware/platform/ws63/desk_ws63_adapters.c").write_text(
            f'static const char name[] = "{name}";\n', encoding="utf-8")

    def test_repository_identity_is_consistent(self):
        report = self.tool.compare(ROOT)
        self.assertTrue(report["passed"], report["problems"])
        self.assertEqual(report["advertising_names_in_firmware"], ["XiaohongDesk"])
        # 明确的死声明：app 有 STATUS，固件没有，且 app 从未使用
        self.assertTrue(report["notes"]["status_declared_but_unused"])

    def test_uuid_drift_between_app_and_firmware_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            self._fixture(root,
                          app_service="79b468bd-306c-58a8-9415-c9e9c993bdfa",
                          fw_service="00000000-0000-0000-0000-000000000001")
            report = self.tool.compare(root)
            self.assertFalse(report["passed"])
            self.assertTrue(any("SERVICE" in p for p in report["problems"]), report["problems"])

    def test_advertising_name_drift_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            self._fixture(root,
                          app_service="79b468bd-306c-58a8-9415-c9e9c993bdfa",
                          fw_service="79b468bd-306c-58a8-9415-c9e9c993bdfa",
                          name="DeskCard")
            report = self.tool.compare(root)
            self.assertFalse(report["passed"])
            self.assertTrue(any("advertising name" in p for p in report["problems"]))

    def test_cli_exit_codes(self):
        ok = subprocess.run([sys.executable, str(TOOL)], capture_output=True, text=True)
        self.assertEqual(ok.returncode, 0, ok.stderr)
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            self._fixture(root,
                          app_service="79b468bd-306c-58a8-9415-c9e9c993bdfa",
                          fw_service="11111111-1111-1111-1111-111111111111")
            bad = subprocess.run([sys.executable, str(TOOL), "--root", str(root)],
                                 capture_output=True, text=True)
            self.assertEqual(bad.returncode, 1, bad.stdout)
            self.assertIn("protocol identity mismatch", bad.stderr)


if __name__ == "__main__":
    unittest.main()
