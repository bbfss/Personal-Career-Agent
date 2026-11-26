// 开发进度：上方一行按天排列的进度格（今天线右侧为开发预告），下方按日期的更新记录。
// 数据整理自 git log 与 README「开发阶段划分」；截图直接引用仓库 docs/screenshots，不在 web/ 内复制。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ChevronLeft, ChevronRight, X } from "lucide-react";
import { platform } from "../core";
import { cx } from "../ui";

// ---------------------------------------------------------------- 数据

const SHOT_FILES = import.meta.glob<string>("../../../docs/screenshots/*.png", { eager: true, query: "?url", import: "default" });
type Shot = { file: string; alt: string; portrait?: boolean };
type Release = { date: string; area: string; title: string; points: string[]; commits: string[]; shots?: Shot[] };
type Preview = { id: string; tag: string; stage: string; title: string; status: "开发中" | "计划中"; points: string[] };

const RELEASES: Release[] = [
  {
    date: "2026-11-26", area: "界面", title: "开发进度模块",
    points: [
      "左下角新增开发进度入口，图标为最近 9 天的 3×3 迷你进度格，有未读更新时显示提示点",
      "顶部按天排列进度格并默认定位在最右侧，「今天」线右侧展示开发预告，按住向右拖动可持续延伸更早日期",
      "下方按日期归档更新记录与真实截图，支持点击查看大图",
    ],
    commits: [],
  },
  {
    date: "2026-11-26", area: "界面", title: "主题模块与 T3 Code 外观",
    points: [
      "外观与配色分离，内置 T3 Code、T3 Chat、Grove、Ocean、Ember、Iris 与经典共 7 套配色，支持模式切换与预览卡",
      "桌面外壳升级为侧栏融入画布与圆角浮起主内容卡片，标题栏、弹窗与下拉菜单接入毛玻璃效果",
      "新增中性 select 选中态 token，统一控件圆角、滚动条与字号层级",
    ],
    commits: ["d2f8f3e", "0625265"],
  },
  {
    date: "2026-11-26", area: "渠道", title: "微信多账号渠道与渠道管理重构",
    points: [
      "接入微信多账号渠道插件（MimicWX v0.6.1），支持标签载荷解析、防自发回声、系统会话过滤与 PCA_REPLY_RHYTHM_RATE 回复节奏速率",
      "重构渠道多账号立方体卡片与账号选中态，剥离接待模式与员工绑定职责",
      "AI 员工页支持多选认领渠道并自动路由入站会话；飞书新增配置驱动的 lark_cli 模式",
    ],
    commits: ["00336e1", "1420010", "fe846d3", "9b3b0c3", "f58dcd3", "20c035b"],
    shots: [
      { file: "channels-cards", alt: "渠道多账号立方体卡片管理" },
      { file: "agent-channels", alt: "AI 员工多选认领入站渠道" },
    ],
  },
  {
    date: "2026-11-25", area: "渠道", title: "多账号渠道底座、飞书与钉钉",
    points: [
      "实现 ChannelAdapter 多账号隔离底座，支持同一骑手跨渠道共享会话",
      "接入飞书多账号渠道（长连接 PBBP2 / Webhook 加密回调，支持文本、图片、文件与定位收发）",
      "接入钉钉多账号渠道（Stream 长连接 / Webhook 验签，支持单群聊）",
    ],
    commits: ["057cc85", "11a4ca3", "b406632"],
  },
  {
    date: "2026-11-25", area: "会话", title: "人机交互模式",
    points: [
      "草稿模式升级为人机交互模式：AI 的工具调用和回复都先进审批，通过后才发给骑手",
      "驳回后带上原回复与原因重试，保留重试谱系，同时产出工具型 DPO 样本",
      "输入框与审批台合成底部同一个工作区，工具步骤按组收起，点选即可驳回单条",
      "复盘标注与 Dreaming 共用一条训练数据链路",
    ],
    commits: ["9351e58", "9205d8d", "7c28a01", "51c5ecf", "0702df4", "1897cc3"],
  },
  {
    date: "2026-11-25", area: "投递", title: "消息收发节奏",
    points: [
      "出站按字数随机停顿后发送，send_message 统一按 <sep> 拆气泡",
      "单轮气泡数设上限，超出时驳回并附具体原因重试",
      "同一骑手连发的消息先合并再回复；AI 回复途中骑手插话，未发出的部分会截断",
    ],
    commits: ["daf92c9", "adaeff5", "5aca9bf", "42f2f7b"],
  },
  {
    date: "2026-11-24", area: "界面", title: "老板台",
    points: [
      "按需要你、进行中、已沉淀查看会话，旁边是老板助理对话和状态面板",
      "招聘看板改为骑手总表，列按骑手档案字段自动生成，只显示档案与会话里已有的信息",
      "新增 /api/board，汇总档案、转人工原因与岗位",
    ],
    commits: ["4db1914", "aed360a", "e3b5add", "ad8df44"],
  },
  {
    date: "2026-11-24", area: "界面", title: "人格库与模型服务",
    points: [
      "人格从员工中独立出来，按版本管理；员工引用人格的固定版本，旧数据自动迁移",
      "新增人格页，选择人格时按员工、版本两栏级联，悬停即可预览完整人设",
      "模型服务拆分对话模型与向量模型，并区分本地与远程",
      "员工编辑页集中选择人设版本、对话模型和向量模型",
    ],
    commits: ["2c183c7", "8b9a2e1", "807594b", "f25f8f9", "c24dbdf", "822bc58", "3fb3d9a"],
  },
  {
    date: "2026-11-24", area: "训练", title: "Dreaming 与划词标注",
    points: [
      "Dreaming 对每条提案做归因，审阅分两栏且可撤回；新增反思模型与老板台告警",
      "会话里划词即可标注，标注结果可导出为多种格式的 DPO 数据",
      "示范库排除含事实的样本，旧薪资和旧政策不再进入运行时提示",
    ],
    commits: ["ed2c0cf", "5cd62f9", "d2389de", "c5bd3ab"],
  },
  {
    date: "2026-11-24", area: "后端", title: "Prompt 工程",
    points: [
      "参照 Linger 隔离外部数据防注入，记忆分基线与增量，加入回复节奏与空回复守卫",
      "长对话可压缩上下文，联系人资料基线随对话更新",
      "骑手档案工具拆为 get_rider_profile 与 update_rider_profile",
    ],
    commits: ["6a52827", "c3364fb", "6cd8ef6", "676919c", "d1accd9", "01796f1"],
  },
  {
    date: "2026-11-23", area: "后端", title: "core 架构重构",
    points: [
      "Prompt 拆成静态与动态两部分",
      "Embedding 改为可插拔",
      "人设按版本保存",
      "所有出站消息走同一个投递入口",
    ],
    commits: ["13dd4e0"],
  },
  {
    date: "2026-11-22", area: "数据", title: "聊天记录清洗管线",
    points: [
      "样本按对话人连续累计上下文，固定取最近 N 个回合",
      "统一打分字段与意图清单，补全管线文档",
      "samples.jsonl 成为唯一的训练主文件，采用 OpenAI messages 格式",
      "先去掉完全相同的会话，再用 5-gram + MinHash 做近似去重",
    ],
    commits: ["ebc8f37", "45220f4", "05701f0", "d825c37", "26980d8"],
  },
  {
    date: "2026-11-21", area: "界面", title: "客服控制台第一版",
    points: [
      "会话、聊天、骑手档案三栏布局，靛色主题与紧凑排版",
      "桌面端右侧档案常驻展开，标签集中到档案关键字段下",
      "新增 AI 员工、岗位、知识库与插件页；前端核心层与平台无关，附 Electron 桌面壳",
      "实时推送断线后自动补拉，完成一轮安全加固",
    ],
    commits: ["07b4d2d", "0705ff1", "a4a89f1", "633df00", "8da7c0d", "00fbcdf", "d06eb4f", "848699e", "b2804e8"],
    shots: [
      { file: "inbox", alt: "会话三栏：会话列表、聊天与骑手档案" },
      { file: "ai-draft", alt: "AI 草稿待人工确认" },
      { file: "profile-panel", alt: "右侧骑手档案面板", portrait: true },
      { file: "contacts", alt: "骑手档案列表" },
      { file: "jobs", alt: "岗位清单" },
      { file: "wiki", alt: "通用文档知识库" },
      { file: "agent-editor", alt: "AI 员工编辑页" },
      { file: "model-services", alt: "模型服务设置" },
      { file: "mobile-view", alt: "手机端会话", portrait: true },
      { file: "inbox-dark", alt: "深色主题下的会话页" },
    ],
  },
  {
    date: "2026-11-21", area: "界面", title: "技能与底座工具",
    points: [
      "新增技能页，业务流程 SOP 命中时才加载",
      "渠道、MCP、插件拆成三个独立栏目，员工可勾选可用技能与插件",
    ],
    commits: ["482357e", "06c855e"],
    shots: [
      { file: "skills", alt: "技能列表与 SOP 正文" },
      { file: "agent-skills", alt: "员工可用技能设置" },
      { file: "channels", alt: "渠道栏目" },
      { file: "mcp", alt: "MCP 服务器管理" },
      { file: "plugins", alt: "插件栏目" },
      { file: "plugin-tools", alt: "插件工具详情与试运行" },
      { file: "plugins-dark", alt: "深色主题下的插件栏目" },
    ],
  },
  {
    date: "2026-11-21", area: "后端", title: "客服后端",
    points: [
      "工具即插件：内置工具、OAuth 连接器、渠道和 MCP 共用一个插件目录",
      "AI 员工各自配置人设、模型与工具白名单，模型服务兼容 OpenAI 接口",
    ],
    commits: ["0fccac0"],
  },
  {
    date: "2026-11-21", area: "数据", title: "清洗规则",
    points: [
      "非文字消息保留为占位符，每人样本设上限",
      "气泡内保留换行，连发气泡用 <sep> 分隔",
      "调研 Linger、Hermes、WeClone 的架构与训练方案",
    ],
    commits: ["5e2823e", "4755cfb", "d8e60ef"],
  },
  {
    date: "2026-11-20", area: "文档", title: "架构与路线",
    points: [
      "确定 B2B RSI Agent 架构：规则、技能、模型权重三层自我改进",
      "划分 P0 到 P5 开发阶段，每个阶段都能独立跑通",
      "聊天记录处理与人设形成的第一版",
      "加入机器人图标",
    ],
    commits: ["216e87d", "bdde684", "5d846bc", "9b7c11e"],
  },
  { date: "2026-11-19", area: "仓库", title: "项目创建", points: ["建立仓库"], commits: ["f47d0b8"] },
];

