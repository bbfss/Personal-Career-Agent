# CLAUDE.md

请严格遵守仓库根目录 [AGENTS.md](./AGENTS.md) 中的全部项目规则，特别是：

- **每次用户可见的功能更新、界面改动或重要修复，提交 PR 前必须在 `web/src/pages/Progress.tsx` 的 `UPDATES` 数组最顶部追加对应更新条目**（纯内部重构/文档/测试/CI 改动请在 PR 标题或正文中标注 `[skip-progress]`）。
- **讨论中提到但本轮尚未落实或待外部配置上线的功能，同步登记到 `web/src/pages/Progress.tsx` 的 `PREVIEWS`（开发预告 / 待开发部分）**；后续正式落地时从 `PREVIEWS` 移入 `UPDATES`。
- 提交前按 `AGENTS.md` 执行前端、云端与后端对应测试及构建验证。
