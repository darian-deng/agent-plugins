[中文](#中文) · [English](#english)

---

## 中文

# agent-plugins

面向 `oh-my-pi` (OMP) 的多插件仓库（通过 `.omp-plugin/marketplace.json` 发布为 `darian-omp-plugins`），按 `plugins/<name>/` 目录结构组织，便于持续扩展更多插件。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

### 可用插件

| 插件 | 功能描述 |
|------|---------|
| [omp-feat-flow](./plugins/omp-feat-flow) | oh-my-pi 需求交付流程：每条需求一个独占 run，覆盖 AI 引导的项目准备、可选 Orca 工作区、边界澄清、显式方案批准，到受保护的 GitHub PR 交付与可恢复上下文 |

### 安装与更新（OMP）

**第一步：注册插件市场（每台机器只需一次）**

```bash
omp plugin marketplace add darian-deng/agent-plugins
```

**第二步：安装插件**

```bash
omp plugin install omp-feat-flow
```

**更新插件**

```bash
omp plugin marketplace update darian-omp-plugins
omp plugin update omp-feat-flow
```

安装或更新完成后，重启宿主进程生效。

### 仓库结构

```text
.omp-plugin/
  marketplace.json        # OMP 插件市场索引（darian-omp-plugins）
plugins/
  omp-feat-flow/          # 需求交付工作流插件
```

### 贡献

欢迎 PR。每个插件位于 `plugins/<name>/`，包含独立的 README 与说明文档。

### 许可证

[MIT](LICENSE)

---

## English

# agent-plugins

A multi-plugin repository for `oh-my-pi` (OMP) plugins (published as `darian-omp-plugins` via `.omp-plugin/marketplace.json`), structured under `plugins/<name>/` to host current and future plugins.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

### Available plugins

| Plugin | Description |
|--------|-------------|
| [omp-feat-flow](./plugins/omp-feat-flow) | oh-my-pi requirement delivery flow: one owned run per requirement, covering AI-led project preparation, optional Orca workspaces, boundary clarification, explicit plan approval, and guarded GitHub PR delivery with resumable context |

### Installation & Updates (OMP)

**Step 1: Register the marketplace (once per machine)**

```bash
omp plugin marketplace add darian-deng/agent-plugins
```

**Step 2: Install a plugin**

```bash
omp plugin install omp-feat-flow
```

**Update**

```bash
omp plugin marketplace update darian-omp-plugins
omp plugin update omp-feat-flow
```

Restart the host process after installing or updating.

### Repository layout

```text
.omp-plugin/
  marketplace.json        # OMP marketplace catalog (darian-omp-plugins)
plugins/
  omp-feat-flow/          # Requirement delivery workflow plugin
```

### Contributing

PRs are welcome. Each plugin lives in `plugins/<name>/` with its own README and documentation.

### License

[MIT](LICENSE)
