# Agent 上下文压缩实验

本仓库专门比较 Codex CLI、DSH 和 Pi 的上下文压缩。首轮使用约 200k token 的纯文本会话做对照，实施进度与验收记录见[实验方案](docs/context-compaction.md)。

## 初始化仓库

准备 Node.js 24、`package.json` 指定的 pnpm、Git 2.54.0 或更高版本，以及 `uv`。克隆后在仓库根目录运行。

```sh
./setup.sh
```

该命令先通过 `.security/setup.sh` 安装安全扫描器并启用仓库本地的 `pre-commit` 钩子，再按根锁文件安装实验依赖。

[AGENTS.md](AGENTS.md) 记录仓库结构、运行隔离和实验结果的管理方式。

## 运行实验

离线回放使用确定性的运行器测试。

```sh
node --test test/run.test.ts
```

真实实验从仓库根目录解析 JSON 配置路径。 [配置字段](docs/context-compaction.md#运行入口与输入协议)

```sh
node src/run.ts --mode smoke --config <path>
node src/run.ts --mode full --config <path>
node src/run.ts --mode full --config <path> --resume <run-id>
```

CLI 输出运行 ID 和汇总路径。任一配置缺少有效的前后配对时，以非零状态退出并保留运行目录。
