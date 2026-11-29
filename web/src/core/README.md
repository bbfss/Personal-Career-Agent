# core：平台无关的核心层

Web（浏览器）、Electron 桌面端和以后的 React Native 移动端共用这一层。界面层（`web/src/pages`、`ui.tsx`，以后的 RN 页面）只负责渲染，数据、请求和实时事件都从这里取。

## 文件

| 文件 | 内容 |
| --- | --- |
| `types.ts` | 后端 API 契约类型，字段名与 `core/server.py` 一致 |
| `platform.ts` | 宿主适配接口 `Platform` 与 `setPlatform()` |
| `workspace.ts` | 工作区与字段：能力协商、旧服务端回退、每设备内存缓存（`conn.workspace`）、`useWorkspace` / `useSchema` / `useScopeFields`，以及字段校验、格式化、排序、筛选和分类合并等纯函数 |
| `resources.ts` | 资料页的多设备汇总：`createResourceStore()` / `useDeviceResources()` 按设备独立读取、随事件和重连刷新，`mergeSources` 给条目带上所属设备，`useScopedConns`、来源名称、空状态和跨设备分类归组 |
| `devices.ts` | 设备目录、多路线 `DeviceConn` 连接注册表、身份校验与媒体票据、`DeviceContext` / `useClient` |
| `routes.ts` | 平台无关的 `#/d/<device>/<page>/<id>` 路由解析与格式化；`canonicalHash()` 把旧地址改写为规范地址 |
| `api.ts` | 每设备独立的 `createApiClient()` 工厂、媒体白名单 URL 拼装、工具缓存、`ApiError`（含 `code` / `data`）、`isUnconfirmed()`、幂等编号 `requestIds()` |
| `events.ts` | 每设备独立的 SSE `EventBus`（订阅、状态与重连通知） |
| `store.ts` | 每设备 `ConvStore` / `AgentStore`、全局范围（`scope`、`setScope`、`followDevice`、`defaultScope`）及合并选择器（`useMergedConvs`、`useScopedAgents`、`useDeviceHealth`） |
| `contact.ts` | `useContact(id, device?)` 按设备加载客户档案，随对应设备 SSE 刷新并处理状态切换 |
| `format.ts` | 纯函数：时间、文件大小、渠道名、消息摘要、气泡分组、消息合并 |
| `attention.ts` | 跨设备后台新消息/转人工通知、按设备隔离静音键与汇总未读角标 |
| `index.ts` | 统一出口（不再导出无作用域的全局 `api`/`onEvent` 单例），外部只 `import … from "./core"` |

## 边界

可以放进来：

- 纯 TypeScript 逻辑、类型、常量。
- 全局 `fetch`、`FormData`、`URLSearchParams`、`AbortController`、`setTimeout`。浏览器和 RN 都提供这些。
- 只依赖 `react` 的 hook，例如 `useSyncExternalStore`、`useState`。RN 也是 React。

不能放进来：

- `react-dom`、JSX 组件、CSS、Tailwind 类名、图标库。
- 直接访问 `window`、`document`、`location`、`localStorage`、`navigator`、`EventSource`。
- `import.meta.env` 等打包器专属变量。构建期配置通过 `Platform.defaultApiBase` 传入。

需要宿主能力时，在 `Platform` 接口上加字段：必需能力放在必填字段，可选能力用可选字段，core 检测到缺失就跳过。主题和侧边栏折叠这类直接改 DOM 的逻辑放在 Web 层（`web/src/theme.ts`）。

## 已有实现

- `web/src/platform/web.ts`：浏览器（localStorage、EventSource、navigator.clipboard、visibilitychange）。
- `web/src/platform/desktop.ts`：检测到 `window.pcaDesktop`（Electron preload 注入）时，在浏览器实现上叠加通知、角标、下载和点击通知跳转。
- `web/src/main.tsx` 启动时先调用 `installPlatform()`，再渲染。

