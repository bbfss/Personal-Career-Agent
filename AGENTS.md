# Personal-Career-Agent (ServiceAgent) 项目协作规则

## 1. 每次功能/界面更新必须同步「开发进度」（强约束）
- **已上线/已落地更新 → 写入 `UPDATES`**：凡是对用户可见的功能新增、交互重构、重要 Bug 修复或架构能力上线，在提交 PR 前**必须**同步更新 `web/src/pages/Progress.tsx` 的 `UPDATES` 数组：
  - 将新条目插入 `UPDATES` **最顶部**（数组顺序为最新在前，侧栏未读红点自动根据 `UPDATES[0].id` 触发）。
  - 字段格式：`{ id: "<kebab-case-unique-id>", area: "跨设备" | "渠道" | "会话" | "界面" | "AI 员工", title: "简洁标题", points: ["按用户视角描述更新内容（不写日期或时间）"], commits: ["相关短 SHA"] }`。
  - 若本次 PR 仅为纯测试、纯文档、纯内部重构或 CI 脚本调整（无用户可见变化），在 PR 标题或正文中注明 `[skip-progress]` 即可跳过 CI 检查。
- **中间提到但暂未落实的功能 → 写入 `PREVIEWS`（开发预告 / 待开发）**：需求讨论或开发中明确提到、但本轮暂未落地或因外部凭据/依赖尚未上线的功能，同步登记到 `web/src/pages/Progress.tsx` 的 `PREVIEWS` 数组（`status` 标 `"计划中"` 或 `"开发中"`），避免遗忘；后续真正落地并写入 `UPDATES` 时，同步将其从 `PREVIEWS` 移除。

## 2. 提交前验证命令
- 前端：`cd web && npx tsc --noEmit && npx vitest run && npm run build && npm run build:hosted`
- 云端控制面：`cd cloud && npx vitest run`
- 后端 Python：`PYTHONPATH=. .venv/bin/pytest tests/test_sync_connector.py tests/test_fleet.py -q`（按改动范围补充对应测试）

## 3. 云端托管网页与 Cloudflare Worker 部署
- 涉及 `web/**` 或 `cloud/**` 的改动合入 `main` 后，由 `.github/workflows/deploy-cloud.yml` 自动完成测试、`web/dist-hosted` 构建、远程 D1 迁移与 `serviceagent.bbfss.net` Worker 部署，无需手动发布。