const PREVIEWS: Preview[] = [
  {
    id: "wecom-qq", tag: "P2", stage: "渠道网关", title: "企业微信与 QQ 官方机器人", status: "开发中",
    points: ["补齐企业微信与 QQ 官方机器人多账号适配器，消息统一进入同一收件箱", "在渠道栏目统一配置账号与一键启停，在 AI 员工页多选认领入站渠道"],
  },
  {
    id: "evals", tag: "P3", stage: "持续进化", title: "防退化评测门", status: "计划中",
    points: ["规则、技能和模型权重上线前都跑 evals/ 回归测试", "事实准确率、规则遵循率、格式合规率不降才放行，退化自动回滚"],
  },
  {
    id: "curator", tag: "P3", stage: "持续进化", title: "技能自动沉淀与整理", status: "计划中",
    points: ["后台重放对话，判断是否新建或修补技能", "14 天未用标为过期，30 天归档，相似技能由模型提议合并"],
  },
  {
    id: "training", tag: "P5", stage: "离线训练", title: "SFT 与日常 DPO", status: "计划中",
    points: ["用筛选后的员工对话做一次 SFT，人工修改稿持续产出 DPO 偏好对", "新权重通过评测门后作为模型插件热切换上线"],
  },
  {
    id: "mobile", tag: "App", stage: "多端", title: "手机 App", status: "计划中",
    points: ["React Native 复用 web/src/core 的平台无关核心层"],
  },
];

