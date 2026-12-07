# Agent 上下文压缩实验

本仓库专门比较 Codex CLI、DSH 和 Pi 的上下文压缩。首轮使用 [200k 纯文本会话](docs/context-compaction.md) 做对照，状态为待实施。

## 本地环境

使用 Node.js 24、TypeScript 和 `package.json` 指定的 pnpm。在仓库根目录安装依赖。

```sh
pnpm install --frozen-lockfile
```

[AGENTS.md](AGENTS.md) 记录仓库结构、运行隔离和实验结果的管理方式。
