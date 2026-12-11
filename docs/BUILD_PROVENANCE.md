# 构建溯源（Issue #7 关卡 1）

## 为什么要这份文档

`docs/ECS_BUILD_LOG.md` 已经记录 manifest **分支**（`OpenHarmony-7.0.0.38-Release`）与
vendor commit（`25ca698a…`），但**只写分支名等于没钉死版本** —— 同一分支在不同时间可以指向不同提交。
`#7` 的第一个未完成关卡正是「获取/固定真实 commit 与工具链版本」。

本仓库提供 `tools/record_build_provenance.py` 把「这次固件到底由哪些提交、哪套工具链产出」变成
可提交、可核对的一条记录，而不是靠记忆写进 changelog。

## 构建机上怎么用（三条命令）

```bash
# 1) 逐仓锁定清单（repo 自带能力；这一步才真正钉死版本）
repo manifest -r -o /tmp/manifest-locked.xml

# 2) 记录溯源（--artifact 可重复）
python3 tools/record_build_provenance.py \
    --log ~/xiaohong-firmware/<日期>-<标签>/build.log \
    --manifest-xml /tmp/manifest-locked.xml \
    --artifact ~/xiaohong-firmware/<日期>-<标签>/ws63-liteos-app_all.fwpkg \
    --artifact ~/xiaohong-firmware/<日期>-<标签>/ws63-liteos-app_load_only.fwpkg \
    --json docs/builds/<日期>-provenance.json \
    --markdown docs/builds/<日期>-provenance.md

# 3) 严格模式：缺任何一项就非零退出（建议在发布前的 CI 步骤里打开）
python3 tools/record_build_provenance.py --log ... --manifest-xml ... --require-complete
```

`xiaohong-firmware/` 被 `.gitignore` 忽略，**日志与产物不进仓库**；进仓库的只有抽取出的 JSON/Markdown。

## 记录什么

| 字段 | 来源 | 说明 |
|---|---|---|
| `vendor_commit` | build.log | `vendor commit under build: <40 位 sha>` |
| `gn_current_toolchain` / `gn_host_toolchain` | build.log | GN 日志里的 `current_toolchain` / `host_toolchain` |
| `node_version` / `ohpm_version` | build.log | OHOS 构建脚本打印的版本 |
| `sdk_compiled_in_this_log` | build.log | 日志里出现 `No SDK compilation` 时为 `false`（只做了 overlay） |
| `log_error_lines` | build.log | `error:` 行数（0 才算干净） |
| `project_count` / `projects_of_interest` | `repo manifest -r` | 关键工程（vendor xiaohong、ws63 sdk）的**锁定 commit** |
| `artifacts[]` | 文件系统 | 大小 + SHA-256 |

## 不臆造原则

解析不出来的字段一律 **不进 `fields`**，而是列进 `missing[]`：例如工具链编译器版本
（`riscv_cc_version`）通常不在 GN 日志里 —— 工具会明确写「未认定」，而不是填一个看着像的默认值。

同样地，`repo manifest -r` 里若某个工程只有分支名（未 `-r` 锁定），会被记为
`manifest_revisions_not_pinned`，**不会**被当作 commit 收下。

## 已知限制

- 只覆盖**能从日志/清单解析出的**信息；编译器版本、prebuilts 版本仍需要另外记录。
- `--require-complete` 在缺 `riscv_cc_version` 时会失败 —— 这是刻意的：想要它通过，就得在构建脚本里
  把编译器版本打印出来（例如 `cc_riscv32_musl -v` 的输出落进 build.log）。