const LATEST = RELEASES.reduce((max, r) => (r.date > max ? r.date : max), "");
const FIRST = RELEASES.reduce((min, r) => (r.date < min ? r.date : min), LATEST);
const BY_DAY = (() => {
  const map = new Map<string, Release[]>();
  for (const r of RELEASES) map.set(r.date, [...(map.get(r.date) ?? []), r]);
  return map;
})();

// ---------------------------------------------------------------- 日期

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDay = (key: string) => { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d); };
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const daysBetween = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / 86400000);
const monthDay = (key: string) => { const d = parseDay(key); return `${d.getMonth() + 1}月${d.getDate()}日`; };
const weekday = (key: string) => `周${"日一二三四五六"[parseDay(key).getDay()]}`;
const commitsOn = (key: string) => (BY_DAY.get(key) ?? []).reduce((n, r) => n + r.commits.length, 0);
// 提交数分四档，对应同一靛色的四个透明度
const level = (n: number) => (n === 0 ? 0 : n <= 2 ? 1 : n <= 5 ? 2 : n <= 12 ? 3 : 4);
const FILL = ["", "bg-primary/25", "bg-primary/45", "bg-primary/70", "bg-primary"];

const reducedMotion = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---------------------------------------------------------------- 入口：新动态提示与小方格标记

