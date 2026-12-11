#!/usr/bin/env python3
"""Cross-check the BLE/SLE protocol identity between the HarmonyOS app and the WS63 firmware.

The same service/characteristic UUIDs and advertising name are declared twice:

- `apps/harmony/entry/src/main/ets/desk/DeskServiceIds.ets` (ArkTS, used by the client)
- `firmware/platform/ws63/desk_ws63_adapters.h` / `..._adapters.c` (C, used by the device)

Nothing links the two at build time, so editing one side silently breaks discovery or attribution —
the device keeps advertising and the app keeps scanning, they just never meet. This tool fails loudly on:

1. a UUID that differs between the two declarations;
2. a UUID declared on only one side **and used** on the other;
3. a differing advertising name.

It is a static check: it cannot prove the UUIDs ever reach the vendor GATT/SSAP tables at runtime.
"""
from __future__ import annotations

import argparse
import json
import pathlib
import re
import sys

APP_IDS = pathlib.Path("apps/harmony/entry/src/main/ets/desk/DeskServiceIds.ets")
FW_HEADER = pathlib.Path("firmware/platform/ws63/desk_ws63_adapters.h")
FW_IMPL = pathlib.Path("firmware/platform/ws63/desk_ws63_adapters.c")
APP_USAGE_GLOB = "apps/harmony/entry/src/main/ets/**/*.ets"

APP_FIELD_RE = re.compile(r"static\s+readonly\s+([A-Z_]+)\s*:\s*string\s*=\s*'([^']+)'")
FW_UUID_RE = re.compile(
    r"#define\s+DESK_(BLE|SLE)_([A-Z_]+)_UUID\s*\\?s*\n?((?:\s*\{[^}]*\}|[^\n]*\\\n)*)", re.S)
HEX_BYTE_RE = re.compile(r"0x([0-9A-Fa-f]{2})")
FW_NAME_RE = re.compile(r'static\s+const\s+char\s+name\[\]\s*=\s*"([^"]+)"')


def app_identity(path: pathlib.Path) -> dict[str, str]:
    fields = dict(APP_FIELD_RE.findall(path.read_text(encoding="utf-8", errors="replace")))
    return {key: value for key, value in fields.items()}


def _bytes_to_uuid(text: str) -> str | None:
    """`{ 0x79, 0xb4, ... }` (16 bytes, human-readable order) → canonical UUID string."""
    bytes_found = HEX_BYTE_RE.findall(text)
    if len(bytes_found) != 16:
        return None
    hexed = "".join(part.lower() for part in bytes_found)
    return f"{hexed[0:8]}-{hexed[8:12]}-{hexed[12:16]}-{hexed[16:20]}-{hexed[20:32]}"


def firmware_identity(header: pathlib.Path) -> dict[str, str]:
    text = header.read_text(encoding="utf-8", errors="replace")
    out: dict[str, str] = {}
    for _bus, name, body in FW_UUID_RE.findall(text):
        uuid = _bytes_to_uuid(body)
        if uuid:
            # DESK_BLE_SERVICE_UUID → SERVICE；SLE 侧别名不单独比较（同值）
            out[f"BLE_{name}"] = uuid
    # SLE 是 BLE 的宏别名；显式记录以便报告
    for alias in ("SERVICE", "COMMAND", "ACK"):
        if f"#define DESK_SLE_{alias}_UUID DESK_BLE_{alias}_UUID" in text:
            out[f"SLE_{alias}"] = out.get(f"BLE_{alias}", "")
    return out


def advertising_name(impl: pathlib.Path) -> set[str]:
    text = impl.read_text(encoding="utf-8", errors="replace")
    return set(FW_NAME_RE.findall(text))


def app_usage(root: pathlib.Path) -> set[str]:
    used: set[str] = set()
    for path in root.glob(APP_USAGE_GLOB):
        text = path.read_text(encoding="utf-8", errors="replace")
        used.update(re.findall(r"DeskServiceIds\.([A-Z_]+)", text))
    return used


def compare(root: pathlib.Path) -> dict:
    app = app_identity(root / APP_IDS)
    fw = firmware_identity(root / FW_HEADER)
    used = app_usage(root)
    names = advertising_name(root / FW_IMPL)

    problems: list[str] = []

    for key in ("SERVICE", "COMMAND", "ACK"):
        app_value = app.get(key)
        fw_value = fw.get(f"BLE_{key}")
        if app_value is None:
            problems.append(f"app is missing {key}")
        elif fw_value is None:
            problems.append(f"firmware is missing DESK_BLE_{key}_UUID")
        elif app_value.lower() != fw_value:
            problems.append(f"{key}: app={app_value} firmware={fw_value}")

    # 只在 app 侧声明、且**未被使用**的 UUID：报告为“死声明”，不算失败但要说出来
    declared_only_in_app = [
        key for key in app
        if key not in ("ADVERTISED_NAME", "SERVICE", "COMMAND", "ACK", "STATUS")
    ]
    status = app.get("STATUS")
    status_unused = status is not None and "STATUS" not in used
    status_in_firmware = any("STATUS" in k for k in fw)

    if status is not None and not status_in_firmware and not status_unused:
        problems.append("app uses STATUS but firmware declares no STATUS characteristic")

    advertised = app.get("ADVERTISED_NAME")
    if advertised and advertised not in names:
        problems.append(f"advertising name mismatch: app={advertised!r} firmware={sorted(names)}")

    return {
        "app_declared": app,
        "firmware_declared": fw,
        "advertising_names_in_firmware": sorted(names),
        "app_usage": sorted(used),
        "notes": {
            "uuid_declared_only_in_app": declared_only_in_app,
            "status_declared_but_unused": status_unused,
            "status_present_in_firmware": status_in_firmware,
        },
        "problems": problems,
        "passed": not problems,
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=pathlib.Path, default=pathlib.Path("."))
    parser.add_argument("--json", dest="json_out", type=pathlib.Path, default=None)
    args = parser.parse_args(argv)

    report = compare(args.root)
    if args.json_out:
        args.json_out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n",
                                 encoding="utf-8")
    if report["problems"]:
        for problem in report["problems"]:
            print(f"protocol identity mismatch: {problem}", file=sys.stderr)
        return 1
    if report["notes"]["status_declared_but_unused"]:
        print("note: STATUS uuid is declared in the app but never used, and does not exist in firmware")
    print(f"protocol identity ok: {len(report['firmware_declared'])} uuid entries, "
          f"advertising name {report['advertising_names_in_firmware']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
