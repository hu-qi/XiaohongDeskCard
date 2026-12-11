#!/usr/bin/env python3
"""Record what a WS63 firmware build was actually built from (Issue #7 关卡 1).

动机：`docs/ECS_BUILD_LOG.md` 已记录 manifest **分支**（`OpenHarmony-7.0.0.38-Release`）
与 vendor commit，但没有 **manifest 的逐仓 commit**，也没有工具链版本字符串。
只写分支名等于没钉死版本 —— 同一个分支在不同时间可以指向不同提交。

用法：

    # 构建机上产出逐仓锁定清单（repo 自带能力）
    repo manifest -r -o /tmp/manifest-locked.xml
    python3 tools/record_build_provenance.py \
        --log ~/xiaohong-firmware/2026-11-30-deskcard/build.log \
        --manifest-xml /tmp/manifest-locked.xml \
        --artifact ~/xiaohong-firmware/2026-11-30-deskcard/ws63-liteos-app_all.fwpkg \
        --json build-provenance.json --markdown-

设计约束：**不臆造**。任何未能从输入中解析出的字段都进 `missing[]`，值为 `null`，
绝不填「默认值」，也不根据分支名猜 commit。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import re
import sys
import xml.etree.ElementTree as ET

VENDOR_COMMIT_RE = re.compile(r"vendor commit under build:\s*([0-9a-f]{40})")
TOOLCHAIN_RE = re.compile(r"\[GN\]\s+current_toolchain=(\S+)")
HOST_TOOLCHAIN_RE = re.compile(r"\[GN\]\s+host_toolchain=(\S+)")
NODE_VER_RE = re.compile(r"Current Node\.js version is (v\d+\.\d+\.\d+)")
OHPM_VER_RE = re.compile(r"Current ohpm version is (\d+\.\d+\.\d+)")
NO_SDK_RE = re.compile(r"No SDK compilation", re.IGNORECASE)
CC_VER_RE = re.compile(r"cc_riscv32_musl[-_ ]?(?:bin)?[^\n]*?(\d+\.\d+\.\d+)")
PROJECTS_OF_INTEREST = (
    "vendor/atomgit/xiaohong/xiaohong",
    "device/soc/hisilicon/ws63v100/sdkv106",
)


def sha256_file(path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def parse_log(path: pathlib.Path | None) -> tuple[dict, list[str]]:
    """从 build.log 抓可验证字段；缺失的进 missing。"""
    found: dict = {}
    missing: list[str] = []
    if path is None:
        return found, ["build_log: 未提供 --log"]
    text = path.read_text(encoding="utf-8", errors="replace")

    commit = VENDOR_COMMIT_RE.search(text)
    if commit:
        found["vendor_commit"] = commit.group(1)
    else:
        missing.append("vendor_commit")

    toolchain = TOOLCHAIN_RE.search(text)
    if toolchain:
        found["gn_current_toolchain"] = toolchain.group(1)
    else:
        missing.append("gn_current_toolchain")

    host = HOST_TOOLCHAIN_RE.search(text)
    if host:
        found["gn_host_toolchain"] = host.group(1)
    else:
        missing.append("gn_host_toolchain")

    node = NODE_VER_RE.search(text)
    if node:
        found["node_version"] = node.group(1)
    else:
        missing.append("node_version")

    ohpm = OHPM_VER_RE.search(text)
    if ohpm:
        found["ohpm_version"] = ohpm.group(1)
    else:
        missing.append("ohpm_version")

    cc = CC_VER_RE.search(text)
    if cc:
        found["riscv_cc_version"] = cc.group(1)
    else:
        # 工具链版本通常不在构建日志里；标出而不是猜
        missing.append("riscv_cc_version")

    found["sdk_compiled_in_this_log"] = not bool(NO_SDK_RE.search(text))
    found["log_error_lines"] = sum(
        1 for line in text.splitlines() if re.search(r"\berror:", line)
    )
    return found, missing


def parse_manifest(path: pathlib.Path | None) -> tuple[dict, list[str]]:
    """从 `repo manifest -r` 输出抓逐仓 commit。"""
    found: dict = {}
    missing: list[str] = []
    if path is None:
        return found, ["manifest_locked_xml: 未提供（构建时应执行 `repo manifest -r -o`）"]
    try:
        root = ET.parse(str(path)).getroot()
    except ET.ParseError as error:
        return found, [f"manifest_locked_xml: 解析失败 ({error})"]

    projects = root.findall("project")
    if not projects:
        return found, ["manifest_locked_xml: 未找到 <project> 条目"]

    found["project_count"] = len(projects)
    pins: dict[str, str] = {}
    unpinned: list[str] = []
    for project in projects:
        name = project.get("name") or project.get("path") or ""
        revision = project.get("revision") or ""
        looks_pinned = bool(re.fullmatch(r"[0-9a-f]{40}", revision))
        if name in PROJECTS_OF_INTEREST:
            pins[name] = revision
            if not looks_pinned:
                unpinned.append(name)
    found["projects_of_interest"] = pins
    if unpinned:
        missing.append("manifest_revisions_not_pinned: " + ", ".join(unpinned))
    for name in PROJECTS_OF_INTEREST:
        if name not in pins:
            missing.append(f"manifest_project_missing: {name}")
    if not root.get("revision") and not any(
        p.get("revision") for p in projects
    ):
        missing.append("manifest_branch_commit")
    return found, missing


def parse_artifacts(paths: list[pathlib.Path]) -> list[dict]:
    out = []
    for path in paths:
        out.append(
            {
                "path": str(path),
                "basename": path.name,
                "size_bytes": path.stat().st_size,
                "sha256": sha256_file(path),
            }
        )
    return out


def build_record(log, manifest, artifacts, extra_missing: list[str]) -> dict:
    fields, log_missing = parse_log(log)
    manifest_fields, manifest_missing = parse_manifest(manifest)
    merged = {**fields, **manifest_fields}
    missing = extra_missing + log_missing + manifest_missing
    return {
        "schema": "xiaohong-deskcard/build-provenance/1",
        "fields": merged,
        "artifacts": parse_artifacts(artifacts),
        "missing": missing,
        "note": (
            "只记录可从输入解析出的值。missing 非空表示该构建的溯源不完整，"
            "不要用分支名或猜测补齐。"
        ),
    }


def markdown_block(record: dict) -> str:
    lines = ["| 项 | 值 |", "|---|---|"]
    for key, value in sorted(record["fields"].items()):
        if isinstance(value, dict):
            for inner_key, inner_value in sorted(value.items()):
                lines.append(f"| `{key}.{inner_key}` | `{inner_value}` |")
        else:
            lines.append(f"| `{key}` | `{value}` |")
    for artifact in record["artifacts"]:
        lines.append(
            f"| `{artifact['basename']}` | {artifact['size_bytes']} B / `{artifact['sha256']}` |"
        )
    if record["missing"]:
        lines.append("")
        lines.append("**未认定（不臆造）**：")
        for item in record["missing"]:
            lines.append(f"- {item}")
    return "\n".join(lines)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--log", type=pathlib.Path, default=None)
    parser.add_argument("--manifest-xml", type=pathlib.Path, default=None)
    parser.add_argument("--artifact", type=pathlib.Path, action="append", default=[])
    parser.add_argument("--json", dest="json_out", type=pathlib.Path, default=None)
    parser.add_argument("--markdown", dest="markdown_out", type=pathlib.Path, default=None)
    parser.add_argument(
        "--markdown-",
        dest="markdown_stdout",
        action="store_true",
        help="把 markdown 打到 stdout",
    )
    parser.add_argument(
        "--require-complete",
        action="store_true",
        help="missing 非空即返回非零（CI 里用于强制溯源完整）",
    )
    args = parser.parse_args(argv)

    record = build_record(args.log, args.manifest_xml, args.artifact, [])

    if args.json_out:
        args.json_out.write_text(
            json.dumps(record, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
    if args.markdown_out:
        args.markdown_out.write_text(markdown_block(record) + "\n", encoding="utf-8")
    if args.markdown_stdout:
        print(markdown_block(record))
    if not (args.json_out or args.markdown_out or args.markdown_stdout):
        print(json.dumps(record, indent=2, ensure_ascii=False))

    if args.require_complete and record["missing"]:
        print(
            "provenance incomplete: " + "; ".join(record["missing"]), file=sys.stderr
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