const SEEN_KEY = "progress-seen";
const seenSubs = new Set<() => void>();
function markSeen() {
  if (platform().storage.get(SEEN_KEY) === LATEST) return;
  platform().storage.set(SEEN_KEY, LATEST);
  seenSubs.forEach((f) => f());
}
/** 有尚未查看的更新 */
export const useProgressUnseen = () =>
  useSyncExternalStore((f) => (seenSubs.add(f), () => void seenSubs.delete(f)), () => (platform().storage.get(SEEN_KEY) ?? "") < LATEST);

/** 3×3 小方格：最近 9 天的进度，作为侧栏与设置里的入口图标 */
export function ProgressMark({ className }: { className?: string }) {
  const today = new Date();
  const anchor = dayKey(today) < LATEST ? parseDay(LATEST) : today;
  const cells = Array.from({ length: 9 }, (_, i) => level(commitsOn(dayKey(addDays(anchor, i - 8)))));
  return (
    <span aria-hidden className={cx("grid h-4 w-4 shrink-0 grid-cols-3 gap-[2px]", className)}>
      {cells.map((l, i) => <span key={i} className={cx("rounded-[1px]", l ? FILL[l] : "bg-faint/25")} />)}
    </span>
  );
}

// ---------------------------------------------------------------- 进度格

type Selection = { kind: "day"; key: string } | { kind: "preview"; id: string };
const selectionId = (s: Selection) => (s.kind === "day" ? `day-${s.key}` : `preview-${s.id}`);
const CHUNK = 28;
const MAX_BACK = 730;

