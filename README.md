# Agent 上下文压缩实验

本仓库专门比较 Codex CLI、DSH 和 Pi 的上下文压缩。首轮使用约 200k token 的纯文本会话做对照，实施进度与验收记录见[实验方案](docs/context-compaction.md)。

## 本地环境

使用 Node.js 24、TypeScript 和 `package.json` 指定的 pnpm。在仓库根目录安装依赖。

```sh
pnpm install --frozen-lockfile --ignore-scripts
```

[AGENTS.md](AGENTS.md) 记录仓库结构、运行隔离和实验结果的管理方式。
