# oneType 桌面端（Tauri 2）

oneType 是一个 Markdown 文档工作台：左侧多层级文件树，中间 Markdown 编辑，右侧实时预览；支持「本地文件夹」与「GitHub 远程仓库（Contents API）」两种文档来源。

首期范围：仅 macOS 桌面端 · 仅 GitHub。

## 目录

```
oneType/
├─ src/                  React 18 + TypeScript 界面（Tailwind CSS + 原型 Apple 风格样式）
│  ├─ App.tsx            界面状态、视图渲染与交互（挂载原型 DOM 骨架）
│  ├─ lib/bridge.ts      强类型桥接：调用 Tauri 命令（文件、状态、令牌、GitHub）
│  ├─ lib/system.ts      窗口标题、系统打开外链
│  └─ generated/         由 scripts/build-prototype.mjs 从原型抽取的样式与解析器
├─ src-tauri/            Rust 侧
│  ├─ src/fs_ops.rs      目录授权、列目录树、读写、重命名、移动、新建文件夹、监听
│  ├─ src/repo.rs        GitHub REST：测试连接、列远端、拉取、推送
│  ├─ src/state_store.rs state.json 读写、钥匙串令牌、原型数据迁移
│  ├─ src/core.rs        错误、路径解析与根授权、工具
│  └─ capabilities/      能力白名单（core、dialog、opener）
├─ scripts/build-prototype.mjs   从 packages/prototype/index.html 抽取样式/标记/解析器
└─ package.json / vite.config.ts / tailwind.config.ts / tsconfig.json
```

## 开发与构建

```bash
npm install
npm run proto:build      # 从原型重新抽取样式与解析器（npm run dev/build 会自动执行）
npm run dev              # Vite 开发服务器（Tauri 会拉起）
npm run tauri dev        # 启动桌面应用
npm run tauri build      # 生成 .app / .dmg（需 macOS 构建环境）
```

## 行为说明

- **本地文件夹**：通过系统目录对话框选择；只读写该目录下的 `.md` / `.markdown` 文件；写入采用临时文件替换；保存前做修改时间乐观校验（外部改动会被拒绝覆盖）；文件树实时监听磁盘变化。
- **GitHub**：令牌只保存在 macOS 钥匙串（`secret_set/get/delete`），界面只显示掩码，不写入状态文件与日志。测试连接调用 `GET /repos/{owner}/{repo}` 与分支接口；拉取按远端 tree 中「文档目录」下的 Markdown 文件逐个下载，内容相同则跳过；推送只上传同步窗口内有改动的文档，经 Contents API 创建或更新。
- **状态**：界面状态写在应用数据目录 `state.json`，文档内容以磁盘文件为准。
- **原型参照**：`packages/prototype/index.html` 保留为需求参照，不再作为运行入口；`docs/` 下为 PRD、移动端归档与技术方案。

## 已知未做

- 未包含 Windows / Linux 打包、GitLab 接入与应用自动更新。
- 未包含原型 localStorage 到桌面端的自动迁移入口（`migrate_legacy` 命令已具备，界面暂未调用）。
- 远端冲突对话框目前提供三选项（采用远端 / 保留本地 / 取消），「采用远端」会按路径重新拉取覆盖本地文件。