/** 鼠标按住拖动横向滚动，松手后带一点惯性；触屏沿用原生滚动 */
function useDragScroll(onLeftEdge: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef({ down: false, moved: false, id: -1, x: 0, left: 0, lastX: 0, lastT: 0, v: 0, raf: 0 });
  const resetDrag = (pointerId: number) => {
    const s = drag.current;
    const el = ref.current;
    if (!s.down || pointerId !== s.id) return;
    s.down = false;
    s.moved = false;
    if (el) {
      if (el.hasPointerCapture(s.id)) el.releasePointerCapture(s.id);
      delete el.dataset.dragging;
    }
  };
  const handlers = {
    onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
      const el = ref.current;
      if (!el || e.pointerType !== "mouse" || e.button !== 0) return;
      cancelAnimationFrame(drag.current.raf);
      Object.assign(drag.current, { down: true, moved: false, id: e.pointerId, x: e.clientX, left: el.scrollLeft, lastX: e.clientX, lastT: e.timeStamp, v: 0 });
    },
    onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
      const s = drag.current;
      const el = ref.current;
      if (!s.down || !el || e.pointerId !== s.id) return;
      if ((e.buttons & 1) === 0) {
        resetDrag(e.pointerId);
        return;
      }
      const dx = e.clientX - s.x;
      if (!s.moved) {
        if (Math.abs(dx) < 4) return;
        s.moved = true;
        el.setPointerCapture(s.id);
        el.dataset.dragging = "";
      }
      el.scrollLeft = s.left - dx;
      const dt = Math.max(1, e.timeStamp - s.lastT);
      s.v = 0.8 * ((e.clientX - s.lastX) / dt) + 0.2 * s.v;
      s.lastX = e.clientX;
      s.lastT = e.timeStamp;
    },
    onPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
      const s = drag.current;
      const el = ref.current;
      if (!s.down || !el || e.pointerId !== s.id) return;
      s.down = false;
      if (!s.moved) return;
      if (el.hasPointerCapture(s.id)) el.releasePointerCapture(s.id);
      delete el.dataset.dragging;
      if (reducedMotion() || e.timeStamp - s.lastT > 80) return;
      let v = s.v;
      let t = performance.now();
      const step = (now: number) => {
        el.scrollLeft -= v * (now - t);
        v *= Math.pow(0.94, (now - t) / 16);
        t = now;
        if (Math.abs(v) > 0.02) s.raf = requestAnimationFrame(step);
      };
      s.raf = requestAnimationFrame(step);
    },
    onPointerCancel(e: ReactPointerEvent<HTMLDivElement>) {
      resetDrag(e.pointerId);
    },
    onLostPointerCapture(e: ReactPointerEvent<HTMLDivElement>) {
      resetDrag(e.pointerId);
    },
    onPointerLeave(e: ReactPointerEvent<HTMLDivElement>) {
      const s = drag.current;
      if (s.down && !s.moved && e.pointerId === s.id) s.down = false;
    },
    // 拖动结束时吞掉随之而来的点击，避免误选格子
    onClickCapture(e: ReactMouseEvent) {
      if (!drag.current.moved) return;
      drag.current.moved = false;
      e.preventDefault();
      e.stopPropagation();
    },
    onScroll() {
      if (ref.current && ref.current.scrollLeft < 160) onLeftEdge();
    },
  };
  useEffect(() => () => cancelAnimationFrame(drag.current.raf), []);
  return { ref, drag, handlers };
}