`api.agents()` 返回员工摘要，`api.agent(id)` 返回人设和规则。`api.models()` 返回服务配置与密钥状态。创建或更新模型时可传入 `api_key`。`api.assignAgent(contactId, agentId)` 返回更新后的客户档案，`conversation` 事件同步分配结果。

转人工横幅读取档案的 `handoffs`。收到顶层带 `contact_id` 的 `handoff` 关闭事件时，核心层刷新档案和会话列表。SSE 重连后也会重新拉取这两份数据。

## 工作区、字段与范围

- 能力以 `/api/env/info` 的 `capabilities` 为准：`workspace_v1`、`client_schema_v1`、`wiki_write_v1`、`status_auto_reply_v1`。`supports()` 返回 `null` 表示还没连上，不能当作不支持。
- 声明了能力但请求失败时，状态为 `error`，不回退到旧版。回退数据带 `legacy: true`，不能编辑。旧服务端的字段定义来自档案和总表，通过 `conn.workspace.learn()` 记录。
- 缓存属于连接对象，随设备身份重置；读取结果按 `generation` 和请求序号校验。写入成功后用 `applyWorkspace()` / `applySchema()` 采用返回值，同时作废更早的读取。公司名、字段定义、客户和文档正文不写入任何持久化存储。
- `workspace`、`client_schema` 事件在版本不同时重读，`plugin` 事件重读工作区，重连和 `resync` 全部重读。`client_schema` 还会刷新会话列表和已打开的档案，因为选项迁移会改写客户的值。
- `getConvState().scoped` 是当前范围内的会话，界面使用它；`convs` 包含全部设备，只用于提醒和角标。`device` 是打开设备级页面时使用的设备。
- `createContact` 的 `fields` 只发给支持 `client_schema_v1` 的设备，否则直接报错，避免旧服务端静默丢弃。DELETE 接口的参数都放在查询串里。

## React Native 接入

1. 把 `web/src/core` 作为共享包引用，例如 monorepo workspace 或 Metro 的 `watchFolders`。
2. 实现 `Platform`，在渲染根组件前调用 `setPlatform()`：

```ts
import { setPlatform, startEvents, startConvStore, startAttention } from "@pca/core";
import { createMMKV } from "react-native-mmkv";
import EventSource from "react-native-sse";
import * as Clipboard from "expo-clipboard";
import { AppState } from "react-native";

const kv = createMMKV();
setPlatform({
  storage: { get: (k) => kv.getString(k) ?? null, set: (k, v) => kv.set(k, v), remove: (k) => { kv.remove(k); } },
  openEventStream(url, h) {
    const es = new EventSource(url, { pollingInterval: 0 });
    es.addEventListener("open", h.onOpen);
    es.addEventListener("message", (e) => h.onMessage(e.data ?? ""));
    es.addEventListener("error", h.onError);
    es.addEventListener("done", h.onError);
    return { close: () => { es.removeAllEventListeners(); es.close(); } };
  },
  clipboard: { writeText: (t) => Clipboard.setStringAsync(t).then(() => {}) },
  isForeground: () => AppState.currentState === "active",
  onForeground: (cb) => {
    const sub = AppState.addEventListener("change", (s) => s === "active" && cb());
    return () => sub.remove();
  },
  defaultApiBase: "https://your-server.example.com",
  // 可选：notify（本地通知）、setBadge（角标）、onOpenConversation（点通知跳转）、download
});

startEvents();
startConvStore();
startAttention((id) => navigation.navigate("Chat", { id }));
```

3. 存储接口是同步的。如果用 AsyncStorage，先在启动时把需要的键读进内存，再包成同步接口。
4. 上传文件时，`api.uploadFile` 接受 `{ uri, name, type }`，这是 RN 的 FormData 文件格式。
5. RN 里没有同源，必须给出 `defaultApiBase`，或让用户在设置页填写服务器地址。

上例的 `pollingInterval: 0` 让核心层统一控制重连。适配库接口见 [MMKV v4 迁移指南](https://github.com/margelo/react-native-mmkv/blob/main/docs/V4_UPGRADE_GUIDE.md)、[React Native SSE](https://github.com/binaryminds/react-native-sse)。