function Strip({ selected, onSelect }: { selected: Selection; onSelect: (s: Selection) => void }) {
  const today = useMemo(() => new Date(), []);
  const todayKey = dayKey(today);
  // 若客户端时区早于最新更新日，末端至少覆盖到 LATEST，确保默认选中的标签可见且可键盘聚焦
  const anchor = useMemo(() => (todayKey < LATEST ? parseDay(LATEST) : today), [today, todayKey]);
  const [back, setBack] = useState(() => Math.max(daysBetween(parseDay(FIRST), anchor) + 21, 56));
  const widthBefore = useRef<number | null>(null);
  const { ref, drag, handlers } = useDragScroll(() => {
    if (back >= MAX_BACK || widthBefore.current !== null) return;
    widthBefore.current = ref.current?.scrollWidth ?? null;
    setBack((b) => Math.min(b + CHUNK, MAX_BACK));
  });
  const days = useMemo(() => Array.from({ length: back + 1 }, (_, i) => dayKey(addDays(anchor, i - back))), [back, anchor]);

  // 首次打开停在最右（最新与预告）；向左补出更早的日子时保持视线位置不跳
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [ref]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || widthBefore.current === null) return;
    const added = el.scrollWidth - widthBefore.current;
    widthBefore.current = null;
    el.scrollLeft += added;
    drag.current.left += added;
  }, [back, ref, drag]);

  const isSelected = (s: Selection) => selectionId(s) === selectionId(selected);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const keys: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity };
    if (!(e.key in keys)) return;
    const tabs = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]")];
    const at = tabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
    const step = keys[e.key];
    const next = tabs[Number.isFinite(step) ? Math.min(tabs.length - 1, Math.max(0, at + step)) : step > 0 ? tabs.length - 1 : 0];
    if (!next) return;
    e.preventDefault();
    next.click();
    next.focus();
    next.scrollIntoView({ block: "nearest", inline: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
  };

  return (
    <div ref={ref} {...handlers}
      className="progress-strip overflow-x-auto overscroll-x-contain">
      <div role="tablist" aria-label="开发进度格" aria-orientation="horizontal" onKeyDown={onKeyDown}
        className="flex w-max items-center px-6 pb-8 pt-9 sm:px-8">
        {days.map((key) => {
          const commits = commitsOn(key);
          const d = parseDay(key);
          const first = d.getDate() === 1 || (key === days[0] && d.getDate() < 21);
          const label = `${d.getMonth() + 1}月`;
          if (!commits) {
            return (
              <span key={key} className="relative mr-1 h-7 w-7 shrink-0 rounded-[5px] border border-line bg-panel" title={`${monthDay(key)} 没有更新`}>
                {first && <span className="absolute -top-6 left-0 whitespace-nowrap text-2xs text-faint">{label}</span>}
                {(key === todayKey || d.getDay() === 1) && <span className="absolute -bottom-6 left-1/2 -translate-x-1/2 text-2xs tabular-nums text-faint/70">{d.getDate()}</span>}
              </span>
            );
          }
          const sel: Selection = { kind: "day", key };
          const on = isSelected(sel);
          return (
            <button key={key} type="button" role="tab" id={`tab-${selectionId(sel)}`} aria-selected={on} aria-controls="progress-detail" tabIndex={on ? 0 : -1}
              aria-label={`${monthDay(key)}，${commits} 次提交`} title={`${monthDay(key)} · ${commits} 次提交`}
              onClick={() => onSelect(sel)}
              className={cx("relative mr-1 h-7 w-7 shrink-0 rounded-[5px] transition-[box-shadow,transform] duration-150 hover:-translate-y-px focus-visible:outline-offset-2",
                FILL[level(commits)], on && "shadow-[0_0_0_2px_rgb(var(--sunken)),0_0_0_3.5px_rgb(var(--fg))]")}>
              {first && <span className="absolute -top-6 left-0 whitespace-nowrap text-2xs text-faint">{label}</span>}
              <span className={cx("absolute -bottom-6 left-1/2 -translate-x-1/2 text-2xs tabular-nums", on ? "font-medium text-fg" : "text-faint")}>{d.getDate()}</span>
            </button>
          );
        })}
        <span aria-hidden className="relative mx-4 h-[76px] w-px shrink-0 bg-fg/35">
          <span className="absolute -top-1 right-2 whitespace-nowrap text-2xs font-medium text-fg">今天</span>
        </span>
        {PREVIEWS.map((p, i) => {
          const sel: Selection = { kind: "preview", id: p.id };
          const on = isSelected(sel);
          return (
            <button key={p.id} type="button" role="tab" id={`tab-${selectionId(sel)}`} aria-selected={on} aria-controls="progress-detail" tabIndex={on ? 0 : -1}
              aria-label={`预告：${p.title}，${p.status}`} title={`${p.title} · ${p.status}`}
              onClick={() => onSelect(sel)}
              className={cx("relative mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-[5px] border border-dashed border-primary/55 text-[10px] font-medium leading-none text-primary transition-[box-shadow,transform] duration-150 hover:-translate-y-px focus-visible:outline-offset-2",
                p.status === "开发中" && "bg-primary/10", on && "shadow-[0_0_0_2px_rgb(var(--sunken)),0_0_0_3.5px_rgb(var(--fg))]")}>
              {i === 0 && <span className="absolute -top-6 left-0 whitespace-nowrap text-2xs font-normal text-faint">预告</span>}
              {p.tag}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 选中格子的内容

function Detail({ selected, onOpenLog }: { selected: Selection; onOpenLog: (key: string) => void }) {
  const tabId = `tab-${selectionId(selected)}`;
  if (selected.kind === "preview") {
    const p = PREVIEWS.find((x) => x.id === selected.id)!;
    return (
      <div id="progress-detail" role="tabpanel" aria-labelledby={tabId} key={selectionId(selected)} className="anim-in grid gap-x-8 gap-y-3 px-6 py-5 sm:grid-cols-[168px_1fr] sm:px-8">
        <div>
          <div className="text-[20px] font-semibold leading-7 tracking-tight">{p.tag} · {p.stage}</div>
          <div className={cx("mt-0.5 text-2xs", p.status === "开发中" ? "text-primary" : "text-faint")}>{p.status}</div>
        </div>
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold">{p.title}</h3>
          <Points items={p.points} className="mt-1.5 text-[13px] leading-[21px] text-muted" />
        </div>
      </div>
    );
  }
  const releases = BY_DAY.get(selected.key) ?? [];
  const commits = commitsOn(selected.key);
  return (
    <div id="progress-detail" role="tabpanel" aria-labelledby={tabId} key={selectionId(selected)} className="anim-in grid gap-x-8 gap-y-3 px-6 py-5 sm:grid-cols-[168px_1fr] sm:px-8">
      <div>
        <div className="text-[20px] font-semibold leading-7 tracking-tight tabular-nums">{monthDay(selected.key)}</div>
        <div className="mt-0.5 text-2xs text-faint tabular-nums">{weekday(selected.key)} · {commits} 次提交</div>
      </div>
      <div className="min-w-0">
        <ul className="divide-y divide-line">
          {releases.map((r) => (
            <li key={r.title} className="py-2.5 first:pt-0.5">
              <div className="flex items-baseline gap-2">
                <h3 className="text-[14px] font-medium">{r.title}</h3>
                <span className="text-2xs text-faint">{r.area}</span>
              </div>
              <p className="mt-0.5 line-clamp-2 text-[13px] leading-[21px] text-muted">{r.points.join("；")}</p>
            </li>
          ))}
        </ul>
        <button type="button" className="text-action -ml-1.5 mt-2" onClick={() => onOpenLog(selected.key)}>
          完整记录与截图<ArrowDown aria-hidden className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

function Points({ items, className }: { items: string[]; className?: string }) {
  return (
    <ul className={cx("space-y-1", className)}>
      {items.map((t) => (
        <li key={t} className="flex gap-2.5">
          <span aria-hidden className="mt-[0.6em] h-[5px] w-[5px] shrink-0 rounded-[1.5px] bg-primary/45" />
          <span className="min-w-0">{t}</span>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- 截图与大图

function Gallery({ shots, onOpen }: { shots: Shot[]; onOpen: (index: number) => void }) {
  const [lead, ...rest] = shots;
  const frame = "group relative block w-full overflow-hidden border border-line bg-sunken transition-colors hover:border-faint/50";
  const img = (s: Shot, big?: boolean) => (
    <img src={SHOT_FILES[`../../../docs/screenshots/${s.file}.png`]} alt={s.alt} loading="lazy" decoding="async" draggable={false}
      className={cx("h-full w-full transition-transform duration-300 ease-out group-hover:scale-[1.02] motion-reduce:transition-none",
        s.portrait ? "object-contain" : "object-cover object-top", big && "aspect-[16/10]")} />
  );
  return (
    <div className="mt-4 max-w-[760px]">
      <button type="button" className={cx(frame, "rounded-[10px]")} onClick={() => onOpen(0)} aria-label={`查看大图：${lead.alt}`}>{img(lead, true)}</button>
      {rest.length > 0 && (
        <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-4">
          {rest.map((s, i) => (
            <button key={s.file} type="button" className={cx(frame, "aspect-[16/10] rounded-md")} onClick={() => onOpen(i + 1)} aria-label={`查看大图：${s.alt}`}>{img(s)}</button>
          ))}
        </div>
      )}
    </div>
  );
}

function Lightbox({ shots, index, onIndex, onClose }: { shots: Shot[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const shot = shots[index];
  const move = (d: number) => onIndex((index + d + shots.length) % shots.length);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const body = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = body;
      previous?.focus({ preventScroll: true });
    };
  }, []);
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === "Escape") onClose();
    else if (e.key === "ArrowRight") move(1);
    else if (e.key === "ArrowLeft") move(-1);
    else if (e.key === "Tab") {
      const items = [...e.currentTarget.querySelectorAll<HTMLElement>("button")];
      const at = items.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      items[(at + (e.shiftKey ? -1 : 1) + items.length) % items.length]?.focus();
    } else return;
    e.preventDefault();
  };
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={shot.alt} tabIndex={-1} onKeyDown={onKeyDown}
      className="fixed inset-0 z-[60] flex flex-col bg-[rgb(12_13_18/0.9)] text-white anim-in outline-none"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="flex h-14 shrink-0 items-center justify-between px-4">
        <span className="text-[13px] tabular-nums text-white/70">{index + 1} / {shots.length}</span>
        <button ref={closeRef} type="button" onClick={onClose} aria-label="关闭"
          className="inline-flex h-9 w-9 items-center justify-center rounded-md text-white/80 transition-colors hover:bg-white/10 hover:text-white">
          <X className="h-5 w-5" />
        </button>
      </div>
      <div className="relative flex min-h-0 flex-1 items-center justify-center px-4 pb-10 sm:px-16" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
        <img key={shot.file} src={SHOT_FILES[`../../../docs/screenshots/${shot.file}.png`]} alt={shot.alt}
          className="anim-in max-h-full max-w-full rounded-[12px] object-contain shadow-[0_24px_64px_rgb(0_0_0/0.45)]" />
        {shots.length > 1 && <>
          <button type="button" onClick={() => move(-1)} aria-label="上一张"
            className="absolute left-2 top-1/2 inline-flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 sm:left-4">
            <ChevronLeft className="h-5 w-5" />
          </button>
          <button type="button" onClick={() => move(1)} aria-label="下一张"
            className="absolute right-2 top-1/2 inline-flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 sm:right-4">
            <ChevronRight className="h-5 w-5" />
          </button>
        </>}
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------- 页面

export default function Progress() {
  const [selected, setSelected] = useState<Selection>({ kind: "day", key: LATEST });
  const [viewer, setViewer] = useState<{ shots: Shot[]; index: number } | null>(null);
  const groups = useMemo(() => [...BY_DAY.keys()].sort().reverse(), []);
  useEffect(markSeen, []);

  const openLog = (key: string) => {
    const el = document.getElementById(`log-${key}`);
    if (!el) return;
    el.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
    el.querySelector<HTMLElement>("[data-log-heading]")?.focus({ preventScroll: true });
  };

  return (
    <div className="h-full overflow-y-auto bg-panel">
      <div className="page-content page-wide">
        <header className="page-heading">
          <h1>开发进度</h1>
          <span className="text-[13px] text-muted">最近更新 <time dateTime={LATEST}>{monthDay(LATEST)}</time></span>
        </header>

        <section aria-label="进度格" className="overflow-hidden rounded-[10px] border border-line">
          <div className="border-b border-line bg-sunken">
            <Strip selected={selected} onSelect={setSelected} />
          </div>
          <Detail selected={selected} onOpenLog={openLog} />
        </section>

        <section aria-labelledby="progress-log" className="mt-14">
          <h2 id="progress-log" className="mb-2 text-[16px] font-semibold">更新记录</h2>
          {groups.map((key) => (
            <article key={key} id={`log-${key}`} className="grid scroll-mt-6 gap-x-8 gap-y-4 border-t border-line py-8 lg:grid-cols-[168px_1fr]">
              <header className="self-start lg:sticky lg:top-6">
                <h3 data-log-heading tabIndex={-1} className="rounded text-[15px] font-semibold tabular-nums focus-visible:outline-offset-4">
                  <time dateTime={key}>{monthDay(key)}</time>
                </h3>
                <div className="mt-0.5 text-2xs text-faint">{weekday(key)}</div>
              </header>
              <div className="min-w-0 space-y-9">
                {BY_DAY.get(key)!.map((r) => (
                  <section key={r.title} aria-label={r.title}>
                    <div className="text-2xs text-faint">{r.area}</div>
                    <h4 className="mt-0.5 text-[16px] font-semibold tracking-tight">{r.title}</h4>
                    <Points items={r.points} className="mt-2 max-w-[680px] text-[14px] leading-[22px]" />
                    {r.shots && <Gallery shots={r.shots} onOpen={(index) => setViewer({ shots: r.shots!, index })} />}
                    <div className="mt-3 flex flex-wrap gap-x-2 font-mono text-2xs text-faint">{r.commits.map((c) => <span key={c}>{c}</span>)}</div>
                  </section>
                ))}
              </div>
            </article>
          ))}
        </section>
      </div>
      {viewer && <Lightbox shots={viewer.shots} index={viewer.index} onIndex={(index) => setViewer({ ...viewer, index })} onClose={() => setViewer(null)} />}
    </div>
  );
}
