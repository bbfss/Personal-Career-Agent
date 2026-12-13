// 演示数据：仅 dev 模式可用。?mock=general（默认）通用客服，?mock=rider 岗位与面试，?mock=empty 冷启动
import { type AssistantMessage,
  ApiError, proposalFeed, proposalKind, type BossFeed, type BossAckResult,
  getHostConn,
  installMock,
  isEmptyValue,
  utf8Bytes,
  validateField,
  valueProblem,
  WIKI_MAX_BYTES,
  type ActiveDraft,
  type Annotation,
  type AnnotationEdit,
  type Contact,
  type Agent,
  type ChannelAccount,
  type ChannelDriver,
  type ChannelIdentity,
  type ModelService,
  type EmbeddingService,
  type Plugin,
  type ServerEvent,
  type Skill,
  type UpdateApplyRequest,
  type UpdateJob,
  type UpdatePhase,
  type UpdateSnapshot,
  type ConvStatus,
  type FieldOrderItem,
  type FieldSpec,
  type FieldUsage,
  type WikiCategory,
  type WikiDoc,
  type WikiEntry,
  type WorkspaceInfo,
  type Job,
  type Message,
  type ToolDef,
  type ToolFeedbackItem,
  type Proposal,
  type ProposalRun,
  type ProposalRunItem,
  type ImportBatch,
  type ImportConversation,
  type ImportedMessage,
  configureAccountRuntime,
  installAccountMock, recordPinRejected,
  refreshDirectory,
} from "./core";
import type { CloudAccount, CloudDevice, CloudIdentity, CloudScope, EnrollRequest, FleetEntryBody, FleetSubject, ProviderId, RouteHint } from "./core/cp-types";
import { b64, fingerprint, generateKey, hex, json, loadIdentity, sha, sign, unhex, type Identity } from "./core/tunnel/crypto";
import { computePin6Tag, pin6SigParts, verifyPin6Response, signEntry } from "./core/tunnel/fleet";
import vectors from "../../protocol/phase3/vectors.json";

const emit = (e: ServerEvent) => getHostConn().events.emit(e);

const now = () => Math.floor(Date.now() / 1000);
const T = now();

let schema: FieldSpec[] = ([
  { name: "id", label: "编号", type: "string", editable: false },
  { name: "name", label: "称呼", type: "string", editable: true },
  { name: "phone", label: "手机号", type: "string", editable: true },
  { name: "channel", label: "来源渠道", type: "enum", options: ["web", "wechat", "feishu", "qq"], editable: false },
  { name: "stage", label: "招聘阶段", type: "enum", options: ["新线索", "沟通中", "已推荐岗位", "待面试", "已入职", "不合适", "流失"], editable: true },
  { name: "city", label: "城市", type: "string", editable: true },
  { name: "district", label: "区县", type: "string", editable: true },
  { name: "address", label: "住址/常驻位置", type: "string", editable: true },
  { name: "age", label: "年龄", type: "int", editable: true },
  { name: "has_ebike", label: "有电动车", type: "bool", editable: true },
  { name: "health_cert", label: "有健康证", type: "bool", editable: true },
  { name: "experience", label: "跑单经验", type: "string", editable: true },
  { name: "intended_job", label: "意向岗位", type: "string", editable: true },
  { name: "shift", label: "意向班次", type: "enum", options: ["全职", "兼职", "早班", "晚班", "不限"], editable: true },
  { name: "interview_at", label: "面试或到站时间", type: "string", editable: true },
  { name: "interview_location", label: "面试或到站地点", type: "string", editable: true },
  { name: "next_followup", label: "下次跟进", type: "date", editable: true },
  { name: "tags", label: "标签", type: "list", editable: true },
] as FieldSpec[]).map((f): FieldSpec => ({
  ...f,
  system: ["id", "name", "phone", "channel", "stage", "tags"].includes(f.name),
  required: f.name === "name",
  placement: ["stage", "city", "district", "address", "next_followup", "tags"].includes(f.name) ? "key" : "more",
  in_table: !["id", "name", "channel"].includes(f.name),
  ai_access: f.editable ? "write" : "read",
  ...(f.name === "stage" ? { default: "新线索", option_tones: { 新线索: "blue", 沟通中: "blue", 已推荐岗位: "blue", 待面试: "warn", 已入职: "ok", 不合适: "gray", 流失: "gray" } } : {}),
}));

type Rec = { meta: Record<string, any>; body: string; status: ConvStatus; unread: number; updated_at: number; handoffs: Contact["handoffs"] };
const contacts = new Map<string, Rec>();
const messages: Message[] = [];
const mockAnnotations: Annotation[] = [];
const mockDrafts = new Map<string, ActiveDraft & { consumed: boolean }>();
let mid = 1;
let hid = 1;
let annId = 1;

function activeMockDraft(cid: string): ActiveDraft | null {
  let latest: (ActiveDraft & { consumed: boolean }) | null = null;
  for (const d of mockDrafts.values()) {
    if (d.contact_id === cid && !d.consumed && d.status === "open") {
      if (!latest || d.created_at >= latest.created_at) latest = d;
    }
  }
  if (!latest) return null;
  const { consumed: _c, ...pub } = latest;
  return structuredClone(pub);
}

function convRow(id: string, c: Rec) {
  const last = [...messages].reverse().find((x) => x.contact_id === id && x.kind !== "event");
  return {
    contact_id: id,
    agent_id: assigned(id),
    name: c.meta.name,
    stage: c.meta.stage,
    channel: c.meta.channel,
    status: c.status,
    unread: c.unread,
    updated_at: c.updated_at,
    last_text: last?.kind === "file" ? `[文件] ${last.meta.name}` : last?.text ?? "",
    last_role: last?.role ?? null,
    last_kind: last?.kind ?? null,
    open_handoff: c.handoffs.length > 0,
    has_draft: activeMockDraft(id) !== null,
    tags: c.meta.tags,
  };
}

function addContact(meta: Record<string, any>, status: ConvStatus, unread = 0) {
  contacts.set(meta.id, {
    meta: { tags: [], ...meta },
    body: `## 沟通摘要\n\n${meta.name}，${meta.city ?? ""}${meta.district ?? ""}。${meta.experience ? `经验：${meta.experience}。` : ""}\n\n## 变更记录\n\n- ${new Date((T - 86400) * 1000).toLocaleDateString()} agent：stage 新线索 → ${meta.stage}\n- ${new Date((T - 7200) * 1000).toLocaleDateString()} agent：address 补充为 ${meta.address ?? "-"}`,
    status,
    unread,
    updated_at: T,
    handoffs: [],
  });
}
function msg(cid: string, role: Message["role"], text: string, ago: number, kind: Message["kind"] = "text", meta: Record<string, any> = {}) {
  const m: Message = { id: mid++, contact_id: cid, role, kind, text, meta, created_at: T - ago };
  messages.push(m);
  return m;
}

addContact({ id: "c001", name: "王师傅", phone: "13812345678", channel: "wechat", stage: "沟通中", city: "杭州", district: "上城区", address: "杭州市上城区近江家园", age: 32, has_ebike: true, health_cert: true, experience: "美团众包 2 年", intended_job: "专送全职", shift: "全职", next_followup: "2026-11-23", interview_at: "2026-11-23 10:00", interview_location: "上城望江站", tags: ["有经验", "急招"] }, "bot", 2);
addContact({ id: "c002", name: "李娜", phone: "13900001111", channel: "web", stage: "待面试", city: "杭州", district: "西湖区", address: "西湖区文三路 478 号", age: 27, has_ebike: false, health_cert: true, experience: "无", intended_job: "兼职晚班", shift: "晚班", tags: ["学生"] }, "human", 1);
addContact({ id: "c003", name: "陈小刚", phone: "13755556666", channel: "feishu", stage: "新线索", city: "杭州", district: "拱墅区", address: "拱墅区和睦新村", age: 41, has_ebike: true, health_cert: false, experience: "饿了么蜂鸟 半年", intended_job: "", shift: "不限" }, "human", 3);
addContact({ id: "c004", name: "赵磊", phone: "18600002222", channel: "qq", stage: "已推荐岗位", city: "杭州", district: "滨江区", address: "滨江区长河街道", age: 24, has_ebike: true, health_cert: true, experience: "闪送 1 年", intended_job: "专送早班", shift: "早班" }, "draft");
addContact({ id: "c005", name: "周敏", phone: "15000003333", channel: "wechat", stage: "已入职", city: "杭州", district: "萧山区", address: "萧山区市心中路", age: 35, has_ebike: true, health_cert: true, experience: "3 年", intended_job: "站点骑手", shift: "全职", tags: ["已入职"] }, "resolved");
addContact({ id: "c006", name: "Kevin", phone: "", channel: "web", stage: "流失", city: "上海", district: "徐汇区", address: "", age: 29, experience: "", shift: "兼职" }, "resolved");
addContact({ id: "c007", name: "孙大伟", phone: "13600004444", channel: "wechat", stage: "沟通中", city: "杭州", district: "余杭区", address: "余杭区未来科技城", age: 30, has_ebike: false, health_cert: false, experience: "外卖 3 个月", shift: "兼职" }, "bot");

msg("c001", "customer", "你好，请问上城区还招骑手吗？", 3600 * 3);
msg("c001", "agent", "您好王师傅！上城区目前有 2 个专送岗位在招，近江、望江附近都有站点。方便说下您平时住在哪一带吗？", 3600 * 3 - 30);
msg("c001", "customer", "我住近江家园", 3600 * 3 - 120);
// 第 1 轮：同一 turn_id 连续调用两个只读工具，再给出回复（演示多工具归组与标错）
msg("c001", "system", "check_job_available：2 个在招岗位", 3600 * 3 - 112, "event", { event: "tool", name: "check_job_available", arguments: { near: "杭州市上城区近江家园", city: "杭州" }, ok: true, result: "2 个在招岗位：上城望江站 专送全职（1.2 km）、近江 早班专送（2.0 km）", turn_id: "turn-c001-1" });
msg("c001", "system", "search_wiki：押金与薪资说明", 3600 * 3 - 108, "event", { event: "tool", name: "search_wiki", arguments: { query: "押金 薪资", category: "general" }, ok: true, result: [{ path: "general/faq.md", title: "常见问题", snippet: "合作站点均不收押金；每月 15 日发放上月工资。" }], turn_id: "turn-c001-1" });
msg("c001", "agent", "离您最近的是「上城望江站 专送全职」，约 1.2 km，月薪 8000–12000，还剩 3 个名额。另一个是「近江 早班专送」，约 2.0 km。需要我把详细介绍发您吗？", 3600 * 3 - 100, "text", { turn_id: "turn-c001-1" });
msg("c001", "customer", "发一下吧，押金要交多少？", 600);
// 第 2 轮：先查知识库再回复，回复后连续发送文件与位置
msg("c001", "system", "search_wiki：押金", 595, "event", { event: "tool", name: "search_wiki", arguments: { query: "押金" }, ok: true, result: [{ path: "general/faq.md", title: "常见问题" }], turn_id: "turn-c001-2" });
msg("c001", "agent", "这两个岗位都不收押金，电动车可以自带，也可以站点租赁（每月 300 元左右）。", 590, "text", { turn_id: "turn-c001-2" });
msg("c001", "system", "", 582, "event", { event: "tool", name: "send_file", arguments: { path: "docs/岗位介绍.pdf" }, ok: true, result: "已发送", turn_id: "turn-c001-2" });
msg("c001", "system", "", 580, "event", { event: "tool", name: "send_map_location", arguments: { job_id: "hz-sc-01" }, ok: true, result: { job_id: "hz-sc-01" }, turn_id: "turn-c001-2" });
msg("c001", "agent", "岗位介绍.pdf", 575, "file", { path: "docs/岗位介绍.pdf", name: "岗位介绍.pdf", size: 238_112, url: "/api/files/docs/岗位介绍.pdf" });
msg("c001", "agent", "上城望江站", 570, "location", { title: "上城望江站", address: "杭州市上城区望江东路 128 号", longitude: 120.196, latitude: 30.236, job_id: "hz-sc-01", map_url: "https://uri.amap.com/marker?position=120.196%2C30.236" });
msg("c001", "customer", "好的我看看", 90);
msg("c001", "customer", "健康证我有的，明天能去面试吗", 60);

msg("c002", "customer", "我是学生，只想晚上跑几个小时可以吗", 86400 + 3000);
msg("c002", "agent", "可以的，西湖区有兼职晚班 18:00–22:00，按单计费。您有电动车吗？", 86400 + 2950);
msg("c002", "customer", "没有车", 86400 + 2800);
msg("c002", "agent", "没关系，站点可以租车。我帮您约面试，周六下午 2 点在文三路站点可以吗？", 86400 + 2780);
msg("c002", "customer", "可以", 86400 + 2600);
msg("c002", "system", "", 5400, "event", { event: "handoff", reason: "候选人要求和站长电话沟通面试时间" });
msg("c002", "human", "李同学你好，我是站长小刘，稍后给你打电话确认面试时间～", 4800);
msg("c002", "customer", "好的谢谢", 300);

msg("c003", "customer", "跑单的工资什么时候发？我之前在别家被拖欠过", 1800);
msg("c003", "agent", "理解您的担心。我们合作站点按月结算，每月 15 日发上月工资，直接打到银行卡。", 1790);
msg("c003", "customer", "能不能先预支一部分？家里急用", 1500);
msg("c003", "system", "", 1490, "event", { event: "handoff", reason: "询问预支工资，超出 AI 可承诺范围" });
msg("c003", "customer", "？", 400);
msg("c003", "customer", "有人吗", 200);

msg("c004", "customer", "早班几点开始？", 86400 * 2);
msg("c004", "agent", "早班一般 6:30 到站点，11:00 前结束，适合想下午有空的骑手。", 86400 * 2 - 40);
msg("c005", "customer", "已经去站点报到了，谢谢！", 86400 * 4);
msg("c005", "agent", "恭喜入职！有任何问题随时找我。", 86400 * 4 - 20);
msg("c006", "customer", "上海有吗", 86400 * 9);
msg("c006", "agent", "暂时上海没有合作岗位，有新岗位会第一时间通知您。", 86400 * 9 - 20);
msg("c007", "customer", "没有健康证可以先上岗吗？", 7200);
msg("c007", "agent", "健康证需要入职前办好，余杭区疾控中心当天可以体检，费用约 50 元，3–5 个工作日出证。", 7180);

for (const [id, c] of contacts) c.updated_at = Math.max(0, ...messages.filter((x) => x.contact_id === id).map((x) => x.created_at));
contacts.get("c003")!.handoffs.push({ id: hid++, reason: "询问预支工资，超出 AI 可承诺范围", urgency: "high", created_at: T - 1490 });
mockDrafts.set("d-demo-c004", {
  id: "d-demo-c004",
  contact_id: "c004",
  text: "早班 6:30 到站，自带车可以直接上岗，不用租。<sep>明天上午 10 点方便来站点聊一下吗？",
  bubbles: ["早班 6:30 到站，自带车可以直接上岗，不用租。", "明天上午 10 点方便来站点聊一下吗？"],
  tool_trace: [
    { name: "check_job_available", arguments: { city: "杭州", near: "滨江区长河街道" }, ok: true, result: "近江 早班专送：剩 4 个名额" },
    { name: "search_wiki", arguments: { query: "自带电动车 租车", category: "general" }, ok: true, result: [{ path: "general/faq.md", title: "常见问题", snippet: "自备车无车辆押金，站点租车约 300 元/月。" }] },
    { name: "update_rider_profile", arguments: { stage: "待面试" }, ok: true, result: "已暂存待人工确认后执行", staged: true },
  ],
  pending_actions: [
    { id: "act-demo-1", name: "update_rider_profile", arguments: { stage: "待面试" }, writes: true },
  ],
  turn_id: "turn-demo-c004",
  status: "open",
  last_customer_id: messages.filter((x) => x.contact_id === "c004" && x.role === "customer").slice(-1)[0]?.id ?? null,
  stale: false,
  meta: { agent_id: "followup", persona_id: "followup", persona_version: "v0", model: "qwen-plus" },
  created_at: T - 120,
  updated_at: T - 120,
  consumed: false,
});

const jobs: Job[] = [
  { id: "hz-sc-01", title: "上城望江站 专送全职", company: "美团专送 · 望江站", city: "杭州", district: "上城区", address: "上城区望江东路 128 号", location: "120.196,30.236", salary: "8000–12000 元/月", headcount: 10, filled: 7, remaining: 3, status: "open", requirements: ["18–50 岁", "健康证", "熟悉周边路况"], tags: ["无押金", "包住"], updated: "2026-11-19", body: "## 岗位说明\n\n- 每天 10 小时，月休 4 天\n- 单价 6.5 元起，冲单奖励另计\n\n## 福利\n\n- 提供宿舍（4 人间）\n- 意外险站点承担" },
  { id: "hz-sc-02", title: "近江 早班专送", company: "饿了么 · 近江站", city: "杭州", district: "上城区", address: "上城区近江路 55 号", location: "", salary: "6000–9000 元/月", headcount: 6, filled: 2, remaining: 4, status: "open", requirements: ["有电动车优先"], tags: ["早班"], updated: "2026-11-18", body: "早班 6:30–14:30，适合想下午有空的骑手。" },
  { id: "hz-xh-01", title: "文三路 兼职晚班", company: "美团众包 · 文三站", city: "杭州", district: "西湖区", address: "西湖区文三路 300 号", location: "", salary: "按单 5–8 元", headcount: 20, filled: 18, remaining: 2, status: "open", requirements: ["每周至少 3 晚"], tags: ["兼职", "学生友好"], updated: "2026-11-20", body: "18:00–22:00 高峰时段，按单计费，周结。" },
  { id: "hz-bj-01", title: "滨江 站点骑手", company: "顺丰同城 · 长河站", city: "杭州", district: "滨江区", address: "滨江区长河路 590 号", location: "", salary: "7000–10000 元/月", headcount: 8, filled: 8, remaining: 0, status: "paused", requirements: ["1 年以上经验"], tags: [], updated: "2026-11-10", body: "名额已满，暂停招聘。" },
  { id: "hz-yh-01", title: "未来科技城 全职专送", company: "美团专送 · 梦想小镇站", city: "杭州", district: "余杭区", address: "余杭区文一西路 1818 号", location: "", salary: "9000–13000 元/月", headcount: 15, filled: 4, remaining: 11, status: "open", requirements: ["健康证", "有电动车"], tags: ["急招", "高单价"], updated: "2026-11-21", body: "园区订单密集，日均 60 单以上。" },
  { id: "hz-gs-01", title: "拱墅 夜宵专送", company: "美团专送 · 大关站", city: "杭州", district: "拱墅区", address: "拱墅区大关路 100 号", location: "", salary: "面议", headcount: null, filled: null, remaining: null, status: "open", requirements: ["能上夜班"], tags: ["夜班"], updated: "2026-11-21", body: "名额待和站点确认。" },
  { id: "sh-xh-01", title: "徐汇 午高峰兼职", company: "饿了么 · 漕河泾站", city: "上海", district: "徐汇区", address: "徐汇区宜山路 700 号", location: "", salary: "按单 7–10 元", headcount: 12, filled: 12, remaining: 0, status: "closed", requirements: [], tags: ["兼职"], updated: "2026-10-30", body: "已结束招聘。" },
];

const wiki: MockDoc[] = [
  { path: "general/faq.md", title: "常见问题", category: "general", body: "# 常见问题\n\n## 押金\n\n合作站点**均不收押金**，租车押金另计。\n\n## 工资发放\n\n每月 15 日发放上月工资。\n\n## 保险\n\n站点统一购买意外险。" },
  { path: "general/health-cert.md", title: "健康证办理", category: "general", body: "# 健康证办理\n\n1. 携带身份证到区疾控中心\n2. 体检约 50 元\n3. 3–5 个工作日出证" },
  { path: "general/script.md", title: "沟通话术", category: "general", body: "# 沟通话术\n\n> 先问住址，再推荐最近岗位。\n\n- 不承诺预支工资\n- 涉及合同、纠纷立即转人工" },
  ...jobs.map((j) => ({ path: `jobs/${j.id}.md`, title: j.title, category: "jobs", body: j.body })),
];

const params = (props: Record<string, any>, required: string[] = []) => ({ type: "object", properties: props, required });
const tools: ToolDef[] = [
  { type: "function", writes: false, function: { name: "check_job_available", description: "按骑手住址查询附近在招岗位，返回剩余名额与距离。", parameters: params({ job_id: { type: "string", description: "只查这个岗位编号" }, city: { type: "string", description: "城市" }, near: { type: "string", description: "骑手的住址或常驻位置" }, max_km: { type: "number" }, shift: { type: "string", description: "全职 / 兼职 / 早班 / 晚班 / 不限" }, limit: { type: "integer", default: 5, minimum: 1, maximum: 50 } }) } },
  { type: "function", writes: false, function: { name: "search_wiki", description: "检索知识库。", parameters: params({ query: { type: "string" }, top_k: { type: "integer", default: 5 }, category: { type: ["string", "null"], enum: ["jobs", "general", null] } }, ["query"]) } },
  { type: "function", writes: true, function: { name: "send_message", description: "给当前骑手发送一条消息。", parameters: params({ text: { type: "string", description: "纯文本内容；仅按 <sep> 拆分成多条气泡，普通换行符保留在单条气泡内部" }, contact_id: { type: "string", description: "骑手编号，省略则为当前对话骑手" } }, ["text"]) } },
  { type: "function", writes: false, function: { name: "get_rider_profile", description: "读取骑手完整档案字段与沟通摘要。", parameters: params({ contact_id: { type: "string", description: "骑手编号，省略则为当前对话骑手" } }) } },
  { type: "function", writes: true, function: { name: "update_rider_profile", description: "更新骑手档案字段。", parameters: params({ updates: { type: "object", description: "要修改的字段" }, contact_id: { type: "string", description: "骑手编号，省略则为当前对话骑手" } }, ["updates"]) } },
  { type: "function", writes: false, function: { name: "amap_query", description: "查询地图位置和通勤距离。", parameters: params({ query: { type: "string" }, city: { type: "string" } }, ["query"]) } },
  { type: "function", writes: true, function: { name: "send_map_location", description: "发送包含高德链接的站点地点卡片。", parameters: params({ job_id: { type: "string" } }, ["job_id"]) } },
  { type: "function", writes: true, function: { name: "schedule_interview", description: "登记面试或到站安排。", parameters: params({ date: { type: "string" }, time: { type: "string" }, location: { type: "string" } }, ["date", "location"]) } },
  { type: "function", writes: true, function: { name: "handoff_human", description: "转人工。", parameters: params({ reason: { type: "string" }, urgency: { type: "string", enum: ["low", "normal", "high"], default: "normal" } }, ["reason"]) } },
  { type: "function", writes: false, function: { name: "search_chat_history", description: "检索历史聊天记录中的相似问答。", parameters: params({ query: { type: "string" }, top_k: { type: "integer", default: 5 }, only_human: { type: "boolean", default: true } }, ["query"]) } },
  { type: "function", writes: false, function: { name: "mcp_mcp-roster__query_shifts", description: "查询合作站点未来 7 天排班空缺。", parameters: params({ station: { type: "string", description: "站点名称" } }, ["station"]) } },
];

const skills: Skill[] = [
  {
    id: "interview-booking",
    name: "预约站点面试",
    description: "骑手确认岗位意向、询问怎么去站点或希望预约到站面试时使用",
    enabled: true,
    tools: ["check_job_available", "send_map_location", "schedule_interview", "update_rider_profile"],
    body: "# 预约站点面试流程\n\n1. **核对基本条件**：确认骑手所在城市、常驻区县与意向班次，若有新增信息先调用 `update_rider_profile` 写入档案。\n2. **核实岗位名额**：调用 `check_job_available` 确认目标站点仍在招且有剩余名额。\n3. **发送站点定位**：确定具体岗位后，调用 `send_map_location` 发送站点地图卡片。\n4. **确认到站时间并登记**：商定具体日期与时段后，调用 `schedule_interview` 登记并将阶段更新为 `待面试`。\n5. **行前提醒**：提醒携带身份证原件，说明全程不收押金或报名费。\n",
  },
  {
    id: "vehicle-deposit",
    name: "电动车与押金解答",
    description: "骑手询问自备车要求、站点租车费用、押金退还规则或遇到收费质疑时使用",
    enabled: true,
    tools: ["search_wiki", "update_rider_profile", "handoff_human"],
    body: "# 电动车与押金解答流程\n\n1. **先给明确定心丸**：直接说明正式入职不收报名费、保证金或培训费，装备由站点免费配发。\n2. **查询政策细则**：调用 `search_wiki`（关键词 `押金` 或 `电动车`）核对最新 FAQ。\n3. **区分自备车与租车**：自备车无车辆押金（记 `has_ebike=true`）；站点租车按政策说明月租与可退车辆押金（记 `has_ebike=false`）。\n4. **收费异常升级**：遇到疑似私下收费或要求转账，提醒切勿转账并调用 `handoff_human`（`urgency=\"high\"`）。\n",
  },
  {
    id: "complaint-handoff",
    name: "薪资争议与投诉转接",
    description: "骑手反映工资少发漏算、扣款异议、预支工资、工伤事故或情绪激动投诉时使用",
    enabled: true,
    tools: ["search_chat_history", "search_wiki", "handoff_human"],
    body: "# 薪资争议与投诉转接流程\n\n1. **调取上下文**：先调用 `search_chat_history` 查看该骑手近期反映过的情况。\n2. **核实标准政策**：涉及结算发薪日或保险规则时调用 `search_wiki` 核对。\n3. **严守承诺红线**：不对扣款、补发金额或预支工资作口头承诺，简短口语表达理解。\n4. **高优转接人工**：调用 `handoff_human`（`urgency=\"high\"`）写清争议类型与诉求，告知已转交专员跟进。\n",
  },
];

const plugin = (fields: Partial<Plugin> & Pick<Plugin, "id" | "name" | "category" | "description">): Plugin => ({
  icon: "", version: "1.0", kind: "builtin", auth: "none", status: "enabled", config_schema: [], config: {}, tools: [], ...fields,
});
const pluginTools = (...names: string[]) => tools.filter((t) => names.includes(t.function.name)).map((t) => ({ ...t.function, writes: t.writes }));
const connector = (id: string, name: string, category: string, description: string, auth: Plugin["auth"] = "oauth2", config_schema?: Plugin["config_schema"]) =>
  plugin({ id, name, category, description, auth, kind: "connector", status: auth === "none" ? "disabled" : "needs_auth",
    config_schema: config_schema ?? (auth === "api_key" ? [{ name: "api_key", label: "API Key", type: "password", secret: true, required: true }] : []) });
const plugins: Plugin[] = [
  plugin({ id: "knowledge", name: "招聘知识库", category: "knowledge", description: "检索通用文档和附近在招岗位。", tools: pluginTools("search_wiki") }),
  plugin({ id: "riders", name: "骑手管理", category: "rider", description: "维护骑手档案、查看岗位名额并登记面试。", tools: pluginTools("get_rider_profile", "update_rider_profile", "check_job_available", "schedule_interview") }),
  plugin({ id: "messaging", name: "会话助手", category: "communication", description: "发送消息、定位卡片与检索历史沟通记录。", tools: pluginTools("send_message", "search_chat_history", "send_map_location") }),
  plugin({ id: "handoff", name: "转人工", category: "workflow", description: "提交会话和交接原因给人工客服。", tools: pluginTools("handoff_human") }),
  plugin({ id: "amap", name: "高德地图", category: "map", description: "查询地址与骑手到站点的距离。", status: "needs_auth", auth: "api_key", tools: pluginTools("amap_query"),
    config_schema: [{ name: "api_key", label: "API Key", type: "password", secret: true, required: true }] }),
  connector("google-calendar", "Google Calendar", "calendar", "查看日程空档与安排面试。"),
  connector("outlook", "Outlook", "email", "接入 Microsoft 365 邮箱和日历。"),
  connector("gmail", "Gmail", "email", "接入 Google 邮箱。"),
  plugin({ id: "web-channel", name: "网页会话", category: "channel", description: "接收和发送网页控制台的骑手会话消息。" }),
  connector("feishu", "飞书", "channel", "接入飞书消息渠道。", "api_key", [
    { name: "app_id", label: "App ID", type: "string", required: true },
    { name: "app_secret", label: "App Secret", type: "password", secret: true, required: true },
  ]),
  connector("wecom", "企业微信", "channel", "接入企业微信消息渠道。", "api_key", [
    { name: "corp_id", label: "企业 ID", type: "string", required: true },
    { name: "secret", label: "应用 Secret", type: "password", secret: true, required: true },
    { name: "agent_id", label: "应用 Agent ID", type: "string", required: true },
  ]),
  connector("qq-channel", "QQ", "channel", "QQ 消息渠道。开发中。", "none"),
  connector("wechat-channel", "微信", "channel", "微信消息渠道。开发中。", "none"),
  plugin({
    id: "mcp-roster",
    name: "站点排班 MCP",
    kind: "mcp",
    category: "mcp",
    description: "MCP 工具服务器",
    config: { transport: "http", url: "https://roster.internal.example/mcp", env: null },
    tools: pluginTools("mcp_mcp-roster__query_shifts"),
  }),
];

const mockChannelDrivers: ChannelDriver[] = [
  {
    id: "web-channel", channel_type: "web", name: "网页会话", icon: "", version: "1.0",
    description: "内置网页控制台会话通道。", auth: "none", config_schema: [],
    capabilities: { text: true, file: true, image: true, location: true, webhook: false, long_connection: false, qr_login: false, group_chat: false },
    implemented: true, builtin: true, account_count: 1,
  },
  {
    id: "feishu", channel_type: "feishu", name: "飞书", icon: "", version: "1.0",
    description: "飞书消息渠道（支持多应用账号独立登录）。", auth: "api_key",
    config_schema: [
      { name: "connection_mode", label: "接入方式", type: "string", required: false, options: ["websocket", "webhook", "lark_cli"] },
      { name: "app_id", label: "App ID（WebSocket / Webhook 模式必填）", type: "string", required: false },
      { name: "app_secret", label: "App Secret（WebSocket / Webhook 模式必填）", type: "password", secret: true, required: false },
      { name: "cli_profile", label: "lark-cli Profile", type: "string", required: false },
      { name: "cli_bin", label: "lark-cli 路径（留空默认 PATH 中的 lark-cli）", type: "string", required: false },
      { name: "domain", label: "服务区域", type: "string", required: false, options: ["feishu", "lark"] },
      { name: "encrypt_key", label: "Encrypt Key（Webhook 加密密钥）", type: "password", secret: true, required: false },
      { name: "verification_token", label: "Verification Token（Webhook 校验令牌）", type: "password", secret: true, required: false },
    ],
    capabilities: { text: true, file: true, image: true, location: true, webhook: true, long_connection: true, qr_login: false, group_chat: true },
    implemented: true, builtin: false, account_count: 0,
    lark_cli: { available: true, error: null, profiles: [
      { name: "飞书bot", app_id: "cli_mock_external", brand: "feishu", active: true, in_use: "external", bound_account: null },
      { name: "pca-feishu-bot", app_id: "cli_mock_pca", brand: "feishu", active: false, in_use: null, bound_account: null },
    ] },
  },
  {
    id: "dingtalk", channel_type: "dingtalk", name: "钉钉", icon: "", version: "1.0",
    description: "钉钉机器人渠道（支持多应用账号独立连接）。", auth: "api_key",
    config_schema: [
      { name: "client_id", label: "Client ID (AppKey)", type: "string", required: true },
      { name: "client_secret", label: "Client Secret (AppSecret)", type: "password", secret: true, required: true },
    ],
    capabilities: { text: true, file: true, image: true, location: true, webhook: true, long_connection: true, qr_login: false, group_chat: true },
    implemented: true, builtin: false, account_count: 0,
  },
  {
    id: "wecom", channel_type: "wecom", name: "企业微信", icon: "", version: "1.0",
    description: "企业微信消息渠道。开发中。", auth: "api_key", config_schema: [],
    capabilities: { text: true, file: false, image: false, location: false, webhook: false, long_connection: false, qr_login: false, group_chat: false },
    implemented: false, builtin: false, account_count: 0,
  },
];

const mockChannelAccounts: ChannelAccount[] = [
  {
    id: "web", driver: "web-channel", driver_name: "网页会话", channel_type: "web", icon: "",
    name: "网页会话", enabled: true, builtin: true,
    status: "connected", login_state: { status: "connected", updated_at: T }, error: null,
    auth: "none", config_schema: [], config: {},
    capabilities: mockChannelDrivers[0].capabilities, webhook_path: null,
  },
];

const mockIdentities: ChannelIdentity[] = [];

/** 飞书扫码创建：按账号计数轮询次数，第 3 次后视为创建完成 */
const mockFeishuPolls = new Map<string, number>();
const mockFeishuQr = (acc: ChannelAccount) => {
  const url = "https://open.feishu.cn/page/cli?user_code=MOCK-1234";
  return { stage: "qr_ready", status: acc.status, qr_payload: url, open_url: url };
};
const mockChannelMissing = (acc: ChannelAccount) => {
  if (acc.driver !== "feishu") return acc.config_schema.some((f) => f.required && !acc.config[f.name]);
  if (acc.config.connection_mode === "lark_cli") return !acc.config.cli_profile || (acc.config.cli_profile_owned === true && !acc.config.cli_app_id);
  return !acc.config.app_id || !acc.config.app_secret;
};
const mockLarkCli = (drv: ChannelDriver) => drv.lark_cli && {
  ...drv.lark_cli,
  profiles: drv.lark_cli.profiles.map((p) => {
    const bound = mockChannelAccounts.find((a) => a.driver === "feishu" && a.config.connection_mode === "lark_cli" && a.config.cli_profile === p.name);
    return bound ? { ...p, in_use: "account" as const, bound_account: { id: bound.id, name: bound.name } } : p;
  }),
};

const files = [
  { path: "docs/岗位介绍.pdf", name: "岗位介绍.pdf", size: 238_112 },
  { path: "docs/健康证办理指南.png", name: "健康证办理指南.png", size: 512_004 },
  { path: "docs/入职须知.docx", name: "入职须知.docx", size: 48_220 },
];

const models: ModelService[] = [
  { id: "local", label: "招聘模型", kind: "local", base_url: "http://localhost:8080/v1", model: "Qwen3-8B", supports_lora: true, loras: [{ name: "rider-v1", label: "骑手招聘 v1" }], key_configured: false, key_source: "none" },
  { id: "cloud", label: "云端模型", kind: "remote", base_url: "https://api.example.com/v1", model: "qwen-plus", supports_lora: false, loras: [], key_configured: true, key_source: "env" },
];
const embeddingBase = { key_configured: false, key_source: "none" as const, api_key_env: null, active: false, usable: true, available: true, virtual: false, enabled: true };
const embeddings: EmbeddingService[] = [
  { ...embeddingBase, id: "bge-local", label: "本地 bge-small-zh", kind: "local", backend: "fastembed", base_url: "", model: "BAAI/bge-small-zh-v1.5", dimensions: 512, active: true },
  { ...embeddingBase, id: "siliconflow", label: "SiliconFlow bge-m3", kind: "remote", backend: "openai", base_url: "https://api.siliconflow.cn/v1", model: "BAAI/bge-m3", dimensions: 1024, key_configured: true, key_source: "secrets" },
  { ...embeddingBase, id: "openai", label: "OpenAI text-embedding-3-small", kind: "remote", backend: "openai", base_url: "https://api.openai.com/v1", model: "text-embedding-3-small", dimensions: null, usable: true, available: true, enabled: false },
];
const agents: Agent[] = [
  { id: "recruiter", name: "招聘接待", persona_id: "recruiter", persona_version: "v0", persona_name: "招聘接待", avatar: "招", enabled: true, default: true, description: "解答入职问题，推荐附近在招岗位。", channels: ["web"], model: { provider: "local", model: "Qwen3-8B", lora: "rider-v1", temperature: 0.4, embedding: null }, tools: tools.map((t) => t.function.name), skills: ["interview-booking", "vehicle-deposit"], conversations: 0, persona: "你是骑手招聘顾问。先询问常驻区县，再推荐合适的岗位。", playbook: "## 转人工\n\n- 合同、预支工资等问题交给站点负责人。\n- 确认骑手同意后，再提供面试安排。" },
  { id: "followup", name: "面试跟进", persona_id: "followup", persona_version: "v0", persona_name: "面试跟进", avatar: "面", enabled: true, default: false, description: "协助确认面试时间和地点。", channels: [], model: { provider: "cloud", model: "qwen-plus", lora: null, temperature: 0.4 }, tools: ["get_rider_profile", "update_rider_profile", "send_message"], skills: ["interview-booking"], conversations: 0, persona: "协助已经预约面试的骑手。", playbook: "" },
  { id: "trial", name: "岗前答疑", persona_id: "trial", persona_version: "v0", persona_name: "岗前答疑", avatar: "岗", enabled: false, default: false, description: "回答健康证和装备相关问题。", channels: [], model: { provider: "local", model: "Qwen3-8B", lora: null, temperature: 0.4 }, tools: ["search_wiki"], skills: null, conversations: 0, persona: "", playbook: "" },
];
type MockPersona = { name: string; description: string; versions: Record<string, { persona: string; playbook: string; model?: Agent["model"] }> };
const personas = new Map<string, MockPersona>(agents.map((a) => [a.id, { name: a.name, description: "", versions: { v0: { persona: a.persona, playbook: a.playbook } } }]));
const personaVersions = (p: MockPersona) => Object.keys(p.versions).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
const withPersona = (a: Agent, requested?: string): Agent => {
  const p = personas.get(a.persona_id ?? a.id)!;
  const active_version = a.persona_version ?? "v0";
  const version = requested || active_version, entry = p.versions[version];
  if (!entry) throw new ApiError(422, "版本不存在");
  return { ...a, ...entry, active_version, version, versions: personaVersions(p),
    model: entry.model ?? a.model, active_model: p.versions[active_version].model ?? a.model, persona_name: p.name };
};
const assignments = new Map([["c002", "followup"], ["c004", "followup"]]);
const defaultAgent = () => agents.find((a) => a.default)!;
const assigned = (id: string) => assignments.get(id) ?? defaultAgent().id;
const withCount = (agent: Agent) => ({ ...agent, conversations: [...contacts.keys()].filter((id) => assigned(id) === agent.id).length });

function contactOut(id: string): Contact {
  const c = contacts.get(id);
  if (!c) throw new ApiError(404, "联系人不存在");
  return {
    id,
    meta: c.meta,
    body: c.body,
    schema: effectiveSchema(),
    conversation: { contact_id: id, agent_id: assigned(id), channel: c.meta.channel, status: c.status, unread: c.unread, updated_at: c.updated_at },
    handoffs: c.handoffs,
    active_draft: activeMockDraft(id),
    started_at: messages.find((m) => m.contact_id === id)?.created_at ?? null,
    last_ai: [...messages].reverse().find((m) => m.contact_id === id && m.role === "agent")?.meta ?? null,
  };
}

function push(m: Omit<Message, "id" | "created_at">) {
  const full: Message = { ...m, id: mid++, created_at: now() };
  messages.push(full);
  const c = contacts.get(m.contact_id);
  if (c) {
    if (m.kind !== "event") c.updated_at = full.created_at;
    if (m.role === "customer") c.unread++;
  }
  emit({ type: "message", message: full, unread: c?.unread });
  return full;
}

function createMockDraft(
  cid: string,
  text = TEXT.draft,
  opts: Partial<Pick<ActiveDraft, "parent_draft_id" | "root_draft_id" | "attempt" | "lineage_reasons" | "pending_actions" | "tool_trace">> = {},
): ActiveDraft {
  for (const d of mockDrafts.values()) {
    if (d.contact_id === cid && !d.consumed && d.status === "open") {
      d.consumed = true;
      d.status = "superseded";
    }
  }
  const draftId = `d-${crypto.randomUUID().slice(0, 8)}`;
  const ts = now();
  const bubbles = text.split("<sep>").map((s) => s.trim()).filter(Boolean);
  const entry: ActiveDraft & { consumed: boolean } = {
    id: draftId,
    contact_id: cid,
    text: bubbles.join("<sep>"),
    bubbles,
    tool_trace: opts.tool_trace ?? [
      TEXT.tool,
    ],
    pending_actions: opts.pending_actions ?? [],
    turn_id: `turn-${draftId}`,
    parent_draft_id: opts.parent_draft_id ?? null,
    root_draft_id: opts.root_draft_id ?? draftId,
    attempt: opts.attempt ?? 1,
    lineage_reasons: opts.lineage_reasons ?? [],
    status: "open",
    last_customer_id: messages.filter((x) => x.contact_id === cid && x.role === "customer").slice(-1)[0]?.id ?? null,
    stale: false,
    meta: { agent_id: assigned(cid), persona_id: assigned(cid), persona_version: "v0", model: "Qwen3-8B" },
    created_at: ts,
    updated_at: ts,
    consumed: false,
  };
  mockDrafts.set(draftId, entry);
  const { consumed: _c, ...pub } = entry;
  emit({ type: "draft", contact_id: cid, draft: structuredClone(pub) });
  return structuredClone(pub);
}

function aiReply(cid: string, delay = 900) {
  const initial = contacts.get(cid);
  if (!initial || (initial.status !== "bot" && initial.status !== "draft")) return;
  emit({ type: "agent_turn", contact_id: cid, active: true });
  setTimeout(() => {
    const c = contacts.get(cid);
    if (!c) {
      emit({ type: "agent_turn", contact_id: cid, active: false });
      return;
    }
    if (c.status === "draft") {
      createMockDraft(cid, TEXT.draftReply);
      emit({ type: "agent_turn", contact_id: cid, active: false });
      return;
    }
    if (c.status !== "bot") {
      emit({ type: "agent_turn", contact_id: cid, active: false });
      return;
    }
    push({ contact_id: cid, role: "agent", kind: "text", text: TEXT.reply, meta: {} });
    emit({ type: "agent_turn", contact_id: cid, active: false });
  }, delay);
}

function nearby(city?: string) {
  return jobs
    .filter((j) => j.status === "open" && (!city || j.city === city))
    .filter((j) => j.remaining === null || j.remaining > 0)
    .map((j, i) => ({ id: j.id, title: j.title, company: j.company, city: j.city, district: j.district, salary: j.salary, remaining: j.remaining, quota: j.remaining === null ? "名额待确认，推荐前需和站点核实" : null, address: j.address, distance_km: +(1.2 + i * 1.7).toFixed(1) as number | undefined }))
    .slice(0, 5);
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 提议

const proposalSettings = { provider: null as string | null, model: null as string | null, temperature: 0.2 };
const proposalSettingsOut = () => {
  const target = models.find((m) => m.id === proposalSettings.provider) ?? models.find((m) => m.enabled !== false);
  return { ...proposalSettings, effective: { provider: target?.id ?? null, model: proposalSettings.model || target?.model || null, usable: !!target } };
};
const zeroCounts = () => ({ total: 0, attributed: 0, unattributable: 0, covered: 0, clues: 0, expired: 0, proposals: 0, feedback_proposals: 0, example_proposals: 0, boss_alerts: 0 });
const proposalRuns: ProposalRun[] = [];
const proposalItems = new Map<number, ProposalRunItem[]>();
const proposalProposals: Proposal[] = [];
const customerOutcomes = new Map<string,BossFeed["customers"][number]>();
function recordOutcome(contact_id: string, outcome: BossFeed["customers"][number]["outcome"]) {
  customerOutcomes.set(contact_id,{contact_id,outcome,handled_at:now()});
}
function needsAttention(id: string) {
  const c = contacts.get(id);
  return !!c && (c.status === "human" || c.handoffs.length > 0 || !!activeMockDraft(id));
}
let proposalRunId = 1;
let proposalPropId = 1;
let proposalGeneration = 0;

type PropSeed = Pick<Proposal, "category" | "target" | "title" | "rationale"> & Partial<Proposal>;
function addProposal(runId: number, personaId: string, seed: PropSeed): Proposal {
  const prop: Proposal = {
    id: proposalPropId++, run_id: runId, persona_id: personaId, persona_version: "v0", scope: "persona", target_ref: null, base_sha: null,
    before_text: null, after_text: null, payload: {}, applied_patch: null, signature: `sig-${proposalPropId}`, sensitive: false,
    source_annotation_ids: [], status: "open", decided_at: null, decision_note: null, applied_ref: null, reverted_at: null,
    revert_note: null, boss_notified: false, boss_ack_at: null, created_at: now(), ...seed,
  };
  prop.scope = proposalKind(prop.target) === "style" ? "persona" : "company";
  proposalProposals.push(prop);
  return prop;
}
const attr = (fields: Partial<NonNullable<ProposalRunItem["attribution"]>>): NonNullable<ProposalRunItem["attribution"]> => ({
  verdict: "attributed", target: null, reason_code: null, confidence: 0.8, observed_error: "", evidence: [], gate_failed: null, gate_note: null,
  sensitive: false, data_source_issue: false, explicit: false, payload: {}, ...fields,
});

function seed提议() {
  const pid = "recruiter";
  const v0 = personas.get(pid)!.versions.v0;
  const styleLine = "- 每次回复不超过 3 句，先答骑手的问题，再追问一项信息。";
  v0.persona = `${v0.persona}\n\n${styleLine}`;
  const run: ProposalRun = {
    id: proposalRunId++, persona_id: pid, base_version: "v0", status: "done", trigger: "manual", annotation_ids: [101, 102, 103, 104, 105, 106],
    counts: { total: 6, attributed: 4, unattributable: 1, covered: 1, clues: 0, expired: 0, proposals: 6, feedback_proposals: 4, example_proposals: 2, boss_alerts: 2 },
    provider: "cloud", model: "qwen-plus", error: null, started_at: T - 3600 * 5, finished_at: T - 3600 * 5 + 42,
  };
  proposalRuns.push(run);
  const style = addProposal(run.id, pid, {
    category: "feedback", target: "persona_style", target_ref: "v0/persona.md", title: "回复控制在 3 句以内",
    rationale: "多条标注都把一大段介绍改成了先回答、再追问一项的短回复。", after_text: styleLine, source_annotation_ids: [101, 102],
    status: "accepted", decided_at: T - 3600 * 4, applied_ref: "v0/persona.md", applied_patch: { field: "persona", inserted: styleLine }, created_at: run.finished_at!,
  });
  const rule = addProposal(run.id, pid, {
    category: "feedback", target: "playbook_rule", target_ref: "v0/playbook.md", title: "推荐岗位前先查名额",
    rationale: "AI 直接推荐了已满员的滨江站点，改写先调用 check_job_available 再推荐。",
    after_text: "- 遇到「骑手询问某站点是否在招」：先调用 check_job_available 核实剩余名额，再推荐。", source_annotation_ids: [103], created_at: run.finished_at!,
  });
  const skill = addProposal(run.id, pid, {
    category: "feedback", target: "skill_sop", target_ref: "skills/interview-booking/SKILL.md", title: "预约面试时提醒带身份证原件",
    rationale: "改写在确认到站时间后补了一句携带证件提醒。",
    before_text: "5. **行前提醒**：提醒携带身份证原件，说明全程不收押金或报名费。",
    after_text: "5. **行前提醒**：提醒携带身份证原件与健康证，说明全程不收押金或报名费。", source_annotation_ids: [104], created_at: run.finished_at!,
  });
  const dataIssue = addProposal(run.id, pid, {
    category: "feedback", target: "wiki_fact", target_ref: "tool:check_job_available", title: "滨江长河站名额与工具返回不一致",
    rationale: "工具返回仍有 2 个名额，人工批注说明该站已暂停招聘。需排查数据源。",
    before_text: "滨江 站点骑手 · 剩余 2", after_text: "滨江 站点骑手 · 已暂停招聘",
    payload: { data_source_issue: true, tool_name: "check_job_available" }, source_annotation_ids: [105], boss_notified: true, applied_ref: null, created_at: run.finished_at!,
  });
  const fact = addProposal(run.id, pid, {
    category: "feedback", target: "wiki_fact", target_ref: "wiki/general/faq.md", title: "租车押金金额需更正",
    rationale: "AI 引用的租车押金为 300 元，人工改写为 500 元，与站点最新政策一致。",
    before_text: "租车押金 300 元，退车时全额退还。", after_text: "租车押金 500 元，退车时全额退还。", sensitive: true,
    payload: { wiki_path: "general/faq.md" }, source_annotation_ids: [106], boss_notified: true, created_at: run.finished_at!,
  });
  const ex1 = addProposal(run.id, pid, {
    category: "example", target: "example", target_ref: "examples.jsonl", title: "新增示范样本：有车还用租吗",
    rationale: "优质人工改写示范（情境：骑手自带电动车）", before_text: "您好！我们站点提供电动车租赁服务，每月 300 元，押金另计，欢迎您来咨询～",
    after_text: "自己的车可以直接用，不用租。<sep>记得带上行驶证，到站登记一下就行。",
    payload: { situation: "骑手自带电动车", example: { messages: [{ role: "user", content: "我自己有电动车，还要租吗" }] } }, source_annotation_ids: [102], created_at: run.finished_at!,
  });
  const ex2 = addProposal(run.id, pid, {
    category: "example", target: "example", target_ref: "examples.jsonl", title: "新增示范样本：学生能跑晚班吗",
    rationale: "优质人工改写示范（情境：学生兼职晚班）", before_text: "可以的，我们有很多兼职岗位，您可以看看哪个适合您。",
    after_text: "可以，西湖区有 18:00–22:00 的兼职晚班，按单结算。<sep>您平时住哪一带？我帮您找最近的站点。",
    payload: { situation: "学生兼职晚班", example: { messages: [{ role: "user", content: "我是学生，晚上能跑吗" }] } }, source_annotation_ids: [101],
    status: "accepted", decided_at: T - 3600 * 4, applied_ref: "v0/examples.jsonl#ex-3f9a1c", created_at: run.finished_at!,
  });
  proposalItems.set(run.id, [
    { annotation_id: 101, contact_id: "h-7a1c", contact_hash: "h-7a1c", source: "selection", rejected: "可以的，我们有很多兼职岗位，您可以看看哪个适合您。西湖区、拱墅区都有，时间也比较灵活，具体可以到站点了解。", chosen: "可以，西湖区有 18:00–22:00 的兼职晚班，按单结算。<sep>您平时住哪一带？", comment: "太长，先答再问", edit_ratio: 0.62, proposal_status: "proposed",
      attribution: attr({ target: "persona_style", confidence: 0.86, observed_error: "一次回复堆叠多条信息，没有先直接回答。", evidence: [{ from: "rejected", quote: "具体可以到站点了解" }, { from: "comment", quote: "太长，先答再问" }], payload: { habit: "先答再问，控制在 3 句以内" } }), proposal_ids: [style.id, ex2.id] },
    { annotation_id: 102, contact_id: "h-0b42", contact_hash: "h-0b42", source: "draft_edit", rejected: "您好！我们站点提供电动车租赁服务，每月 300 元，押金另计，欢迎您来咨询～", chosen: "自己的车可以直接用，不用租。<sep>记得带上行驶证。", comment: "", edit_ratio: 0.71, proposal_status: "proposed",
      attribution: attr({ target: "persona_style", confidence: 0.74, observed_error: "没有回应骑手已有车的前提。", evidence: [{ from: "chosen", quote: "自己的车可以直接用" }] }), proposal_ids: [style.id, ex1.id] },
    { annotation_id: 103, contact_id: "h-9c13", contact_hash: "h-9c13", source: "message", rejected: "滨江长河站正在招人，您可以直接过去面试。", chosen: "我先帮您查一下滨江的名额。", comment: "没查名额就推荐", edit_ratio: 0.8, proposal_status: "proposed",
      attribution: attr({ target: "playbook_rule", confidence: 0.91, observed_error: "推荐站点前未核实剩余名额。", evidence: [{ from: "comment", quote: "没查名额就推荐" }], explicit: true, payload: { situation: "骑手询问某站点是否在招", action: "先查名额再推荐" } }), proposal_ids: [rule.id] },
    { annotation_id: 104, contact_id: "h-2e77", contact_hash: "h-2e77", source: "selection", rejected: "好的，周六下午 2 点见。", chosen: "好的，周六下午 2 点见，记得带身份证和健康证。", comment: "", edit_ratio: 0.35, proposal_status: "proposed",
      attribution: attr({ target: "skill_sop", confidence: 0.68, observed_error: "确认面试后缺少证件提醒。", evidence: [{ from: "chosen", quote: "记得带身份证和健康证" }], payload: { skill_id: "interview-booking" } }), proposal_ids: [skill.id] },
    { annotation_id: 105, contact_id: "h-5d08", contact_hash: "h-5d08", source: "message", rejected: "滨江站点还剩 2 个名额，可以报名。", chosen: null, comment: "这个站已经暂停招聘了，工具数据不对", edit_ratio: 0, proposal_status: "proposed",
      attribution: attr({ target: "wiki_fact", confidence: 0.83, observed_error: "工具返回的名额与站点实际不符。", evidence: [{ from: "comment", quote: "工具数据不对" }], data_source_issue: true, gate_note: "G8：疑似数据源异常，转人工排查", payload: { tool_name: "check_job_available" } }), proposal_ids: [dataIssue.id] },
    { annotation_id: 106, contact_id: "h-6f21", contact_hash: "h-6f21", source: "selection", rejected: "租车押金 300 元，退车全额退还。", chosen: "租车押金 500 元，退车全额退还。", comment: "押金涨了", edit_ratio: 0.12, proposal_status: "proposed",
      attribution: attr({ target: "wiki_fact", confidence: 0.77, observed_error: "引用的押金金额已过期。", evidence: [{ from: "rejected", quote: "300 元" }, { from: "chosen", quote: "500 元" }], sensitive: true, payload: { wiki_path: "general/faq.md" } }), proposal_ids: [fact.id] },
    { annotation_id: 107, contact_id: "h-1a90", contact_hash: "h-1a90", source: "selection", rejected: "您好呀～", chosen: "您好～", comment: "", edit_ratio: 0.05, proposal_status: "unattributable",
      attribution: attr({ verdict: "unattributable", reason_code: "style_nuance", confidence: null, observed_error: "" }), proposal_ids: [] },
    { annotation_id: 108, contact_id: "h-3b55", contact_hash: "h-3b55", source: "message", rejected: "这个岗位不收押金。", chosen: "这个岗位不收押金，装备站点免费配发。", comment: "", edit_ratio: 0.3, proposal_status: "covered",
      attribution: attr({ target: "playbook_rule", confidence: 0.7, observed_error: "未说明装备配发。", gate_note: "已有同情境规则", evidence: [{ from: "chosen", quote: "装备站点免费配发" }] }), proposal_ids: [] },
  ]);
}
seed提议();

// 公司级提议：跨人格聚类出的知识库口径与技能 SOP，在知识库 / 技能页的待审队列中审阅
function seedCompanyProposals() {
  const run = proposalRuns[0];
  const at = run.finished_at! + 60;
  const ev = (contact_id: string, persona_id: string, quote: string, ago: number) => ({ contact_id, persona_id, quote, observed_at: T - ago, message_id: null });
  const company = (seed: Omit<PropSeed, "category">) => addProposal(run.id, run.persona_id, { scope: "company", category: "feedback", created_at: at, ...seed });
  company({
    target: "wiki_fact", target_ref: "wiki/general/faq.md", title: "租车押金口径冲突",
    rationale: "知识库写「均不收押金」，近两周三位骑手被告知站点租车需交 500 元押金。",
    before_text: "合作站点**均不收押金**，租车押金另计。", after_text: "合作站点不收入职押金；站点租车需交 500 元车辆押金，退车全额退还。",
    payload: { action: "conflict", wiki_path: "general/faq.md", stale_quote: "合作站点**均不收押金**，租车押金另计。" },
    flags: ["conflict"], boss_notified: true, source_persona_ids: ["recruiter", "trial"],
    evidence: [ev("c002", "recruiter", "租车的话押金 500，退车的时候全退给你", 86400 * 2), ev("c004", "trial", "站点电动车押金是 500 元", 86400 * 5), ev("c001", "recruiter", "押金 500 退车退", 86400 * 9)],
  });
  company({
    target: "wiki_fact", title: "站长口头承诺小李首月保底 6000", rationale: "仅对单个骑手的口头承诺，不应写成通用口径。",
    after_text: "首月保底 6000 元（站长口头承诺，仅限该骑手）", payload: { action: "commitment", claim: "首月保底 6000 元" },
    flags: ["commitment", "single_source"], sensitive: true, boss_notified: true, source_persona_ids: ["recruiter"],
    evidence: [ev("c003", "recruiter", "站长说了，你第一个月保底给你 6000", 86400)],
  });
  company({
    target: "wiki_fact", target_ref: "wiki/general/health-cert.md", title: "健康证体检费用更新为 60 元",
    rationale: "多位骑手反馈区疾控体检费已上调。", before_text: "2. 体检约 50 元", after_text: "2. 体检约 60 元",
    payload: { action: "replace", wiki_path: "general/health-cert.md" }, source_persona_ids: ["recruiter", "trial"],
    evidence: [ev("c005", "trial", "体检交了 60 块", 86400 * 3), ev("c006", "recruiter", "现在体检要 60 元了", 86400 * 4)],
  });
  company({
    target: "wiki_fact", title: "新增：意外险理赔流程", rationale: "骑手多次询问出险后怎么报，知识库没有说明。",
    after_text: "出险后 24 小时内联系站长报案，保留医院票据与事故照片，理赔款 15 个工作日内到账。",
    payload: { action: "create_doc", wiki_path: "general/insurance-claim.md" }, flags: ["historical"], source_persona_ids: ["recruiter"],
    evidence: [ev("c001", "recruiter", "出了事先给站长打电话报案，票据都留着", 86400 * 70), ev("c007", "recruiter", "理赔大概半个多月到账", 86400 * 75)],
  });
  company({
    target: "skill_sop", target_ref: "skills/interview-booking/SKILL.md", title: "预约面试后发送到站路线",
    rationale: "人工在登记面试后都会补发站点定位和到站路线。",
    before_text: "3. **发送站点定位**：确定具体岗位后，调用 `send_map_location` 发送站点地图卡片。",
    after_text: "3. **发送站点定位**：登记面试后调用 `send_map_location` 发送站点地图卡片，并说明最近的公交或地铁站。",
    payload: { action: "update", skill_id: "interview-booking", tools: ["schedule_interview", "send_map_location"] }, source_persona_ids: ["recruiter"],
    evidence: [ev("c002", "recruiter", "定位发你了，坐 4 号线到近江站出来走 5 分钟", 86400 * 2)],
  });
  company({
    target: "skill_sop", target_ref: "skills/night-shift-faq/SKILL.md", title: "新建技能：晚班兼职答疑",
    rationale: "学生骑手集中询问晚班时段与结算方式，目前没有对应流程。",
    after_text: "# 晚班兼职答疑\n\n1. **确认可用时段**：问清骑手每周可跑的晚上时段。\n2. **查询晚班岗位**：调用 `check_job_available`（`shift=\"晚班\"`）。\n3. **说明结算**：按单结算，次周一统一发放。",
    payload: { action: "create", skill_id: "night-shift-faq", name: "晚班兼职答疑", description: "骑手询问晚班、兼职时段或学生兼职时使用", tools: ["check_job_available", "search_wiki"] },
    source_persona_ids: ["recruiter", "trial"],
    evidence: [ev("c004", "trial", "我是学生，晚上 7 点以后能跑吗", 86400), ev("c006", "recruiter", "晚班钱怎么结", 86400 * 2)],
  });
}
seedCompanyProposals();

const proposalBusy = (pid: string) => proposalRuns.some((r) => r.persona_id === pid && ["queued", "attributing", "merging"].includes(r.status));
const emitProposal = (r: ProposalRun, proposal_id?: number) => emit({ type: "proposal", persona_id: r.persona_id, run_id: r.id, status: r.status, ...(proposal_id ? { proposal_id } : {}) });

function startMockProposals(pid: string, version: string) {
  if (!personas.has(pid)) throw new ApiError(404, `人格不存在：${pid}`);
  if (!personas.get(pid)!.versions[version]) throw new ApiError(422, `人格版本不存在：${version}`);
  if (proposalBusy(pid)) throw new ApiError(409, "该人格正在生成提议，请等待本次完成");
  const pending = mockAnnotations.filter((a) => (a.persona_id ?? pid) === pid && a.proposal_status === "pending" && !a.deleted_at);
  const generation = proposalGeneration++;
  const run: ProposalRun = {
    id: proposalRunId++, persona_id: pid, base_version: version, status: "queued", trigger: "manual",
    annotation_ids: pending.map((a) => a.id), counts: zeroCounts(), provider: proposalSettingsOut().effective.provider,
    model: proposalSettingsOut().effective.model, error: null, started_at: now(), finished_at: null,
  };
  proposalRuns.push(run);
  const step = (status: ProposalRun["status"], ms: number, after?: () => void) => setTimeout(() => {
    run.status = status;
    after?.();
    emitProposal(run);
  }, ms);
  step("attributing", 700);
  step("merging", 1600);
  step(generation === 0 || pending.length ? "done" : "no_change", 2600, () => {
    run.finished_at = now();
    if (generation > 0 && !pending.length) return;
    const items: ProposalRunItem[] = pending.map((a) => {
      a.proposal_status = "unattributable";
      a.proposal_run_id = run.id;
      return { annotation_id: a.id, contact_id: `h-${a.contact_id}`, contact_hash: `h-${a.contact_id}`, source: a.source, rejected: a.sample.rejected,
        chosen: a.sample.chosen, comment: a.comment, edit_ratio: a.sample.edit_ratio, proposal_status: "unattributable",
        attribution: attr({ verdict: "unattributable", reason_code: "insufficient_evidence", confidence: null }), proposal_ids: [] };
    });
    const created: Proposal[] = [];
    if (generation === 0) {
      const id = 200 + run.id;
      created.push(addProposal(run.id, pid, {
        category: "feedback", target: "playbook_rule", target_ref: `${version}/playbook.md`, persona_version: version, title: "预支工资问题直接转人工",
        rationale: "AI 试图解释预支规则，改写直接安抚并转交站长。", after_text: "- 遇到「骑手询问预支工资」：不作承诺，安抚后调用 handoff_human（urgency=high）。",
        source_annotation_ids: [id],
      }));
      created.push(addProposal(run.id, pid, {
        category: "example", target: "example", target_ref: "examples.jsonl", persona_version: version, title: "新增示范样本：工资什么时候发",
        rationale: "优质人工改写示范（情境：询问发薪日）", before_text: "工资按照公司规定时间发放，具体请咨询站点。",
        after_text: "每月 15 日发上月工资，直接打到银行卡。<sep>之前被拖欠过很正常会担心，我们合作站点都是按时结算的。",
        payload: { situation: "询问发薪日", example: { messages: [{ role: "user", content: "工资什么时候发？" }] } }, source_annotation_ids: [id],
      }));
      items.push({ annotation_id: id, contact_id: "h-c003", contact_hash: "h-c003", source: "draft_edit", rejected: "工资按照公司规定时间发放，具体请咨询站点。",
        chosen: "每月 15 日发上月工资，直接打到银行卡。<sep>之前被拖欠过很正常会担心。", comment: "", edit_ratio: 0.74, proposal_status: "proposed",
        attribution: attr({ target: "playbook_rule", confidence: 0.82, observed_error: "回答空泛，没有给出发薪日。", evidence: [{ from: "rejected", quote: "具体请咨询站点" }, { from: "chosen", quote: "每月 15 日发上月工资" }], payload: { situation: "骑手询问预支工资", action: "安抚并转人工" } }),
        proposal_ids: created.map((p) => p.id) });
    }
    proposalItems.set(run.id, items);
    run.annotation_ids = items.map((i) => i.annotation_id);
    run.counts = { ...zeroCounts(), total: items.length, attributed: items.filter((i) => i.attribution?.verdict === "attributed").length,
      unattributable: items.filter((i) => i.proposal_status === "unattributable").length, proposals: created.length,
      feedback_proposals: created.filter((p) => p.category === "feedback").length, example_proposals: created.filter((p) => p.category === "example").length };
  });
  return run;
}

const FIELD_OF: Partial<Record<Proposal["target"], "persona" | "playbook">> = { persona_style: "persona", playbook_rule: "playbook" };
type Edits = { title?: string; after_text?: string; scope_note?: string };
type Resolution = "chat" | "scoped";
const staleMock = (prop: Proposal, reason: string): never => {
  prop.status = "stale";
  prop.decided_at = now();
  emit({ type: "proposal", persona_id: prop.persona_id, run_id: prop.run_id, status: "stale", proposal_id: prop.id });
  throw new ApiError(409, reason);
};
/** 公司级口径写入演示知识库，规则与后端 _apply_wiki_proposal 一致：冲突 / 承诺 / 数据源异常 / 未确认的敏感项转人工 */
function applyMockWiki(prop: Proposal, resolution?: Resolution): [string, Record<string, unknown>] {
  const pl = prop.payload;
  let action = typeof pl.action === "string" ? pl.action : "";
  let before = prop.before_text || String(pl.stale_quote ?? "");
  const scopeNote = String(pl.scope_note ?? "").trim();
  if (resolution === "chat") { before = String(pl.stale_quote ?? before); action = before ? "replace" : "append"; }
  else if (resolution === "scoped") {
    if (!scopeNote) throw new ApiError(422, "限定范围的事实需要 scope_note");
    action = "append";
  }
  if (pl.data_source_issue || action === "conflict" || action === "commitment" || (prop.sensitive && !scopeNote && !resolution)) return ["manual", { manual: true }];
  action ||= "replace";
  const path = String(pl.wiki_path || `general/learned/fact-p${prop.id}.md`);
  const after = `${(prop.after_text ?? "").trimEnd()}${scopeNote ? `\n适用范围：${scopeNote}` : ""}`;
  if (!after.trim()) throw new ApiError(422, "Wiki 提议需要有效操作和正文");
  const doc = wiki.find((w) => w.path === path);
  if (action === "create_doc") {
    if (doc) staleMock(prop, `Wiki 文档 ${path} 已存在`);
    wiki.push({ path, title: prop.title.replace(/^新增：/, ""), category: path.split("/")[0] || "general", body: `# ${prop.title.replace(/^新增：/, "")}\n\n${after}` });
    return [`wiki/${path}`, { wiki_path: path, created: true }];
  }
  if (!doc) return staleMock(prop, `Wiki 文档 ${path} 不存在`);
  const prev = doc.body;
  if (action === "replace") {
    if (!before || !doc.body.includes(before)) staleMock(prop, `Wiki 文档 ${path} 中无法匹配待替换片段`);
    doc.body = doc.body.replace(before, after);
  } else doc.body = `${doc.body.trimEnd()}\n\n${after}`;
  return [`wiki/${path}`, { wiki_path: path, prev_body: prev }];
}
function applyMockSkill(prop: Proposal): [string, Record<string, unknown>] {
  const pl = prop.payload;
  const sid = String(pl.skill_id || prop.target_ref?.split("/")[1] || "");
  const skill = skills.find((s) => s.id === sid);
  if (pl.action === "create") {
    if (skill) staleMock(prop, `技能 ${sid} 已存在，该新建提议已过期`);
    skills.push({ id: sid, name: String(pl.name || sid), description: String(pl.description ?? ""), enabled: true,
      tools: Array.isArray(pl.tools) ? pl.tools.map(String) : [], body: String(pl.body ?? prop.after_text ?? "") });
  } else {
    if (!skill) return staleMock(prop, `技能 ${sid} 不存在，该提议已过期`);
    const prev = skill.body;
    skill.body = prop.before_text && skill.body.includes(prop.before_text) ? skill.body.replace(prop.before_text, prop.after_text ?? "") : prop.after_text ?? skill.body;
    emit({ type: "skill", skill_id: sid });
    return [`skills/${sid}/SKILL.md`, { skill_id: sid, prev_body: prev }];
  }
  emit({ type: "skill", skill_id: sid });
  return [`skills/${sid}/SKILL.md`, { skill_id: sid, created: true }];
}
function revertMockCompany(prop: Proposal) {
  const patch = prop.applied_patch ?? {};
  if (patch.manual) return;
  if (prop.target === "wiki_fact") {
    const i = wiki.findIndex((w) => w.path === patch.wiki_path);
    if (i < 0) return;
    if (patch.created) wiki.splice(i, 1);
    else if (typeof patch.prev_body === "string") wiki[i].body = patch.prev_body;
  } else if (prop.target === "skill_sop") {
    const i = skills.findIndex((s) => s.id === patch.skill_id);
    if (i < 0) return;
    if (patch.created) skills.splice(i, 1);
    else if (typeof patch.prev_body === "string") skills[i].body = patch.prev_body;
    emit({ type: "skill", skill_id: String(patch.skill_id), ...(patch.created ? { deleted: true } : {}) });
  }
}
function applyMockProposal(prop: Proposal, resolution?: Resolution) {
  if (prop.scope === "company") {
    const [ref, patch] = prop.target === "skill_sop" ? applyMockSkill(prop) : applyMockWiki(prop, resolution);
    prop.applied_patch = patch;
    return ref;
  }
  const field = FIELD_OF[prop.target];
  if (!field) return prop.target === "example" ? `${prop.persona_version}/examples.jsonl#ex-${prop.id}` : prop.target === "wiki_fact" && prop.payload.data_source_issue ? "manual" : prop.target_ref ?? "manual";
  const text = personas.get(prop.persona_id)?.versions[prop.persona_version];
  if (!text) throw new ApiError(404, "人格版本不存在");
  const after = prop.after_text ?? "";
  if (prop.before_text) {
    if (!text[field].includes(prop.before_text)) {
      prop.status = "stale";
      prop.decided_at = now();
      emit({ type: "proposal", persona_id: prop.persona_id, run_id: prop.run_id, status: "stale", proposal_id: prop.id });
      throw new ApiError(409, "目标文件已被修改，提议已过期");
    }
    text[field] = text[field].replace(prop.before_text, after);
  } else text[field] = `${text[field].trimEnd()}\n\n${after}`;
  emit({ type: "agent", agent_id: prop.persona_id });
  emit({ type: "persona", persona_id: prop.persona_id });
  return `${prop.persona_version}/${field}.md`;
}
function revertMockProposal(prop: Proposal) {
  if (prop.scope === "company") return revertMockCompany(prop);
  const field = FIELD_OF[prop.target];
  if (!field) return;
  const text = personas.get(prop.persona_id)?.versions[prop.persona_version];
  const after = prop.after_text ?? "";
  if (!text || !text[field].includes(after)) throw new ApiError(409, `${prop.persona_version}/${field}.md 已被手工修改，无法自动撤回`);
  text[field] = prop.before_text ? text[field].replace(after, prop.before_text) : text[field].replace(`\n\n${after}`, "").replace(after, "");
  emit({ type: "agent", agent_id: prop.persona_id });
  emit({ type: "persona", persona_id: prop.persona_id });
}
function findProposal(id: number) {
  const prop = proposalProposals.find((p) => p.id === id);
  if (!prop) throw new ApiError(404, `提议不存在：${id}`);
  return prop;
}
function acceptMockProposal(prop: Proposal, note = "", edits?: Edits, resolution?: Resolution) {
  if (prop.status !== "open") throw new ApiError(409, `提议状态为 ${prop.status}，不能接受`);
  if (edits) {
    for (const [k, v] of Object.entries(edits)) if (typeof v !== "string") throw new ApiError(422, `编辑字段 ${k} 必须是字符串`);
    if (edits.title?.trim()) prop.title = edits.title.trim();
    if (edits.after_text !== undefined) prop.after_text = edits.after_text;
    if (edits.scope_note !== undefined) prop.payload = { ...prop.payload, scope_note: edits.scope_note };
  }
  prop.applied_ref = applyMockProposal(prop, resolution);
  prop.status = "accepted";
  prop.decided_at = now();
  prop.decision_note = note || null;
  emit({ type: "proposal", persona_id: prop.persona_id, run_id: prop.run_id, status: "accepted", proposal_id: prop.id });
  return structuredClone(prop);
}
const bossAlertOut = (p: Proposal) => ({
  id: p.id, proposal_id: p.id, run_id: p.run_id, persona_id: p.persona_id, persona_name: personas.get(p.persona_id)?.name ?? p.persona_id,
  persona_version: p.persona_version, scope: p.scope, target: p.target, target_ref: p.target_ref, title: p.title, rationale: p.rationale,
  data_source_issue: !!p.payload.data_source_issue, tool_name: (p.payload.tool_name as string | undefined) ?? null, sensitive: p.sensitive,
  flags: p.flags ?? [], payload: p.payload,
  before_text: p.before_text, after_text: p.after_text, status: p.status, boss_ack_at: p.boss_ack_at, source_annotation_ids: p.source_annotation_ids, created_at: p.created_at,
});

// ---------------------------------------------------------------- 历史导入
type MockImport = ImportBatch & { conversations: ImportConversation[] };
const importBatches: MockImport[] = [];
let importMsgId = 1;
const importScript: [ImportedMessage["role"], string][] = [
  ["human", "上午10:30-11点可以吗？"], ["customer", "那个车是免费的对吧不收钱"], ["human", "还是说下午？"], ["human", "对"],
  ["customer", "要准备什么材料吗"], ["human", "身份证就好了"],
];
function mockImportConversation(contactId: string, name: string, start: number, learned: boolean): ImportConversation {
  const messages: ImportedMessage[] = importScript.map(([role, text], i) => ({
    id: importMsgId++, contact_id: contactId, role, kind: "text", text, meta: {}, created_at: start + i * 40 + (i >= 4 ? 3600 : 0),
    learned: learned && role === "human" && i > 0, annotation_id: null, turn_last: false,
  }));
  if (learned) messages.forEach((m, i) => { if (m.learned && messages[i + 1]?.role !== "human") m.turn_last = true; });
  return { contact_id: contactId, display_name: name, message_count: messages.length, reply_count: 2, messages };
}
function mockImportBatch(pid: string, label: string, staff: string, files: string[], learned: boolean, created = now()): MockImport {
  const id = `imp-${crypto.randomUUID().slice(0, 8)}`;
  const conversations = files.map((f, i) => mockImportConversation(`${id}-c${i}`, f.replace(/\.(csv|jsonl|ndjson)$/i, ""), created - 86400 * 180 + i * 7200, learned));
  const reply = conversations.reduce((n, c) => n + c.reply_count, 0);
  return {
    id, persona_id: pid, label, staff_name: staff, file_names: files, conversation_count: conversations.length,
    message_count: conversations.reduce((n, c) => n + c.message_count, 0), reply_count: reply,
    pending_count: learned ? 0 : reply, proposed_count: learned ? reply - 1 : 0, processed_count: learned ? 1 : 0, running: false, created_at: created, conversations,
  };
}
{
  const pid = [...personas.keys()][0];
  if (pid) importBatches.push(mockImportBatch(pid, "微信导出 r001–r005", "小周", ["r001.csv", "r002.csv", "r003.csv", "r004.csv", "r005.csv"], true, T - 3600));
}
const importOut = ({ conversations: _c, ...b }: MockImport): ImportBatch => structuredClone(b);

function handleImports(method: string, p: string, body: any): unknown {
  const m = p.match(/^\/api\/personas\/([^/]+)\/imports(?:\/([^/]+))?$/);
  if (!m) return undefined;
  const pid = decodeURIComponent(m[1]);
  if (!personas.has(pid)) throw new ApiError(404, `人格不存在：${pid}`);
  const bid = m[2] ? decodeURIComponent(m[2]) : undefined;
  if (!bid) {
    if (method === "GET") return importBatches.filter((b) => b.persona_id === pid).sort((a, b) => b.created_at - a.created_at).map(importOut);
    if (method !== "POST") throw new ApiError(405, "不支持的方法");
    const files = body instanceof FormData ? (body.getAll("files") as File[]) : [];
    if (!files.length) throw new ApiError(422, "请选择至少一个聊天记录文件");
    const bad = files.find((f) => !/\.(csv|jsonl|ndjson)$/i.test(f.name));
    if (bad) throw new ApiError(422, `不支持的文件格式：${bad.name}（仅支持 CSV、JSONL）`);
    const names = files.map((f) => f.name);
    const label = String(body.get("label") ?? "").trim() || (names.length > 1 ? `${names[0]} 等 ${names.length} 个文件` : names[0]);
    const batch = mockImportBatch(pid, label, String(body.get("staff_name") ?? "").trim(), names, false);
    batch.running = true;
    importBatches.push(batch);
    const ping = () => emit({ type: "import_batch", persona_id: pid, batch_id: batch.id });
    setTimeout(() => {
      if (!importBatches.includes(batch)) return;
      batch.pending_count = 0;
      batch.proposed_count = Math.max(0, batch.reply_count - 1);
      batch.processed_count = batch.reply_count - batch.proposed_count;
      batch.running = false;
      batch.conversations.forEach((c) => c.messages.forEach((x, i, all) => {
        x.learned = x.role === "human" && i > 0;
        x.turn_last = x.learned && all[i + 1]?.role !== "human";
      }));
      ping();
    }, 2500);
    return importOut(batch);
  }
  const idx = importBatches.findIndex((b) => b.id === bid && b.persona_id === pid);
  if (idx < 0) throw new ApiError(404, `导入批次不存在：${bid}`);
  const batch = importBatches[idx];
  if (method === "GET") return structuredClone(batch);
  if (method === "DELETE") {
    importBatches.splice(idx, 1);
    emit({ type: "import_batch", persona_id: pid, batch_id: bid, deleted: true });
    return { ok: true, id: bid, deleted_conversations: batch.conversation_count, deleted_pending_annotations: batch.pending_count, kept_annotations: batch.proposed_count + batch.processed_count };
  }
  throw new ApiError(405, "不支持的方法");
}

async function handleProposals(method: string, p: string, q: URLSearchParams, body: any): Promise<unknown> {
  let m: RegExpMatchArray | null;
  if (p === "/api/proposals/settings") {
    if (method === "PUT") {
      if ("provider" in body) {
        const provider = body.provider ? String(body.provider) : null;
        if (provider && !models.some((x) => x.id === provider)) throw new ApiError(422, `模型服务不存在：${provider}`);
        proposalSettings.provider = provider;
      }
      if ("model" in body) proposalSettings.model = body.model ? String(body.model).trim() || null : null;
      if ("temperature" in body) {
        const t = body.temperature === null ? 0.2 : Number(body.temperature);
        if (!Number.isFinite(t) || t < 0 || t > 2) throw new ApiError(422, "采样温度需在 0–2 之间");
        proposalSettings.temperature = t;
      }
    }
    return proposalSettingsOut();
  }
  if ((m = p.match(/^\/api\/personas\/([^/]+)\/propose$/)) && method === "POST") {
    const pid = decodeURIComponent(m[1]);
    const run = startMockProposals(pid, body?.version || agents.find(a => a.persona_id === pid)?.persona_version || "v0");
    return structuredClone(run);
  }
  if (p === "/api/proposals/runs") {
    const pid = q.get("persona_id");
    return structuredClone(proposalRuns.filter((r) => !pid || r.persona_id === pid).sort((a, b) => b.id - a.id).slice(0, Number(q.get("limit") || 50)));
  }
  if ((m = p.match(/^\/api\/proposals\/runs\/(\d+)$/))) {
    const run = proposalRuns.find((r) => r.id === Number(m![1]));
    if (!run) throw new ApiError(404, "提议运行记录不存在");
    return structuredClone({ ...run, items: proposalItems.get(run.id) ?? [] });
  }
  if (p === "/api/proposals" && method === "GET") {
    const f = (k: string) => q.get(k);
    return structuredClone(proposalProposals.filter((x) => (!f("persona_id") || x.persona_id === f("persona_id")) && (!f("scope") || (x.scope ?? "persona") === f("scope"))
      && (!f("target") || x.target === f("target")) && (!f("category") || x.category === f("category"))
      && (!f("status") || x.status === f("status")) && (!f("run_id") || x.run_id === Number(f("run_id")))).sort((a, b) => b.id - a.id).slice(0, Number(f("limit") || 200)));
  }
  if ((m = p.match(/^\/api\/proposals\/(\d+)\/evidence$/)) && method === "GET") {
    const prop = findProposal(Number(m[1]));
    return (prop.evidence ?? []).map((e, i) => ({
      proposal_id: prop.id, observation_id: prop.id * 100 + i, contact_id: e.contact_id, persona_id: e.persona_id, kind: "observation", payload: {},
      quotes: [{ turn: "customer", message_id: e.message_id, quote: e.quote, observed_at: e.observed_at }], observed_at: e.observed_at, cluster_id: null,
    }));
  }
  if ((m = p.match(/^\/api\/proposals\/(\d+)\/resolve-conflict$/)) && method === "POST") {
    const prop = findProposal(Number(m[1]));
    if (prop.status !== "open" || prop.target !== "wiki_fact" || !(prop.flags?.includes("conflict") || prop.payload.action === "conflict")) throw new ApiError(409, "仅可处理待审阅的 Wiki 冲突");
    const choice = body?.choice;
    const note = String(body?.note ?? "");
    if (choice === "wiki") {
      Object.assign(prop, { status: "rejected", decided_at: now(), decision_note: note || null });
      emit({ type: "proposal", persona_id: prop.persona_id, run_id: prop.run_id, status: prop.status, proposal_id: prop.id });
      return structuredClone(prop);
    }
    if (choice !== "chat" && choice !== "scoped") throw new ApiError(422, "choice 只能取 wiki / chat / scoped");
    return acceptMockProposal(prop, note, body?.edits, choice);
  }
  if (p === "/api/proposals/accept-all" && method === "POST") {
    const scope = body.scope ?? "persona";
    if (scope === "persona" && !personas.has(body.persona_id)) throw new ApiError(404, `人格不存在：${body.persona_id}`);
    const out: { accepted: Proposal[]; skipped: unknown[]; failed: unknown[] } = { accepted: [], skipped: [], failed: [] };
    for (const prop of proposalProposals.filter((x) => (x.scope ?? "persona") === scope && (scope === "company" || x.persona_id === body.persona_id)
      && x.category === body.category && x.status === "open" && (!body.run_id || x.run_id === body.run_id))) {
      const brief = { proposal_id: prop.id, title: prop.title, target: prop.target };
      const pl = prop.payload;
      const manual = prop.flags?.some((f) => f === "single_source" || f === "conflict" || f === "commitment") || pl.data_source_issue
        || (prop.target === "wiki_fact" && !pl.action && !(pl.wiki_path && prop.before_text && prop.after_text));
      if (manual) { out.skipped.push({ ...brief, reason: "manual_required" }); continue; }
      if (prop.sensitive && !body.include_sensitive) { out.skipped.push({ ...brief, reason: "sensitive" }); continue; }
      try { out.accepted.push(acceptMockProposal(prop, body.note)); }
      catch (e) { out.failed.push({ ...brief, error: e instanceof Error ? e.message : String(e) }); }
    }
    return out;
  }
  if ((m = p.match(/^\/api\/proposals\/(\d+)\/(accept|reject|revert)$/)) && method === "POST") {
    const prop = findProposal(Number(m[1]));
    const note = String(body?.note ?? "");
    if (m[2] === "accept") return acceptMockProposal(prop, note, body?.edits);
    if (m[2] === "reject") {
      if (prop.status !== "open") throw new ApiError(409, "只能忽略待审阅的提议");
      Object.assign(prop, { status: "rejected", decided_at: now(), decision_note: note || null });
    } else {
      if (prop.status !== "accepted") throw new ApiError(409, "只能撤回已接受的提议");
      revertMockProposal(prop);
      Object.assign(prop, { status: "reverted", reverted_at: now(), revert_note: note || null });
    }
    emit({ type: "proposal", persona_id: prop.persona_id, run_id: prop.run_id, status: prop.status, proposal_id: prop.id });
    return structuredClone(prop);
  }
  if (p === "/api/boss/feed" && method === "GET") {
    const hours = Number(q.get("hours") ?? 48);
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new ApiError(422,"时间范围无效");
    const alerts = proposalProposals.filter(x => x.boss_notified).map(x => ({...bossAlertOut(x),
      handled_at:x.status === "open" ? x.boss_ack_at : x.reverted_at ?? x.decided_at}));
    const feed = proposalFeed(proposalProposals, alerts, now(),hours);
    feed.customers = [...customerOutcomes.values()].filter(o => contacts.has(o.contact_id) && !needsAttention(o.contact_id) && o.handled_at >= feed.window_start)
      .sort((a,b) => b.handled_at-a.handled_at).slice(0,100);
    return structuredClone(feed);
  }
  if (p === "/api/boss/acks" && method === "POST") {
    if (!Array.isArray(body.proposal_ids) || typeof body.acked !== "boolean" || !body.proposal_ids.length ||
        body.proposal_ids.length > 5000 || !body.proposal_ids.every(Number.isInteger)) throw new ApiError(422,"请选择 1 至 5000 条提议");
    const result: BossAckResult = {updated_ids:[],skipped:[]};
    const byId = new Map(proposalProposals.map(x => [x.id,x]));
    for (const id of new Set<number>(body.proposal_ids)) {
      const item = byId.get(id);
      if (!item || item.status !== "open") result.skipped.push({id,reason:item ? "not_open" : "not_found"});
      else if ((item.boss_ack_at != null) !== body.acked) {
        item.boss_ack_at = body.acked ? item.boss_ack_at ?? now() : null;
        result.updated_ids.push(id);
      }
    }
    const first = byId.get(result.updated_ids[0]);
    if (first) emit({type:"boss_alert",proposal_id:first.id,persona_id:first.persona_id,proposal_ids:result.updated_ids,acked:body.acked});
    return result;
  }
  if (p === "/api/boss/alerts" && method === "GET") {
    const includeAcked = q.get("include_acked") === "true";
    const all = q.get("status") === "all";
    return proposalProposals.filter((x) => x.boss_notified && (all || x.status === "open") && (includeAcked || !x.boss_ack_at)).sort((a, b) => b.id - a.id).map(bossAlertOut);
  }
  if ((m = p.match(/^\/api\/boss\/alerts\/(\d+)\/ack$/)) && method === "POST") {
    const prop = findProposal(Number(m[1]));
    if (!prop.boss_notified) throw new ApiError(404, "告警不存在");
    prop.boss_ack_at = now();
    emit({ type: "boss_alert", proposal_id: prop.id, persona_id: prop.persona_id, acked: true });
    return bossAlertOut(prop);
  }
  return undefined;
}

// ---------------------------------------------------------------- 工作区、客户字段、知识库

let mockRev = 1;
const nextRev = () => `mock-${++mockRev}`;
const workspaceState = { revision: "mock-ws-1", name: "骑手招聘演示", description: "为合作站点招聘配送骑手。", preset: "rider" as "rider" | "general" };
const workspaceOut = (): WorkspaceInfo => ({
  ...workspaceState,
  modules: workspaceState.preset === "rider" && plugins.some((x) => x.id === "riders" && x.status === "enabled") ? ["jobs", "interview"] : [],
});
let schemaRevision = "mock-schema-1";
const effectiveSchema = (): FieldSpec[] => schema.filter((f) => !f.hidden).map((f) => f.name === "channel"
  ? { ...f, options: [...new Set([...(f.options ?? []), ...mockChannelDrivers.map((d) => d.channel_type)])] } : { ...f });
const schemaOut = () => structuredClone({ revision: schemaRevision, fields: schema, effective_fields: effectiveSchema() });
function schemaChanged() {
  schemaRevision = nextRev();
  emit({ type: "client_schema", revision: schemaRevision });
  return schemaOut();
}
const conflict = (revision: string) => new ApiError(409, "内容已被修改，请刷新后重试", "REVISION_CONFLICT", { revision });
const invalid = (detail: string) => new ApiError(422, detail, "VALIDATION_ERROR", {});
const checkRev = (given: unknown, current: string) => { if (given !== current) throw conflict(current); };

const idempotent = new Map<string, { key: string; result: unknown }>();
function once<T>(requestId: unknown, body: unknown, run: () => T): T {
  if (typeof requestId !== "string" || !requestId) return run();
  const key = JSON.stringify(body), hit = idempotent.get(requestId);
  if (hit && hit.key !== key) throw new ApiError(409, "重复的请求编号", "IDEMPOTENCY_CONFLICT", {});
  if (hit) return structuredClone(hit.result) as T;
  const result = run();
  idempotent.set(requestId, { key, result: structuredClone(result) });
  return result;
}

function usageOf(spec: FieldSpec): FieldUsage {
  const values = [...contacts.values()].map((c) => c.meta[spec.name]).filter((v) => !isEmptyValue(v));
  const options = Object.fromEntries((spec.options ?? []).map((o) => [o, values.filter((v) => (Array.isArray(v) ? v.includes(o) : v === o)).length]));
  return { revision: schemaRevision, filled: values.length, options, invalid: values.filter((v) => valueProblem(spec, v)).length };
}
function checkField(spec: FieldSpec) {
  if (!spec.label?.trim() || spec.label.length > 40) throw invalid("字段名称需为 1–40 个字");
  if (schema.some((f) => f.name !== spec.name && f.label === spec.label)) throw invalid("已有同名字段");
  const options = spec.options ?? [];
  if (spec.type === "enum" && !options.length) throw invalid("单选字段至少需要一个选项");
  if (new Set(options).size !== options.length || options.some((o) => !o.trim())) throw invalid("选项不能为空或重复");
  const bad = valueProblem(spec, spec.default);
  if (bad) throw invalid(`默认值：${bad}`);
}
/** 去掉空的可选属性，与服务端保存的形式一致 */
function tidy(spec: FieldSpec): FieldSpec {
  const next = { ...spec };
  if (!next.options?.length) delete next.options;
  if (!Object.keys(next.option_tones ?? {}).length) delete next.option_tones;
  if (isEmptyValue(next.default)) delete next.default;
  return next;
}

function handleSchema(method: string, p: string, q: URLSearchParams, body: any): unknown {
  if (p === "/api/workspace") {
    if (method === "GET") return workspaceOut();
    checkRev(body.revision, workspaceState.revision);
    if ((body.name ?? "").length > 80) throw invalid("名称不能超过 80 字");
    if ((body.description ?? "").length > 200) throw invalid("业务说明不能超过 200 字");
    if (body.name !== undefined) workspaceState.name = body.name;
    if (body.description !== undefined) workspaceState.description = body.description;
    workspaceState.revision = nextRev();
    emit({ type: "workspace", revision: workspaceState.revision });
    return workspaceOut();
  }
  if (p === "/api/client-schema" && method === "GET") return schemaOut();
  if (p === "/api/client-schema/fields" && method === "POST") {
    const { request_id, ...rest } = body;
    return once(request_id, rest, () => {
      checkRev(body.revision, schemaRevision);
      const created: FieldSpec = tidy({ ai_access: "none", placement: "more", in_table: false, ...body.field, name: body.field.name || `f_${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}` });
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(created.name) || schema.some((f) => f.name === created.name)) throw invalid("字段编号无效或重复");
      checkField(created);
      schema.push(created);
      return { ...schemaChanged(), created: structuredClone(created) };
    });
  }
  if (p === "/api/client-schema/order" && method === "PUT") {
    checkRev(body.revision, schemaRevision);
    const items = body.items as FieldOrderItem[];
    const expected = schema.filter((f) => f.name !== "id" && !f.hidden).map((f) => f.name);
    if (new Set(items.map((i) => i.name)).size !== items.length || [...expected].sort().join() !== items.map((i) => i.name).sort().join())
      throw invalid("排序须包含全部已启用字段");
    const byName = new Map(schema.map((f) => [f.name, f]));
    schema = [
      ...schema.filter((f) => f.name === "id"),
      ...items.map((i) => ({ ...byName.get(i.name)!, placement: i.placement })),
      ...schema.filter((f) => f.name !== "id" && f.hidden),
    ];
    return schemaChanged();
  }
  const m = p.match(/^\/api\/client-schema\/fields\/([^/]+)(\/usage)?$/);
  if (!m) return undefined;
  const name = decodeURIComponent(m[1]);
  const index = schema.findIndex((f) => f.name === name);
  const spec = schema[index];
  if (!spec) throw new ApiError(404, "字段不存在");
  const usage = usageOf(spec);
  if (m[2]) return usage;
  if (method === "DELETE") {
    checkRev(q.get("rev"), schemaRevision);
    if (spec.system) throw invalid("系统字段不能删除");
    if (!spec.hidden) throw new ApiError(409, "请先停用字段再删除", "FIELD_NOT_HIDDEN", {});
    if (usage.filled > 0 && q.get("confirm_name") !== spec.label) throw new ApiError(422, "确认名称不一致", "CONFIRM_NAME_MISMATCH", {});
    for (const c of contacts.values()) delete c.meta[name];
    schema.splice(index, 1);
    return schemaChanged();
  }
  if (method !== "PATCH") return undefined;
  checkRev(body.revision, schemaRevision);
  const next = tidy({ ...spec, ...body.changes, name });
  if (next.hidden && ["id", "name", "channel"].includes(name)) throw invalid("此字段不能停用");
  if (next.type !== spec.type && usage.filled > 0 && !(spec.type === "int" && next.type === "number"))
    throw new ApiError(409, "已有数据，不能更改类型", "TYPE_LOCKED", { filled: usage.filled });
  checkField(next);
  const replacements: Record<string, string | null> = body.replacements ?? {};
  const inUse = next.options?.length || next.type === "enum"
    ? (spec.options ?? []).filter((o) => !next.options?.includes(o) && usage.options[o] > 0) : [];
  const missing = inUse.filter((o) => !(o in replacements));
  if (missing.length) throw new ApiError(409, "选项正在使用", "OPTIONS_IN_USE", {
    usage: Object.fromEntries(missing.map((o) => [o, usage.options[o]])), revision: schemaRevision,
  });
  for (const [from, to] of Object.entries(replacements)) {
    if (to === null && next.required) throw invalid("必填字段不能清空，请选择替换选项");
    if (to !== null && !next.options?.includes(to)) throw invalid(`替换选项不存在：${to}`);
    if (next.options?.includes(from)) throw invalid(`选项仍在使用：${from}`);
  }
  for (const c of contacts.values()) {
    const v = c.meta[name];
    if (Array.isArray(v)) c.meta[name] = [...new Set(v.flatMap((x) => (x in replacements ? replacements[x] ?? [] : x)))];
    else if (typeof v === "string" && v in replacements) c.meta[name] = replacements[v];
  }
  schema[index] = next;
  return schemaChanged();
}

// 分类由 wiki/_categories.yaml 维护；空串为未分类
let categoryRevision = "mock-cat-1";
let categories: WikiCategory[] = [{ id: "general", name: "通用文档" }, { id: "jobs", name: "岗位" }];
type MockDoc = { path: string; title: string; category: string; body: string; updated?: string; agent_access?: boolean; revision?: string };
const docEntry = (d: MockDoc): WikiEntry => ({
  path: d.path, title: d.title, category: d.category, updated: d.updated ?? "", agent_access: d.agent_access !== false,
  revision: d.revision ??= nextRev(), readonly: d.path.startsWith("jobs/"),
});
const docOut = (d: MockDoc): WikiDoc => ({ ...docEntry(d), meta: { title: d.title, category: d.category, updated: d.updated ?? "" }, body: d.body });
const today = () => new Date().toISOString().slice(0, 10);

function handleWiki(method: string, p: string, q: URLSearchParams, body: any): unknown {
  const checkDoc = (d: { title?: string; body?: string; category?: string }) => {
    if (d.title !== undefined && !d.title.trim()) throw invalid("请填写标题");
    if (utf8Bytes(d.body ?? "") > WIKI_MAX_BYTES) throw invalid("正文不能超过 200 KB");
    if (d.category && !categories.some((c) => c.id === d.category)) throw invalid("分类不存在");
  };
  const writable = (path: string) => {
    if (path.startsWith("jobs/")) throw new ApiError(403, "岗位文档为只读", "FORBIDDEN_PATH", {});
    const d = wiki.find((w) => w.path === path);
    if (!d) throw new ApiError(404, "文档不存在");
    return d;
  };
  if (p === "/api/wiki" && method === "GET") return wiki.map(docEntry);
  if (p === "/api/wiki/categories") {
    if (method === "GET") return structuredClone({ revision: categoryRevision, items: categories });
    checkRev(body.revision, categoryRevision);
    const items: WikiCategory[] = body.items.map((c: { id?: string; name: string }) => ({ id: c.id || `c-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`, name: c.name }));
    if (items.some((c) => !c.name.trim()) || new Set(items.map((c) => c.name)).size !== items.length) throw invalid("分类名称不能为空或重复");
    const moves: Record<string, string> = body.moves ?? {};
    const counts: Record<string, number> = {};
    for (const c of categories) {
      if (items.some((x) => x.id === c.id)) continue;
      const n = wiki.filter((w) => w.category === c.id).length;
      if (n && !(c.id in moves)) counts[c.id] = n;
    }
    if (Object.keys(counts).length) throw new ApiError(409, "分类下仍有文档", "CATEGORY_IN_USE", { counts, revision: categoryRevision });
    for (const w of wiki) if (w.category in moves) { w.category = moves[w.category]; w.revision = nextRev(); }
    categories = items;
    categoryRevision = nextRev();
    emit({ type: "wiki", categories: true });
    return structuredClone({ revision: categoryRevision, items: categories });
  }
  if (p === "/api/wiki/doc") {
    if (method === "GET") {
      const d = wiki.find((w) => w.path === q.get("path"));
      if (!d) throw new ApiError(404, "文档不存在");
      return docOut(d);
    }
    if (method === "POST") {
      const { request_id, ...rest } = body;
      return once(request_id, rest, () => {
        checkDoc({ ...rest, title: rest.title ?? "" });
        const d: MockDoc = {
          path: `docs/${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}.md`, title: rest.title.trim(), category: rest.category ?? "",
          body: rest.body ?? "", agent_access: rest.agent_access ?? true, updated: today(), revision: nextRev(),
        };
        wiki.push(d);
        emit({ type: "wiki", path: d.path });
        return docOut(d);
      });
    }
    if (method === "PUT") {
      const d = writable(body.path);
      checkRev(body.revision, d.revision ??= nextRev());
      checkDoc(body);
      const { title = d.title, category = d.category, body: text = d.body, agent_access = d.agent_access } = body;
      Object.assign(d, { title, category, body: text, agent_access, updated: today(), revision: nextRev() });
      emit({ type: "wiki", path: d.path });
      return docOut(d);
    }
    const d = writable(q.get("path") ?? "");
    checkRev(q.get("rev"), d.revision ??= nextRev());
    wiki.splice(wiki.indexOf(d), 1);
    emit({ type: "wiki", path: d.path, deleted: true });
    return { ok: true, path: d.path };
  }
  return undefined;
}

function createMockContact(body: any): string {
  const id = `c${String(++contactSeq).padStart(3, "0")}`;
  const extra: Record<string, unknown> = body.fields ?? {};
  for (const key of Object.keys(extra)) if (body[key] !== undefined && body[key] !== extra[key]) throw invalid(`${key} 重复填写且不一致`);
  const fields = effectiveSchema();
  const meta: Record<string, unknown> = { ...Object.fromEntries(fields.filter((f) => !isEmptyValue(f.default)).map((f) => [f.name, f.default])) };
  for (const key of ["name", "phone", "channel", "city"]) if (body[key]) meta[key] = body[key];
  Object.assign(meta, extra);
  const stage = fields.find((f) => f.name === "stage");
  if (stage && !meta.stage) meta.stage = stage.options?.[0];
  for (const f of fields) {
    if (f.name === "id") continue;
    const problem = validateField(f, meta[f.name]);
    if (problem && (f.name in extra || isEmptyValue(meta[f.name]))) throw invalid(problem);
  }
  addContact({ ...meta, id, channel: meta.channel ?? "web" }, "bot");
  contacts.get(id)!.updated_at = now();
  emit({ type: "contact", contact_id: id });
  return id;
}
let contactSeq = 100;

// ---------------------------------------------------------------- 通用演示与冷启动演示
// 上面的模块数据是岗位演示；通用演示与冷启动先清空，再填入各自的内容

type Variant = "general" | "rider" | "empty";
const requested = new URLSearchParams(typeof location === "undefined" ? "" : location.search).get("mock");
const VARIANT: Variant = requested === "rider" || requested === "empty" ? requested : "general";
const TEXT = VARIANT === "rider" ? {
  draft: "您好！已查到附近在招岗位，不收押金，自带车可直接跑。<sep>明天上午方便到站聊聊吗？",
  draftReply: "收到～刚帮您查了下附近站点还有名额。<sep>您平时方便什么时候来面试？",
  manualDraft: "您好！这边预支工资需要站长审批，我已经帮您转给站长，稍后会有专人联系您，请保持电话畅通。",
  reply: "收到～我查一下离您最近的在招岗位，稍等。",
  newName: "刘洋", newText: "你好，滨江这边还招人吗？",
  tool: { name: "check_job_available", arguments: { city: "杭州" } as Record<string, unknown>, ok: true, result: "找到 2 个在招岗位" },
} : {
  draft: "您好！这款支持 7 天无理由退换，来回运费由我们承担。<sep>方便提供一下订单号吗？",
  draftReply: "收到～已经帮您查到配送信息。<sep>明天上午可以送达，方便签收吗？",
  manualDraft: "您好！您的情况我已经转给售后主管，今天内会有专人联系您。",
  reply: "收到～我查一下，稍等。",
  newName: "许女士", newText: "你好，沙发可以上门量尺寸吗？",
  tool: { name: "search_wiki", arguments: { query: "退换货" } as Record<string, unknown>, ok: true, result: [{ path: "docs/returns.md", title: "退换货规则" }] },
};

function clearDemo() {
  for (const map of [contacts, mockDrafts, personas, assignments, proposalItems] as Map<unknown, unknown>[]) map.clear();
  for (const list of [messages, jobs, wiki, skills, files, agents, models, embeddings, proposalRuns, proposalProposals] as unknown[][]) list.length = 0;
  const generalTools: ToolDef[] = [
    { type: "function", writes: false, function: { name: "get_customer_profile", description: "读取客户档案。", parameters: params({ contact_id: { type: "string" } }) } },
    { type: "function", writes: true, function: { name: "update_customer_profile", description: "更新客户档案字段。", parameters: params({ updates: { type: "object" }, contact_id: { type: "string" } }, ["updates"]) } },
    { type: "function", writes: false, function: { name: "search_wiki", description: "检索知识库。", parameters: params({ query: { type: "string" }, top_k: { type: "integer", default: 5 } }, ["query"]) } },
    { type: "function", writes: false, function: { name: "read_wiki", description: "阅读知识文档全文。", parameters: params({ path: { type: "string" } }, ["path"]) } },
    { type: "function", writes: true, function: { name: "send_message", description: "给当前客户发送一条消息。", parameters: params({ text: { type: "string" }, contact_id: { type: "string" } }, ["text"]) } },
    { type: "function", writes: false, function: { name: "search_chat_history", description: "检索历史聊天记录。", parameters: params({ query: { type: "string" } }, ["query"]) } },
    { type: "function", writes: true, function: { name: "handoff_human", description: "转人工。", parameters: params({ reason: { type: "string" }, urgency: { type: "string", enum: ["low", "normal", "high"], default: "normal" } }, ["reason"]) } },
  ];
  tools.splice(0, tools.length, ...generalTools);
  const keep = new Set(["google-calendar", "outlook", "gmail", "web-channel", "feishu", "wecom", "qq-channel", "wechat-channel"]);
  plugins.splice(0, plugins.length,
    plugin({ id: "customers", name: "客户管理", category: "communication", description: "读取和更新客户档案。", tools: pluginTools("get_customer_profile", "update_customer_profile") }),
    plugin({ id: "knowledge", name: "知识库", category: "knowledge", description: "检索和阅读公司文档。", tools: pluginTools("search_wiki", "read_wiki") }),
    plugin({ id: "messaging", name: "会话助手", category: "communication", description: "发送消息与检索历史沟通记录。", tools: pluginTools("send_message", "search_chat_history") }),
    plugin({ id: "handoff", name: "转人工", category: "workflow", description: "提交会话和交接原因给人工客服。", tools: pluginTools("handoff_human") }),
    ...plugins.filter((x) => keep.has(x.id)).map((x) => ({ ...x, description: x.description.replace("与安排面试", "").replace("的骑手会话", "的会话") })));
  Object.assign(workspaceState, { name: "", description: "", preset: "general" });
  categories = [];
  schema = [
    { name: "id", label: "编号", type: "string", editable: false, system: true, placement: "more", ai_access: "read" },
    { name: "name", label: "姓名", type: "string", editable: true, system: true, required: true, placement: "key", ai_access: "write" },
    { name: "phone", label: "手机号", type: "string", editable: true, system: true, placement: "key", in_table: true, ai_access: "write" },
    { name: "stage", label: "阶段", type: "enum", options: ["新咨询", "跟进中", "已成交", "已关闭"], option_tones: { 新咨询: "blue", 跟进中: "warn", 已成交: "ok", 已关闭: "gray" },
      default: "新咨询", editable: true, system: true, placement: "key", in_table: true, ai_access: "write" },
    { name: "tags", label: "标签", type: "list", editable: true, system: true, placement: "key", in_table: true, ai_access: "write" },
    { name: "channel", label: "来源渠道", type: "enum", options: ["web", "wechat", "feishu", "qq"], editable: false, system: true, placement: "more", ai_access: "read" },
  ];
  const agent: Agent = {
    id: "service", name: "客服小助手", persona_id: "service", persona_version: "v0", persona_name: "客服小助手", avatar: "客", enabled: true, default: true,
    description: "解答常见问题，必要时转人工。", channels: ["web"], model: { provider: null, model: null, lora: null, temperature: 0.4, embedding: null },
    tools: tools.map((t) => t.function.name), skills: null, conversations: 0, persona: "你是公司的客服。", playbook: "",
  };
  agents.push(agent);
  personas.set(agent.id, { name: agent.name, description: "", versions: { v0: { persona: agent.persona, playbook: agent.playbook } } });
}

function seedGeneral() {
  Object.assign(workspaceState, { name: "木棉家居", description: "家具零售与售后服务。" });
  schema.splice(5, 0,
    { name: "products", label: "感兴趣的产品", type: "list", options: ["沙发", "床垫", "餐桌", "衣柜"], editable: true, placement: "key", in_table: true, ai_access: "write" },
    { name: "next_followup", label: "下次跟进", type: "date", editable: true, placement: "key", in_table: true, ai_access: "write" });
  schema.push(
    { name: "budget", label: "预算（万元）", type: "number", editable: true, placement: "more", in_table: true, ai_access: "read" },
    { name: "member", label: "会员", type: "bool", editable: true, placement: "more", in_table: true, ai_access: "read" },
    { name: "orders", label: "历史订单数", type: "int", editable: true, placement: "more", ai_access: "read" },
    { name: "address", label: "收货地址", type: "string", editable: true, placement: "more", ai_access: "none" },
    { name: "fax", label: "传真", type: "string", editable: true, placement: "more", ai_access: "none", hidden: true });
  addContact({ id: "c001", name: "林晓", phone: "13800010001", channel: "wechat", stage: "跟进中", tags: ["老客户"], products: ["沙发", "餐桌"], budget: 1.8, member: true, orders: 3, next_followup: today(), address: "湖滨路 18 号", fax: "0571-0000" }, "bot", 1);
  addContact({ id: "c002", name: "周先生", phone: "13800010002", channel: "web", stage: "已成交", products: ["床垫"], budget: 0.65, member: false, orders: 1 }, "human");
  addContact({ id: "c003", name: "陈岚", phone: "13800010003", channel: "feishu", stage: "新咨询", tags: ["加急"], products: ["衣柜"], budget: "面议" }, "human", 2);
  addContact({ id: "c004", name: "吴悠", phone: "13800010004", channel: "qq", stage: "跟进中", products: ["沙发"], member: true, orders: 2 }, "draft", 1);
  addContact({ id: "c005", name: "Emma", phone: "", channel: "web", stage: "已关闭", tags: ["英文"] }, "resolved");
  addContact({ id: "c006", name: "黄先生", phone: "13800010006", channel: "wechat", stage: "待回访", products: ["餐桌"], orders: 5 }, "bot");
  msg("c001", "customer", "你好，上次买的餐桌还有同款椅子吗？", 1200);
  msg("c001", "system", "", 1192, "event", { event: "tool", name: "get_customer_profile", arguments: {}, ok: true, result: { name: "林晓", member: true }, turn_id: "t-1" });
  msg("c001", "system", "", 1188, "event", { event: "tool", name: "search_wiki", arguments: { query: "餐椅 库存" }, ok: true, result: [{ path: "docs/products.md", title: "产品目录" }], turn_id: "t-1" });
  msg("c001", "system", "", 1185, "event", { event: "tool", name: "update_customer_profile", arguments: { updates: { products: ["沙发", "餐桌"], stage: "跟进中" } }, ok: true, result: "已更新", turn_id: "t-1" });
  msg("c001", "agent", "有的，同款餐椅现货，会员价 399 元一把。需要几把呢？", 1180, "text", { turn_id: "t-1" });
  msg("c001", "customer", "四把，什么时候能送到？", 90);
  msg("c002", "customer", "床垫已经收到，谢谢", 86400);
  msg("c002", "human", "不客气，有问题随时联系我们。", 86300);
  msg("c003", "customer", "衣柜门板有划痕，要怎么处理？", 1800);
  msg("c003", "system", "", 1790, "event", { event: "handoff", reason: "商品破损，客户要求补偿" });
  msg("c003", "customer", "有人吗", 300);
  msg("c004", "customer", "沙发可以退货吗？", 500);
  msg("c005", "customer", "Do you ship overseas?", 86400 * 6);
  msg("c005", "agent", "Sorry, we only deliver domestically for now.", 86400 * 6 - 20);
  msg("c006", "customer", "餐桌保养要注意什么？", 86400 * 2);
  msg("c006", "agent", "避免阳光直射，用微湿的软布擦拭即可。", 86400 * 2 - 30);
  for (const [id, c] of contacts) c.updated_at = Math.max(0, ...messages.filter((x) => x.contact_id === id).map((x) => x.created_at));
  contacts.get("c003")!.handoffs.push({ id: hid++, reason: "商品破损，客户要求补偿", urgency: "high", created_at: T - 1790 });
  createMockDraft("c004", "可以的，签收后 7 天内支持无理由退货。<sep>方便提供一下订单号吗？", {
    pending_actions: [{ id: "act-1", name: "update_customer_profile", arguments: { updates: { stage: "跟进中", tags: ["退货"] } }, writes: true }],
  });
  categories = [{ id: "service", name: "售后服务" }, { id: "product", name: "产品" }];
  wiki.push(
    { path: "docs/returns.md", title: "退换货规则", category: "service", body: "# 退换货规则\n\n签收后 **7 天内**可无理由退换，来回运费由我们承担。\n\n## 不支持退换\n\n- 定制尺寸商品\n- 人为损坏" },
    { path: "docs/delivery.md", title: "配送与安装", category: "service", body: "# 配送与安装\n\n1. 现货 3 天内送达\n2. 大件商品免费安装" },
    { path: "docs/products.md", title: "产品目录", category: "product", body: "# 产品目录\n\n| 产品 | 价格 |\n| --- | --- |\n| 餐桌 | 2399 元 |\n| 餐椅 | 399 元 |" },
    { path: "docs/compensation.md", title: "赔付审批", category: "", body: "赔付金额超过 200 元需主管审批。", agent_access: false });
  for (const d of wiki as MockDoc[]) Object.assign(d, { updated: today(), revision: nextRev() });
  files.push({ path: "docs/产品目录.pdf", name: "产品目录.pdf", size: 238_112 });
  models.push({ id: "cloud", label: "云端模型", kind: "remote", base_url: "https://api.example.com/v1", model: "qwen-plus", supports_lora: false, loras: [], key_configured: true, key_source: "env" });
  Object.assign(agents[0].model, { provider: "cloud", model: "qwen-plus" });
  embeddings.push({ ...embeddingBase, id: "bge-local", label: "本地 bge-small-zh", kind: "local", backend: "fastembed", base_url: "", model: "BAAI/bge-small-zh-v1.5", dimensions: 512, active: true });
  skills.push({ id: "returns", name: "处理退换货", description: "客户要求退货或换货时使用", enabled: true, tools: ["search_wiki", "update_customer_profile"], body: "# 处理退换货\n\n1. 确认订单号与签收时间\n2. 查询退换货规则后答复" });
}
if (VARIANT !== "rider") clearDemo();
if (VARIANT === "general") {
  seedGeneral();
  addProposal(1,"service",{target:"wiki_fact",category:"feedback",title:"核对退货时限",rationale:"客户提供的时限与知识库不同。",sensitive:true,boss_notified:true,
    before_text:"7 天",after_text:"14 天",payload:{action:"conflict",wiki_path:"docs/returns.md",stale_quote:"7 天"}});
  addProposal(1,"service",{target:"skill_sop",category:"feedback",title:"退货前确认订单号",rationale:"方便查询退货进度。",
    payload:{action:"create",skill_id:"return-progress",name:"查询退货进度"},after_text:"先确认订单号，再查询退货进度。"});
  addProposal(1,"service",{target:"persona_style",category:"feedback",title:"先回答客户的问题",rationale:"客户希望先了解处理结果。",after_text:"先用一句话回答，再解释处理步骤。"});
  const a = agents[0];
  personas.get(a.id)!.versions.v1 = { persona: a.persona, playbook: "先了解客户的需求，再给出下一步。", model: { ...a.model, temperature: 0.5 } };
}

// ---------------------------------------------------------------- 助理（演示：按问题挑几位客户作答）
const assistantLog: AssistantMessage[] = [];
let assistantId = 1;
async function handleAssistant(method: string, q: URLSearchParams, body: any): Promise<unknown> {
  if (method === "GET") {
    const before = Number(q.get("before") ?? Infinity), limit = Number(q.get("limit") ?? 50);
    const rows = assistantLog.filter((m) => m.id < before);
    return { items: structuredClone(rows.slice(-limit)), has_more: rows.length > limit };
  }
  if (method === "DELETE") { assistantLog.length = 0; return null; }
  const text = String(body?.text ?? "").trim();
  if (!text) throw new ApiError(422, "问题不能为空");
  const add = (m: Omit<AssistantMessage, "id" | "created_at">) => { const r = { ...m, id: assistantId++, created_at: now() }; assistantLog.push(r); return r; };
  const user = add({ role: "user", text, refs: [], steps: [] });
  const steps = ["查找客户", "读取客户档案"];
  for (const step of steps) { await wait(500); emit({ type: "assistant.step", request_id: body.request_id, text: step }); }
  const quiet = [...contacts.entries()].filter(([, c]) => c.status !== "resolved").sort((a, b) => a[1].updated_at - b[1].updated_at).slice(0, 4);
  const names = quiet.map(([id, c]) => ({ id, name: String(c.meta.name ?? id) }));
  const answer = names.length
    ? `有 **${names.length} 位**客户需要留意：\n\n${names.map((n) => `- ${n.name}`).join("\n")}\n\n建议先跟进 ${names[0].name}。（演示数据）`
    : "目前没有需要留意的客户。（演示数据）";
  const assistant = add({ role: "assistant", text: answer, steps: ["查找客户「待跟进」", `读取客户「${names[0]?.name ?? ""}」`],
    refs: names.map((n) => ({ kind: "contact" as const, id: n.id, title: n.name })) });
  return { user, assistant };
}

async function handle(method: string, url: string, body: any): Promise<unknown> {
  await wait(120);
  const u = new URL(url, location.origin);
  const p = u.pathname;
  const q = u.searchParams;
  let m: RegExpMatchArray | null;
  const learningPath = p.replace(/^\/api\/agents\/([^/]+)\/(imports|propose)(?=\/|$)/, "/api/personas/$1/$2");
  const importRes = handleImports(method, learningPath, body);
  if (importRes !== undefined) return importRes;
  const proposalRes = await handleProposals(method, learningPath, q, body);
  if (proposalRes !== undefined) return proposalRes;
  const managed = handleSchema(method, p, q, body) ?? handleWiki(method, p, q, body);
  if (managed !== undefined) return managed;
  if (p === "/api/assistant/messages") return handleAssistant(method, q, body);

  if (p === "/api/skills") {
    if (method === "GET") return skills.map(({ body: _b, ...s }) => structuredClone(s));
    if (method === "POST") {
      const name = String(body.name ?? "").trim();
      if (!name) throw new ApiError(422, "技能名称不能为空");
      const id = String(body.id || `skill-${crypto.randomUUID().slice(0, 6)}`).trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) throw new ApiError(422, `非法技能编号：${id}`);
      if (skills.some((s) => s.id === id)) throw new ApiError(409, `技能已存在：${id}`);
      const item: Skill = {
        id,
        name,
        description: String(body.description ?? "").trim(),
        enabled: body.enabled !== false,
        tools: Array.isArray(body.tools) ? body.tools.map(String).filter(Boolean) : [],
        body: String(body.body ?? ""),
      };
      skills.push(item);
      emit({ type: "skill", skill_id: id });
      return structuredClone(item);
    }
  }
  if ((m = p.match(/^\/api\/skills\/([^/]+)$/))) {
    const id = decodeURIComponent(m[1]);
    const index = skills.findIndex((s) => s.id === id);
    if (index < 0) throw new ApiError(404, `技能不存在：${id}`);
    if (method === "GET") return structuredClone(skills[index]);
    if (method === "PUT") {
      const cur = skills[index];
      const nextName = body.name !== undefined ? String(body.name).trim() : cur.name;
      if (!nextName) throw new ApiError(422, "技能名称不能为空");
      skills[index] = {
        ...cur,
        name: nextName,
        description: body.description !== undefined ? String(body.description).trim() : cur.description,
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : cur.enabled,
        tools: body.tools !== undefined && Array.isArray(body.tools) ? body.tools.map(String).filter(Boolean) : cur.tools,
        body: body.body !== undefined ? String(body.body) : cur.body,
      };
      emit({ type: "skill", skill_id: id });
      return structuredClone(skills[index]);
    }
    if (method === "DELETE") {
      skills.splice(index, 1);
      emit({ type: "skill", skill_id: id, deleted: true });
      return { ok: true };
    }
  }
  if (p === "/api/plugins" && method === "GET") return structuredClone(plugins);
  if (p === "/api/plugins/mcp" && method === "POST") {
    const mcp = plugin({
      id: `mcp-${crypto.randomUUID().slice(0, 8)}`,
      name: body.name,
      kind: "mcp",
      category: "mcp",
      description: "MCP 工具服务器",
      config: body.transport === "http"
        ? { transport: "http", url: body.url, env: null }
        : { transport: "stdio", command: body.command, args: body.args ?? [], env: body.env ? "***" : null },
    });
    plugins.push(mcp);
    emit({ type: "plugin", id: mcp.id });
    return structuredClone(mcp);
  }
  if ((m = p.match(/^\/api\/plugins\/([^/]+)(?:\/([^/]+))?$/))) {
    const index = plugins.findIndex((item) => item.id === decodeURIComponent(m![1]));
    if (index < 0) throw new ApiError(404, "插件不存在");
    const item = plugins[index];
    const action = m[2];
    if (method === "DELETE") {
      if (item.kind !== "mcp") throw new ApiError(409, "只能删除 MCP 插件");
      plugins.splice(index, 1);
    } else if (action === "config") {
      if (item.kind === "mcp") {
        const cfg = body.config ?? {};
        if (cfg.name) item.name = String(cfg.name).trim();
        const transport = cfg.transport ?? item.config.transport;
        if (transport === "http") {
          item.config = { transport: "http", url: cfg.url ?? item.config.url, env: null };
        } else {
          const prevEnv = item.config.env;
          const nextEnv = cfg.env === "" ? null : cfg.env ? "***" : prevEnv;
          item.config = { transport: "stdio", command: cfg.command ?? item.config.command, args: cfg.args ?? item.config.args ?? [], env: nextEnv };
        }
        if (item.status !== "disabled") {
          item.status = "enabled";
          delete item.error;
        }
      } else {
        for (const field of item.config_schema) {
          if (Object.prototype.hasOwnProperty.call(body.config, field.name)) {
            const value = body.config[field.name];
            item.config[field.name] = field.secret ? (value ? "***" : null) : value;
          }
        }
      }
    } else if (action === "enable") {
      if (item.auth === "api_key" && item.config_schema.some((field) => field.required && !item.config[field.name])) {
        throw new ApiError(422, "请先填写连接配置");
      }
      item.status = "enabled";
      delete item.error;
    } else if (action === "disable") {
      if (item.id === "web-channel") throw new ApiError(409, "网页会话是内置渠道，不能停用");
      item.status = "disabled";
    } else if (action === "disconnect") {
      item.status = "needs_auth";
      delete item.account;
    } else if (action === "connect") {
      item.status = "enabled";
      item.account = "recruiting@example.com";
      emit({ type: "plugin", id: item.id });
      const target = item.category === "channel" ? "channels" : "plugins";
      return { auth_url: `${location.origin}${location.pathname}${location.search}#/${target}/${item.id}` };
    }
    emit({ type: "plugin", id: item.id });
    return { ok: true };
  }
  const mockWechatInstance = { id: "wx-ready", name: "微信预配置实例" };
  if (p === "/api/channel-drivers" && method === "GET") {
    return mockChannelDrivers.map((d) => ({
      ...d,
      account_count: mockChannelAccounts.filter((a) => a.driver === d.id).length,
      ...(d.id === "wechat-channel" && { configured_instances: mockChannelAccounts.some((a) => a.id === mockWechatInstance.id) ? [] : [mockWechatInstance] }),
      ...(d.lark_cli && { lark_cli: mockLarkCli(d) }),
    }));
  }
  if (p === "/api/channels") {
    if (method === "GET") return structuredClone(mockChannelAccounts);
    if (method === "POST") {
      const drv = mockChannelDrivers.find((d) => d.id === body.driver);
      if (!drv) throw new ApiError(404, `未知渠道驱动：${body.driver}`);
      if (!drv.implemented) throw new ApiError(422, `渠道驱动 ${drv.name} 尚未实现`);
      const name = String(body.name ?? "").trim();
      if (!name) throw new ApiError(422, "账号名称不能为空");
      const preset = body.configured_instance;
      if (preset && (drv.id !== "wechat-channel" || preset !== mockWechatInstance.id)) throw new ApiError(409, "该微信实例不可用，请刷新后重选");
      const id = String(preset || body.id || `${drv.id}-${crypto.randomUUID().slice(0, 6)}`);
      if (mockChannelAccounts.some((a) => a.id === id)) throw new ApiError(409, `渠道账号已存在：${id}`);
      const cfg: Record<string, unknown> = {};
      for (const f of drv.config_schema) {
        const val = preset && f.name === "base_url" ? "http://127.0.0.1:8899" : body.config?.[f.name];
        if (val !== undefined && val !== "") cfg[f.name] = f.secret ? "***" : val;
      }
      const scan = body.cli_setup === "new";
      if (scan) {
        if (drv.id !== "feishu") throw new ApiError(422, `不支持的 cli_setup：${body.cli_setup}`);
        Object.assign(cfg, { connection_mode: "lark_cli", cli_profile: `pca-${id}`, cli_profile_owned: true, domain: cfg.domain || "feishu" });
      }
      if (drv.id === "feishu" && cfg.connection_mode === "lark_cli" && !scan) {
        const other = mockChannelAccounts.find((a) => a.driver === "feishu" && a.config.cli_profile === cfg.cli_profile);
        if (other) throw new ApiError(409, `该飞书配置已被「${other.name}」使用`);
      }
      const enabled = body.enabled !== false;
      const acc: ChannelAccount = {
        id, driver: drv.id, driver_name: drv.name, channel_type: drv.channel_type, icon: drv.icon,
        name, enabled, builtin: false,
        status: "disabled", login_state: { status: "disabled", updated_at: now() }, error: null,
        auth: drv.auth, config_schema: drv.config_schema, config: cfg,
        capabilities: scan ? { ...drv.capabilities, qr_login: true } : drv.capabilities,
        webhook_path: drv.capabilities.webhook ? `/api/channels/${id}/webhook` : null,
      };
      acc.status = !enabled ? "disabled" : mockChannelMissing(acc) ? "needs_auth" : "connected";
      acc.login_state = { status: acc.status, updated_at: now() };
      mockChannelAccounts.push(acc);
      emit({ type: "channel", account_id: id });
      return structuredClone(acc);
    }
  }
  if ((m = p.match(/^\/api\/channels\/([^/]+)(?:\/([^/]+))?$/))) {
    const id = decodeURIComponent(m[1]);
    const action = m[2];
    const idx = mockChannelAccounts.findIndex((a) => a.id === id);
    if (idx < 0) throw new ApiError(404, `渠道账号不存在：${id}`);
    const acc = mockChannelAccounts[idx];
    if (method === "DELETE" && !action) {
      if (acc.builtin) throw new ApiError(409, "内置渠道不能删除");
      mockChannelAccounts.splice(idx, 1);
      mockFeishuPolls.delete(id);
      emit({ type: "channel", account_id: id, deleted: true });
      return { ok: true };
    }
    if (method === "PATCH" && !action) {
      if (body.name !== undefined) acc.name = String(body.name).trim() || acc.name;
      if (body.config && typeof body.config === "object") {
        for (const f of acc.config_schema) {
          if (Object.prototype.hasOwnProperty.call(body.config, f.name)) {
            const val = body.config[f.name];
            if (f.secret) acc.config[f.name] = val ? "***" : null;
            else acc.config[f.name] = val;
          }
        }
      }
      if (body.enabled !== undefined && !acc.builtin) acc.enabled = Boolean(body.enabled);
      acc.status = !acc.enabled ? "disabled" : mockChannelMissing(acc) ? "needs_auth" : "connected";
      acc.login_state = { status: acc.status, updated_at: now() };
      emit({ type: "channel", account_id: id });
      return structuredClone(acc);
    }
    const feishuSetup = acc.driver === "feishu" && acc.config.cli_profile_owned === true && !acc.config.cli_app_id;
    if (method === "POST" && action === "login-challenge" && feishuSetup) {
      if (!acc.enabled) throw new ApiError(409, "请先启用渠道账号");
      const polls = (mockFeishuPolls.get(id) ?? 0) + 1;
      mockFeishuPolls.set(id, polls);
      if (polls <= 3) return mockFeishuQr(acc);
      acc.config.cli_app_id = `cli_mock_${id}`;
      acc.status = "connected";
      acc.login_state = { status: "connected", account_label: `lark-cli · ${acc.config.cli_profile}`, updated_at: now() };
      mockFeishuPolls.delete(id);
      emit({ type: "channel", account_id: id });
      return { stage: "connected", status: "connected" };
    }
    if (method === "POST" && action === "login-action" && feishuSetup) {
      if (body?.action !== "refresh_qr") throw new ApiError(422, `不支持的登录操作：${body?.action}`);
      mockFeishuPolls.set(id, 1);
      return mockFeishuQr(acc);
    }
    if (method === "POST" && action === "login-challenge") {
      if (!acc.enabled) throw new ApiError(409, "请先启用渠道账号");
      if (acc.status === "connected") return { stage: "connected", status: acc.status, message: "微信已连接", actions: [] };
      return { stage: "qr_ready", status: acc.status, qr_payload: `http://weixin.qq.com/x/mock-${id}`, message: "用手机微信扫一扫", actions: [] };
    }
    if (method === "POST" && action === "login-action") {
      if (!acc.enabled) throw new ApiError(409, "请先启用渠道账号");
      const allowed = new Set(["dismiss_notice", "quick_login", "switch_to_qr", "refresh_qr"]);
      if (!allowed.has(body?.action)) throw new ApiError(422, "未知的微信登录操作");
      if (acc.status === "connected") throw new ApiError(409, "微信已登录");
      return { stage: "qr_ready", status: acc.status, qr_payload: `http://weixin.qq.com/x/mock-${id}`, message: "用手机微信扫一扫", actions: [] };
    }
    if (method === "POST" && action) {
      if (action === "disable") {
        if (acc.builtin) throw new ApiError(409, "内置渠道不能停用");
        acc.enabled = false;
        acc.status = "disabled";
      } else if (action === "enable" || action === "reconnect" || action === "login") {
        acc.enabled = true;
        acc.status = mockChannelMissing(acc) ? "needs_auth" : "connected";
      } else if (action === "logout") {
        acc.status = "needs_auth";
      }
      acc.login_state = { status: acc.status, updated_at: now() };
      emit({ type: "channel", account_id: id });
      return structuredClone(acc);
    }
    return structuredClone(acc);
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/identities$/))) {
    const cid = decodeURIComponent(m[1]);
    if (!contacts.has(cid)) throw new ApiError(404, "联系人不存在");
    if (method === "GET") return structuredClone(mockIdentities.filter((x) => x.contact_id === cid));
    const acc = mockChannelAccounts.find((a) => a.id === body.account_id);
    const item: ChannelIdentity = {
      account_id: String(body.account_id),
      account_name: acc?.name ?? String(body.account_id),
      external_user_id: String(body.external_user_id),
      driver: acc?.driver ?? "web",
      channel_type: acc?.channel_type ?? "web",
      contact_id: cid,
      external_chat_id: String(body.external_chat_id || body.external_user_id),
      union_id: body.union_id || "",
      phone: body.phone || "",
      sender_name: body.sender_name || "",
      meta: {},
      created_at: now(),
      updated_at: now(),
    };
    const existing = mockIdentities.findIndex((x) => x.account_id === item.account_id && x.external_user_id === item.external_user_id);
    if (existing >= 0) mockIdentities[existing] = item;
    else mockIdentities.push(item);
    return structuredClone(item);
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/merge$/)) && method === "POST") {
    const targetId = decodeURIComponent(m[1]);
    const sourceId = String(body.source_contact_id || "");
    if (!contacts.has(targetId) || !contacts.has(sourceId)) throw new ApiError(404, "联系人不存在");
    if (targetId === sourceId) throw new ApiError(422, "不能合并同一联系人");
    for (const msgItem of messages) if (msgItem.contact_id === sourceId) msgItem.contact_id = targetId;
    for (const ident of mockIdentities) if (ident.contact_id === sourceId) ident.contact_id = targetId;
    customerOutcomes.delete(sourceId);
    contacts.delete(sourceId);
    emit({ type: "contact", contact_id: sourceId, deleted: true });
    emit({ type: "contact", contact_id: targetId });
    return { ok: true, contact: contactOut(targetId) };
  }
  if (p === "/api/agents") {
    if (method === "GET") return agents.map((x) => { const { persona, playbook, ...a } = withPersona(x); return { ...a, conversations: withCount({ ...a, persona, playbook }).conversations }; });
    const template = agents.find((a) => a.id === body.copy_from);
    const { copy_from, ...fields } = body;
    const fresh: Agent = {
      ...defaultAgent(),
      tools: [], skills: null, channels: [], avatar: "", description: "", persona: "", playbook: "",
      ...template,
      ...fields,
      id: `agent-${crypto.randomUUID().slice(0, 8)}`,
      default: body.default === true, conversations: 0,
    };
    const src = template && withPersona(template, body.copy_from_version);
    fresh.persona_id = fresh.id;
    fresh.persona_version = "v0";
    fresh.model = src ? { ...src.model } : { provider: null, model: null, lora: null, temperature: null, embedding: null };
    personas.set(fresh.id, { name: fresh.name, description: "", versions: { v0: { model: fresh.model,
      persona: src?.persona ?? body.persona ?? "", playbook: src?.playbook ?? body.playbook ?? "" } } });
    if (fresh.default) agents.forEach((a) => { a.default = false; });
    agents.push(fresh);
    return withPersona(fresh);
  }
  if ((m = p.match(/^\/api\/agents\/([^/]+)\/examples(?:\/([^/]+))?$/))) {
    const agent = agents.find(a => a.id === decodeURIComponent(m![1]));
    if (!agent) throw new ApiError(404, "员工不存在");
    const ver = u.searchParams.get("version") || body?.version || agent.persona_version || "v0";
    if (method === "GET") return { version: ver, total: 0, items: [] };
    if (method === "POST") {
      const item = {
        id: `ex-${crypto.randomUUID().slice(0, 8)}`,
        index: 0,
        source: "manual",
        situation: String(body?.situation || ""),
        action: "",
        time: new Date().toISOString().slice(0, 19),
        comparison_source: body?.comparison ? "manual" : "",
        proposal_id: null,
        context: [{ role: "user" as const, text: String(body?.customer || "") }],
        comparison: body?.comparison ? [String(body.comparison)] : [],
        staff: [String(body?.staff || "")],
        is_contrastive: Boolean(body?.comparison),
      };
      return { version: ver, total: 1, item };
    }
    if (method === "DELETE") return { ok: true, version: ver, total: 0 };
  }
  if ((m = p.match(/^\/api\/agents\/([^/]+)\/versions(?:\/([^/]+))?$/))) {
    const agent = agents.find(a => a.id === decodeURIComponent(m![1]));
    if (!agent) throw new ApiError(404, "员工不存在");
    const p = personas.get(agent.id)!;
    const src = withPersona(agent, m[2] || body.from_version);
    const version = method === "POST" ? "v" + (Number(personaVersions(p).slice(-1)[0].slice(1)) + 1) : src.version!;
    p.versions[version] = { persona: body.persona ?? src.persona, playbook: body.playbook ?? src.playbook,
      model: "model" in body ? body.model ?? { provider: null, model: null, temperature: null, lora: null, embedding: null } : { ...src.model } };
    if (body.activate) agent.persona_version = version;
    emit({ type: "agent", agent_id: agent.id });
    emit({ type: "persona", persona_id: agent.id });
    return withPersona(withCount(agent), version);
  }
  if ((m = p.match(/^\/api\/agents\/([^/]+)$/))) {
    const index = agents.findIndex((a) => a.id === decodeURIComponent(m![1]));
    if (index < 0) throw new ApiError(404, "员工不存在");
    const agent = agents[index];
    if (method === "DELETE") {
      if (agent.default) throw new ApiError(409, "默认员工不可删除");
      agents.splice(index, 1);
      personas.delete(agent.id);
      for (const [id, owner] of assignments) if (owner === agent.id) assignments.set(id, defaultAgent().id);
      return { ok: true };
    }
    if (method === "PATCH") {
      if (body.default) agents.forEach((a) => { a.default = false; });
      if (body.active_version) withPersona(agent, body.active_version);
      agents[index] = { ...agent, ...body, persona_version: body.active_version ?? agent.persona_version };
    }
    return withPersona(withCount(agents[index]), q.get("version") ?? undefined);
  }
  if (p === "/api/models") {
    if (method === "GET") return models;
    const { api_key, ...fields } = body;
    const model: ModelService = { ...fields, id: `model-${crypto.randomUUID().slice(0, 8)}`, key_configured: !!api_key, key_source: api_key ? "secrets" : "none" };
    models.push(model);
    return model;
  }
  if ((m = p.match(/^\/api\/models\/([^/]+)(\/test)?$/))) {
    const index = models.findIndex((model) => model.id === decodeURIComponent(m![1]));
    if (index < 0) throw new ApiError(404, "模型服务不存在");
    const model = models[index];
    if (m[2]) return { ok: true, latency_ms: 128, model: body.model || model.model };
    if (method === "DELETE") {
      if (agents.some((a) => a.model.provider === model.id)) throw new ApiError(409, "请先更换引用此服务的员工模型");
      models.splice(index, 1);
      return { ok: true };
    }
    const { api_key, ...fields } = body;
    const key_source = api_key === undefined ? model.key_source : api_key ? "secrets" : "none";
    models[index] = { ...model, ...fields, key_source, key_configured: key_source !== "none" };
    return models[index];
  }
  if (p === "/api/embeddings") {
    if (method === "GET") return embeddings;
    const { api_key, ...fields } = body;
    const item: EmbeddingService = { ...embeddingBase, backend: fields.kind === "local" ? "fastembed" : "openai", base_url: "", dimensions: null, ...fields,
      id: `e-${crypto.randomUUID().slice(0, 6)}`, key_configured: !!api_key, key_source: api_key ? "secrets" : "none", active: !embeddings.some((e) => e.active) };
    embeddings.push(item);
    return item;
  }
  if ((m = p.match(/^\/api\/embeddings\/([^/]+)(\/test|\/activate)?$/))) {
    const index = embeddings.findIndex((e) => e.id === decodeURIComponent(m![1]));
    if (index < 0) throw new ApiError(404, "Embedding 服务不存在");
    const item = embeddings[index];
    if (m[2] === "/test") return item.kind === "remote" && !item.key_configured
      ? { ok: false, latency_ms: 412, model: item.model, backend: item.backend, dimensions: item.dimensions, error: "401 Unauthorized：请检查 API Key" }
      : { ok: true, latency_ms: item.kind === "local" ? 36 : 284, model: item.model, backend: item.backend, dimensions: item.dimensions ?? 1536 };
    if (m[2] === "/activate") {
      if (!item.enabled) throw new ApiError(422, "服务已停用，先启用再设为使用中");
      embeddings.forEach((e) => { e.active = e.id === item.id; });
      return item;
    }
    if (method === "DELETE") {
      embeddings.splice(index, 1);
      if (item.active && embeddings[0]) embeddings[0].active = true;
      return { ok: true };
    }
    const { api_key, ...fields } = body;
    const key_source = api_key === undefined ? item.key_source : api_key ? "secrets" : "none";
    embeddings[index] = { ...item, ...fields, key_source, key_configured: key_source !== "none" };
    return embeddings[index];
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/assign$/))) {
    const id = decodeURIComponent(m[1]);
    if (!contacts.has(id) || !agents.some((a) => a.id === body.agent_id)) throw new ApiError(404, "骑手或员工不存在");
    assignments.set(id, body.agent_id);
    emit({ type: "conversation", contact_id: id, agent_id: body.agent_id });
    return contactOut(id);
  }

  if (p === "/api/update" || p === "/api/update/check") return updateSnapshot(p.endsWith("/check"));
  if (p === "/api/update/apply") return { job: applyUpdate(body as unknown as UpdateApplyRequest) };
  if (p === "/api/env/info") return { device_id: "mock-host", name: "演示设备", public_key: "", version: updateState.current.version, capabilities: ["workspace_v1", "client_schema_v1", "contact_expect_v1", "wiki_write_v1", "boss_feed_v1", "assistant_v1", "agent_versions_v1", "update_v1", "status_auto_reply_v1"], epoch: updateState.current.epoch, platform: "mac", workspace_name: workspaceState.name || null };
  if (p === "/api/auth/session") return { session_id: null, scopes: ["read", "operate"] };
  if (p === "/api/health") return { llm: models.length > 0, amap: false, workspace: "examples/workspace" };
  if (p === "/api/conversations") {
    const st = q.get("status");
    const kw = (q.get("q") || "").trim();
    return [...contacts.entries()]
      .filter(([, c]) => !st || c.status === st)
      .filter(([, c]) => !kw || JSON.stringify(c.meta).includes(kw))
      .map(([id, c]) => convRow(id, c))
      .sort((a, b) => b.updated_at - a.updated_at);
  }
  if (p === "/api/board") {
    return {
      schema: effectiveSchema(),
      rows: [...contacts.entries()].map(([id, c]) => {
        const h = c.handoffs[c.handoffs.length - 1];
        return { ...convRow(id, c), meta: c.meta, handoff: h ? { reason: h.reason, urgency: h.urgency, created_at: h.created_at } : null };
      }).sort((a, b) => b.updated_at - a.updated_at),
    };
  }
  if (p === "/api/contacts" && method === "POST") {
    return contactOut(createMockContact(body));
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)$/))) {
    const id = decodeURIComponent(m[1]);
    if (method === "DELETE") {
      customerOutcomes.delete(id);
      contacts.delete(id);
      for (let i = messages.length - 1; i >= 0; i--) if (messages[i].contact_id === id) messages.splice(i, 1);
      emit({ type: "contact", contact_id: id, deleted: true });
      return null;
    }
    if (method === "PATCH") {
      const c = contacts.get(id)!;
      for (const [k, v] of Object.entries(body.updates as Record<string, unknown>)) {
        const spec = schema.find((s) => s.name === k);
        if (!spec || !spec.editable || spec.hidden) throw invalid(`字段 ${k} 不可修改`);
        const problem = validateField(spec, v);
        if (problem) throw invalid(problem);
        if (k === "phone" && v && !/^1\d{10}$/.test(String(v))) throw new ApiError(422, "手机号格式不正确");
        c.body += `\n- ${new Date().toLocaleDateString()} human：${k} ${JSON.stringify(c.meta[k] ?? "")} → ${JSON.stringify(v)}`;
        c.meta = { ...c.meta, [k]: v };
      }
      setTimeout(() => emit({ type: "contact", contact_id: id }));
    }
    return contactOut(id);
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/messages$/))) {
    const id = decodeURIComponent(m[1]);
    if (method === "POST") {
      const sent = splitBubbles(body.text).map((t) =>
        push({ contact_id: id, role: "human", kind: "text", text: t, meta: {} }),
      );
      if (body.draft_id) {
        const d = mockDrafts.get(String(body.draft_id));
        if (d && !d.consumed && d.contact_id === id) {
          d.consumed = true;
          if (sent.length) {
            recordOutcome(id,"approved");
            emit({type:"draft",contact_id:id,draft:null,cleared_id:d.id});
          }
          const rejected = splitBubbles(d.text).join("<sep>");
          const chosen = sent.map((x) => x.text).join("<sep>");
          if (sent.length > 0 && rejected && chosen && rejected.replace(/\s+/g, "") !== chosen.replace(/\s+/g, "")) {
            const ts = now();
            const ann: Annotation = {
              id: annId++,
              contact_id: id,
              turn_key: `draft:${d.id}`,
              message_ids: sent.map((x) => x.id),
              source: "draft_edit",
              edits: [{ message_id: null, bubbles: sent.map((x) => x.text), comment: null }],
              comment: "",
              has_rewrite: true,
              dpo_eligible: true,
              ineligible_reason: null,
              sample: { v: 1, context: [], rejected, chosen, edit_ratio: 0.3, tool_trace: [], redaction: {} },
              sample_sha: `mock-${d.id}`,
              agent_id: assigned(id),
              persona_id: assigned(id),
              persona_version: "v0",
              provider: "local",
              model: "Qwen3-8B",
              base_model: "Qwen3-8B",
              lora: null,
              prompt_sha: "mock00000000",
              proposal_status: "pending",
              proposal_run_id: null,
              attribution: null,
              revision: 1,
              created_at: ts,
              updated_at: ts,
              deleted_at: null,
            };
            mockAnnotations.push(ann);
            emit({ type: "annotation", contact_id: id, annotation: structuredClone(ann) });
          }
        }
      }
      return sent;
    }
    const c = contacts.get(id);
    if (c?.unread && !q.has("before_id")) {
      c.unread = 0;
      emit({ type: "conversation", contact_id: id, unread: 0 });
    }
    const before = Number(q.get("before_id") || Infinity);
    const after = Number(q.get("after_id") || 0);
    const limit = Number(q.get("limit") || 50);
    const result = messages.filter((x) => x.contact_id === id && x.id < before && x.id > after);
    return q.has("after_id") ? result.slice(0, limit) : result.slice(-limit);
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/read$/))) {
    const id = decodeURIComponent(m[1]);
    const c = contacts.get(id);
    if (c?.unread) {
      c.unread = Math.min(c.unread, messages.filter((message) => message.contact_id === id &&
        message.role === "customer" && message.id > Number(body.through_id)).length);
      emit({ type: "conversation", contact_id: id, unread: c.unread });
    }
    return null;
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/files$/))) {
    const id = decodeURIComponent(m[1]);
    const f = body instanceof FormData ? (body.get("file") as File) : null;
    const meta = f ? { path: `uploads/${f.name}`, name: f.name, size: f.size } : files.find((x) => x.path === body.path)!;
    return push({ contact_id: id, role: "human", kind: "file", text: meta.name, meta: { ...meta, url: `/api/files/${meta.path}` } });
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/status$/))) {
    const id = decodeURIComponent(m[1]);
    const c = contacts.get(id)!;
    const previous = c.status;
    const needed = needsAttention(id);
    c.status = body.status;
    if (body.awaiting_handoff) {
      const handoff = { id: mid++, contact_id: id, reason: "客服将会话放回待人工", urgency: "normal" as const, created_at: now() };
      c.handoffs.push(handoff);
      emit({ type: "handoff", contact_id: id, handoff });
      return contactOut(id);
    }
    if (needed && (c.status === "resolved" || c.status === "bot" || c.status === "draft")) recordOutcome(id,c.status === "resolved" ? "resolved" : "ai");
    if (c.status === "resolved" || c.status === "bot" || (previous === "draft" && c.status !== "draft")) {
      for (const d of mockDrafts.values()) if (d.contact_id === id && !d.consumed) {
        d.consumed = true;
        emit({type:"draft",contact_id:id,draft:null,cleared_id:d.id});
      }
    }
    const hadOpen = c.handoffs.length > 0;
    c.handoffs = [];
    emit({ type: "conversation", contact_id: id, status: c.status });
    if (hadOpen) emit({ type: "handoff", contact_id: id, resolved: true });
    if (c.status === "bot" && body.trigger_reply !== false) aiReply(id, 300);
    return contactOut(id);
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/agent\/reply$/))) {
    aiReply(decodeURIComponent(m[1]), 300);
    const c = contacts.get(decodeURIComponent(m[1]))!;
    if (c.status !== "bot") setTimeout(() => push({ contact_id: decodeURIComponent(m![1]), role: "agent", kind: "text", text: "您好，我是招聘助手，有什么可以帮您？", meta: {} }), 400);
    return { ok: true };
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/annotations$/)) && method === "GET") {
    const id = decodeURIComponent(m[1]);
    return structuredClone(mockAnnotations.filter((a) => a.contact_id === id && !a.deleted_at));
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/messages\/(\d+)\/annotation$/)) && method === "PUT") {
    const cid = decodeURIComponent(m[1]);
    const targetId = Number(m[2]);
    const msgObj = messages.find((x) => x.id === targetId && x.contact_id === cid);
    if (!msgObj) throw new ApiError(404, "消息不存在");
    if (msgObj.role !== "agent" || msgObj.kind !== "text") throw new ApiError(422, "只能标注 AI 的文字回复");
    const turnKey = String(msgObj.meta?.turn_id || `legacy:${msgObj.id}`);
    const edits: AnnotationEdit[] = Array.isArray(body.edits) ? body.edits : [];
    const comment = String(body.comment || "").trim();
    const toolFeedback = Array.isArray(body.tool_feedback) ? body.tool_feedback : [];
    const hasRewrite = edits.some((e) => e.message_id === null || e.replacement !== null);
    const ts = now();
    const idx = mockAnnotations.findIndex((a) => a.contact_id === cid && a.turn_key === turnKey && !a.deleted_at);
    if (idx >= 0) {
      const cur = mockAnnotations[idx];
      if (body.revision !== undefined && body.revision !== null && cur.revision !== body.revision) {
        throw new ApiError(409, "标注已被更新，请刷新后重试");
      }
      const updated: Annotation = {
        ...cur,
        source: edits.some((e) => e.message_id !== null) ? "selection" : "message",
        edits,
        comment,
        tool_feedback: toolFeedback,
        has_rewrite: hasRewrite,
        dpo_eligible: hasRewrite,
        ineligible_reason: hasRewrite ? null : "no_rewrite",
        sample: { ...cur.sample, comment, tool_feedback: toolFeedback },
        revision: cur.revision + 1,
        updated_at: ts,
      };
      mockAnnotations[idx] = updated;
      emit({ type: "annotation", contact_id: cid, annotation: structuredClone(updated) });
      return structuredClone(updated);
    }
    const created: Annotation = {
      id: annId++,
      contact_id: cid,
      turn_key: turnKey,
      message_ids: [msgObj.id],
      source: edits.some((e) => e.message_id !== null) ? "selection" : "message",
      edits,
      comment,
      tool_feedback: toolFeedback,
      has_rewrite: hasRewrite,
      dpo_eligible: hasRewrite,
      ineligible_reason: hasRewrite ? null : "no_rewrite",
      sample: { v: 1, context: [], rejected: msgObj.text, chosen: hasRewrite ? msgObj.text : null, comment, edit_ratio: hasRewrite ? 0.2 : 0, tool_trace: [], tool_feedback: toolFeedback, redaction: {} },
      sample_sha: `mock-${turnKey}`,
      agent_id: assigned(cid),
      persona_id: assigned(cid),
      persona_version: "v0",
      provider: "local",
      model: "Qwen3-8B",
      base_model: "Qwen3-8B",
      lora: null,
      prompt_sha: "mock00000000",
      proposal_status: "pending",
      proposal_run_id: null,
      attribution: null,
      revision: 1,
      created_at: ts,
      updated_at: ts,
      deleted_at: null,
    };
    mockAnnotations.push(created);
    emit({ type: "annotation", contact_id: cid, annotation: structuredClone(created) });
    return structuredClone(created);
  }
  if ((m = p.match(/^\/api\/annotations\/(\d+)$/)) && method === "PATCH") {
    const aid = Number(m[1]);
    const item = mockAnnotations.find((a) => a.id === aid && !a.deleted_at);
    if (!item) throw new ApiError(404, "标注不存在");
    if (body.revision !== undefined && body.revision !== null && item.revision !== body.revision) {
      throw new ApiError(409, "标注已被更新，请刷新后重试");
    }
    if (body.comment !== undefined) {
      item.comment = String(body.comment || "").trim();
      item.sample.comment = item.comment;
    }
    if (Array.isArray(body.tool_feedback)) {
      item.tool_feedback = body.tool_feedback;
      item.sample.tool_feedback = body.tool_feedback;
    }
    if (Array.isArray(body.chosen_bubbles)) {
      const cleaned = body.chosen_bubbles.map((s: unknown) => String(s || "").trim()).filter(Boolean);
      item.edits = cleaned.length ? [{ message_id: null, bubbles: cleaned, comment: null }] : [];
      item.sample.chosen = cleaned.length ? cleaned.join("<sep>") : null;
      item.has_rewrite = cleaned.length > 0;
      item.dpo_eligible = item.has_rewrite;
    }
    item.revision++;
    item.proposal_status = "pending";
    item.updated_at = now();
    emit({ type: "annotation", contact_id: item.contact_id, annotation: structuredClone(item) });
    return structuredClone(item);
  }
  if ((m = p.match(/^\/api\/annotations\/(\d+)$/)) && method === "DELETE") {
    const aid = Number(m[1]);
    const item = mockAnnotations.find((a) => a.id === aid && !a.deleted_at);
    if (!item) throw new ApiError(404, "标注不存在");
    item.deleted_at = now();
    emit({ type: "annotation", contact_id: item.contact_id, deleted: aid });
    return null;
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/draft$/)) && method === "GET") {
    const cid = decodeURIComponent(m[1]);
    return { draft: activeMockDraft(cid) };
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/drafts\/([^/]+)\/send$/)) && method === "POST") {
    const cid = decodeURIComponent(m[1]);
    const did = decodeURIComponent(m[2]);
    const d = mockDrafts.get(did);
    if (!d || d.consumed || d.contact_id !== cid) throw new ApiError(404, "草稿不存在或已处理");
    const bubbles: string[] = Array.isArray(body.bubbles)
      ? body.bubbles.map((s: unknown) => String(s || "").trim()).filter(Boolean)
      : String(body.text || "").split(/<sep>|\n+/).map((s) => s.trim()).filter(Boolean);
    const allActions = d.pending_actions ?? [];
    const approvedSet = Array.isArray(body.approved_action_ids)
      ? new Set((body.approved_action_ids as unknown[]).map(String))
      : new Set(allActions.map((a) => a.id));
    const approvedActions = allActions.filter((a) => approvedSet.has(a.id));
    const rejectedActions = allActions.filter((a) => !approvedSet.has(a.id));
    if (!bubbles.length && !approvedActions.length) {
      throw new ApiError(422, "回复内容和待执行操作不能同时为空");
    }

    d.consumed = true;
    d.status = "sent";
    const comment = String(body.comment || "").trim();
    const chosen = bubbles.join("<sep>");
    const edited = chosen.replace(/\s+/g, "") !== d.text.replace(/\s+/g, "");
    const modified = edited || !!comment || rejectedActions.length > 0;
    const turnId = d.turn_id || `draft:${did}`;

    for (const ev of d.tool_trace ?? []) {
      if (ev.staged) continue;
      push({
        contact_id: cid,
        role: "system",
        kind: "event",
        text: `${ev.name}：${typeof ev.result === "string" ? ev.result : JSON.stringify(ev.result ?? "")}`,
        meta: { event: "tool", name: ev.name, arguments: ev.arguments ?? {}, ok: ev.ok, result: ev.result, turn_id: turnId },
      });
    }

    const actionResults: Record<string, unknown>[] = [];
    for (const act of approvedActions) {
      if (act.name === "update_rider_profile") {
        const c = contacts.get(cid);
        const upd = (act.arguments?.updates && typeof act.arguments.updates === "object"
          ? act.arguments.updates
          : act.arguments) as Record<string, unknown>;
        if (c && upd) {
          for (const [k, v] of Object.entries(upd)) {
            if (k !== "contact_id") c.meta[k] = v;
          }
          emit({ type: "contact", contact_id: cid });
        }
      }
      push({
        contact_id: cid,
        role: "system",
        kind: "event",
        text: `${act.name}：执行成功`,
        meta: { event: "tool", name: act.name, arguments: act.arguments ?? {}, ok: true, result: "执行成功", turn_id: turnId },
      });
      actionResults.push({ id: act.id, name: act.name, ok: true, result: { ok: true }, error: null });
    }

    const sent = bubbles.map((t) =>
      push({
        contact_id: cid,
        role: modified ? "human" : "agent",
        kind: "text",
        text: t,
        meta: modified
          ? { draft_id: did, turn_id: turnId, from_draft: true, edited }
          : { draft_id: did, turn_id: turnId, approved_by: "human" },
      }),
    );

    const rootId = d.root_draft_id ?? d.id;
    const rootDraft = mockDrafts.get(rootId) ?? d;
    const hasLineage = (d.attempt ?? 1) > 1 || Boolean(d.parent_draft_id) || (d.lineage_reasons?.length ?? 0) > 0;
    let ann: Annotation | null = null;
    if (modified || hasLineage) {
      const ts = now();
      const rejReasonMap = (body.rejected_action_reasons && typeof body.rejected_action_reasons === "object"
        ? body.rejected_action_reasons
        : {}) as Record<string, unknown>;
      const toolFeedback: ToolFeedbackItem[] = rejectedActions.map((act, idx) => ({
        step_index: idx,
        tool_name: act.name,
        verdict: "reject",
        reason: String(rejReasonMap[act.id] || "").trim() || "已取消待执行操作",
      }));
      const commentParts = [
        ...(d.lineage_reasons ?? []).map((lr) => lr.reason),
        comment,
        ...toolFeedback.map((tf) => `[工具 ${tf.tool_name}] ${tf.reason}`),
      ].filter((s, idx, arr) => Boolean(s) && arr.indexOf(s) === idx);
      const combinedComment = commentParts.join("\n");
      const rootEdited = Boolean(rootDraft.text) && Boolean(chosen)
        && chosen.replace(/\s+/g, "") !== rootDraft.text.replace(/\s+/g, "");
      ann = {
        id: annId++,
        contact_id: cid,
        turn_key: `draft:${rootDraft.id}`,
        message_ids: sent.map((x) => x.id),
        source: "draft_edit",
        edits: rootEdited ? [{ message_id: null, bubbles, comment: null }] : [],
        comment: combinedComment,
        tool_feedback: toolFeedback,
        has_rewrite: rootEdited,
        dpo_eligible: rootEdited,
        ineligible_reason: rootEdited ? null : "no_rewrite",
        sample: {
          v: 1,
          context: [],
          rejected: rootDraft.text,
          chosen: rootEdited ? chosen : null,
          comment: combinedComment,
          edit_ratio: rootEdited ? 0.35 : 0,
          tool_trace: d.tool_trace,
          tool_feedback: toolFeedback,
          retry_count: Math.max(0, (d.attempt ?? 1) - 1),
          redaction: {},
        },
        sample_sha: `mock-${rootDraft.id}`,
        agent_id: assigned(cid),
        persona_id: assigned(cid),
        persona_version: "v0",
        provider: "local",
        model: "Qwen3-8B",
        base_model: "Qwen3-8B",
        lora: null,
        prompt_sha: "mock00000000",
        proposal_status: "pending",
        proposal_run_id: null,
        attribution: null,
        revision: 1,
        created_at: ts,
        updated_at: ts,
        deleted_at: null,
      };
      mockAnnotations.push(ann);
      emit({ type: "annotation", contact_id: cid, annotation: structuredClone(ann) });
    }
    recordOutcome(cid,"approved");
    emit({ type: "draft", contact_id: cid, draft: null, cleared_id: did });
    return { messages: sent, action_results: actionResults, annotation: ann ? structuredClone(ann) : null };
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/drafts\/([^/]+)\/retry$/)) && method === "POST") {
    await wait(350);
    const cid = decodeURIComponent(m[1]);
    const did = decodeURIComponent(m[2]);
    const prev = mockDrafts.get(did);
    if (!prev || prev.consumed || prev.contact_id !== cid) throw new ApiError(404, "待审批方案不存在或已处理");
    const reason = String(body.reason || "").trim();
    if (!reason) throw new ApiError(422, "请填写拒绝原因后再让 AI 重试");
    prev.consumed = true;
    prev.status = "rejected";
    const nextAttempt = (prev.attempt ?? 1) + 1;
    const rootId = prev.root_draft_id ?? prev.id;
    const pub = createMockDraft(
      cid,
      `好的，已按您要求调整方案（第 ${nextAttempt} 版）。<sep>您看明天上午 10 点方便到站聊聊吗？`,
      {
        parent_draft_id: prev.id,
        root_draft_id: rootId,
        attempt: nextAttempt,
        lineage_reasons: [...(prev.lineage_reasons ?? []), { draft_id: prev.id, attempt: prev.attempt ?? 1, reason }],
      },
    );
    return { draft: pub, rejected_draft_id: did };
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/drafts\/([^/]+)\/discard$/)) && method === "POST") {
    const cid = decodeURIComponent(m[1]);
    const did = decodeURIComponent(m[2]);
    const d = mockDrafts.get(did);
    if (!d || d.consumed || d.contact_id !== cid) throw new ApiError(404, "草稿不存在或已处理");
    d.consumed = true;
    d.status = "discarded";
    emit({ type: "draft", contact_id: cid, draft: null, cleared_id: did });
    return { ok: true, annotation: null };
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/agent\/draft$/))) {
    await wait(350);
    const cid = decodeURIComponent(m[1]);
    const pub = createMockDraft(cid, TEXT.manualDraft);
    return { draft: pub.text, draft_id: pub.id, draft_obj: pub, tool_trace: pub.tool_trace, pending_actions: pub.pending_actions };
  }
  if (p === "/api/inbound") {
    let id = body.contact_id;
    if (!id) {
      id = `c${String(++contactSeq).padStart(3, "0")}`;
      addContact({ id, name: body.name || "新客户", channel: "web", stage: schema.find((f) => f.name === "stage" && !f.hidden)?.options?.[0] }, "bot");
      emit({ type: "contact", contact_id: id });
    }
    const message = push({ contact_id: id, role: "customer", kind: "text", text: body.text, meta: {} });
    aiReply(id);
    return { contact_id: id, message };
  }
  if (p === "/api/files") return files;
  if (p === "/api/jobs") {
    const st = q.get("status");
    return jobs.filter((j) => !st || j.status === st);
  }
  if (p === "/api/wiki/search") {
    const kw = q.get("q") || "";
    const result = wiki
      .filter((w) => w.title.includes(kw) || w.body.includes(kw))
      .map((w, i) => {
        const at = Math.max(0, w.body.indexOf(kw) - 20);
        return { path: w.path, title: w.title, snippet: w.body.slice(at, at + 80).replace(/\n/g, " "), score: 1 - i * 0.1, meta: { category: w.category } };
      });
    return { ok: true, result };
  }
  if (p === "/api/tools") return tools.filter((t) => plugins.some((p) => p.status === "enabled" && p.tools.some((tool) => tool.name === t.function.name)));
  if ((m = p.match(/^\/api\/tools\/([^/]+)$/))) {
    const name = decodeURIComponent(m[1]);
    const args = body.arguments ?? {};
    const owner = plugins.find((plugin) => plugin.tools.some((tool) => tool.name === name));
    if (owner && owner.status !== "enabled") return { ok: false, error: "请先启用插件" };
    if (name === "send_map_location") {
      const id = args.contact_id ?? body.contact_id;
      const job = jobs.find((j) => j.id === args.job_id);
      if (!contacts.has(id) || !job?.location) return { ok: false, error: "请选取有坐标的岗位和有效的会话" };
      const query = new URLSearchParams({ position: job.location, name: job.title });
      const [longitude, latitude] = job.location.split(",").map(Number);
      const meta = { title: job.title, address: job.address, longitude, latitude, job_id: job.id, map_url: `https://uri.amap.com/marker?${query}` };
      push({ contact_id: id, role: "human", kind: "location", text: job.title, meta });
      return { ok: true, result: { job_id: job.id, map_url: meta.map_url } };
    }
    if (name === "schedule_interview") {
      const id = args.contact_id ?? body.contact_id;
      const contact = contacts.get(id);
      if (!contact || !args.date || !args.location) return { ok: false, error: "请填写骑手会话、日期和面试地点" };
      contact.meta = { ...contact.meta, interview_at: [args.date, args.time].filter(Boolean).join(" "),
        interview_location: args.location, next_followup: args.date };
      emit({ type: "contact", contact_id: id });
      return { ok: true, result: { contact_id: id, interview_at: contact.meta.interview_at, interview_location: contact.meta.interview_location } };
    }
    if (name === "check_job_available") {
      const jobsOut = nearby(args.city).slice(0, args.limit ?? 5);
      return { ok: true, result: { jobs: args.near ? jobsOut : jobsOut.map((j) => ({ ...j, distance_km: undefined })), total: jobsOut.length } };
    }
    if (name === "send_message") {
      const cid = args.contact_id ?? body.contact_id;
      if (!cid) return { ok: false, error: "需要 contact_id" };
      const parts = splitBubbles(args.text);
      if (!parts.length) return { ok: false, error: "消息为空，不能发送" };
      parts.forEach((t) => push({ contact_id: cid, role: "human", kind: "text", text: t, meta: {} }));
      return { ok: true, result: { sent: true, contact_id: cid, bubbles: parts.length, delivered: parts.length, interrupted: false } };
    }
    if (name === "read_skill") {
      const s = skills.find((x) => x.id === args.skill_id && x.enabled);
      return s ? { ok: true, result: s } : { ok: false, error: `技能不存在或已停用：${args.skill_id ?? ""}` };
    }
    if (name === "search_wiki") return { ok: true, result: wiki.filter((w) => w.body.includes(args.query ?? "")).map((w) => ({ path: w.path, title: w.title })) };
    return { ok: true, result: { echo: args, contact_id: body.contact_id ?? null } };
  }
  throw new ApiError(404, `mock 未实现：${method} ${p}`);
}

function splitBubbles(text: unknown): string[] {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("<sep>")
    .map((t) => t.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------- 账号 / 信任组（Phase 3）
// ?mock=1：未登录起步；邮箱验证码 12345678 或任一快捷登录后，本页已在信任组里，另有一台 iPhone 待批准（定位与六位码）。
//   输入 taken@example.com 演示「邮箱已属于其他账号」；输入任意 8 位服务器设备码，稍后会出现一台待批准的 VPS。
// ?mock=1&enroll=wait：本页是刚登录、等待批准的新设备，用演示码 482916 验证。
// 信任链条目都是真实签名，走与线上相同的校验路径。

const accountErr = (code: string, status: number) => Object.assign(new Error(code), { status });
const maskEmail = (e: string) => e.replace(/^(.{1,2})[^@]*/, "$1***");

/** 把冻结向量里的设备私钥放进浏览器身份库，让本页扮演向量中的新设备 */
async function seedIdentity(account: string, seedHex: string, pub: string) {
  const privateKey = await crypto.subtle.importKey("pkcs8", unhex("302e020100300506032b657004220420" + seedHex), "Ed25519", false, ["sign"]);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("pca-fleet-keys", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("identities");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("identities", "readwrite");
      tx.objectStore("identities").put({ pub, privateKey }, account);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function installAccountDemo(waiting: boolean) {
  const t = now();
  const v = vectors;
  const accountId = waiting ? v.identities.account_id : "acc-demo-0001";
  let signedIn = waiting;
  const account: CloudAccount = { id: accountId, display_name: "黄师傅", contact_email: "demo@example.com", created_at: t - 86400 * 40 };
  const identities: CloudIdentity[] = [{ id: "idn-email", provider: "email", subject_masked: maskEmail("demo@example.com"), email: "demo@example.com", created_at: t - 86400 * 40 }];
  const entries: FleetEntryBody[] = [];
  let head = { seq: -1, hash: "" };
  const append = async (e: FleetEntryBody) => {
    if (e.seq !== head.seq + 1 || e.prev_hash !== head.hash) throw accountErr("INVALID_SEQ", 409);
    entries.push(e);
    head = { seq: e.seq, hash: hex(await sha(json(e))) };
  };
  const devices: CloudDevice[] = [];
  const requests: EnrollRequest[] = [];
  const live = new Set<string>(); // 未发起挑战的请求跟随最新链头，演示时不会过期
  const candidates = new Map<string, Identity>();
  let signer: Identity | undefined;
  const cloudDevice = async (device_id: string, pub: string, name: string, platform: string, online: boolean, route_hints: RouteHint[], seenAgo = 0): Promise<CloudDevice> => ({
    device_id, public_key: pub, endpoint_fp: await fingerprint(pub), kind: "device", name, platform, capabilities: [], route_hints, online, last_seen_at: t - seenAgo,
  });
  const add = async (subject: FleetSubject, scopes: CloudScope[] = ["read", "operate"]) =>
    append(await signEntry({ v: 1, account_id: accountId, seq: head.seq + 1, prev_hash: head.hash, op: "add", subject, scopes, targets: "*", ts: t - 3600, signer: signer!.pub }, signer!.privateKey));
  const request = async (pub: string, name: string, platform: string, kind: "device" | "client", device_id?: string): Promise<EnrollRequest> => {
    const r: EnrollRequest = {
      id: "req-" + Math.random().toString(36).slice(2, 8), account_id: accountId, public_key: pub, endpoint_fp: await fingerprint(pub), kind, device_id: device_id ?? null,
      location: { country: "中国", region: "广东", city: "深圳", lat: 22.54, lon: 114.06 },
      auto_eligible: true, supports_pin6: true, challenge_mode: null,
      name, platform, head_seq: head.seq, head_hash: head.hash, status: "pending", expires_at: now() + 300, created_at: now(),
    };
    live.add(r.id);
    return r;
  };
  const ready = (async () => {
    if (waiting) {
      const { approver: a, initiator: n } = v.identities;
      await seedIdentity(accountId, n.ed25519_seed_hex, n.ed25519_pub_b64);
      await append(v.fleet.genesis_entry as FleetEntryBody);
      devices.push(await cloudDevice(a.device_id, a.ed25519_pub_b64, "Mac-Studio", "mac", true, [{ kind: "lan", url: "http://192.168.1.20:8787" }]));
      requests.push({
        id: "req-0001", account_id: accountId, public_key: n.ed25519_pub_b64, endpoint_fp: n.fp_hex, kind: "device", device_id: n.device_id, name: "Windows-Lenovo",
        platform: "windows", head_seq: v.enroll.head_seq, head_hash: v.enroll.head_hash, approver_public_key: a.ed25519_pub_b64,
        challenge_nonce: b64(unhex(v.enroll.challenge_nonce_hex)), challenge_mode: "pin6", supports_pin6: true, auto_eligible: true,
        status: "pending", expires_at: t + 600, created_at: t,
      });
      return;
    }
    const [mac, win, vps, phone] = await Promise.all([generateKey("Ed25519"), generateKey("Ed25519"), generateKey("Ed25519"), generateKey("Ed25519")]);
    signer = mac;
    candidates.set(phone.pub, phone);
    const me = await loadIdentity(accountId);
    await append(await signEntry({
      v: 1, account_id: accountId, seq: 0, prev_hash: "", op: "genesis",
      subject: { public_key: mac.pub, kind: "device", device_id: "dev-mac", label: "Mac Studio", platform: "mac" },
      scopes: ["read", "operate"], targets: "*", policy: { require_approval: true }, ts: t - 86400 * 30, signer: mac.pub,
    }, mac.privateKey));
    await add({ public_key: win.pub, kind: "device", device_id: "dev-win", label: "Windows-Lenovo", platform: "windows" });
    await add({ public_key: vps.pub, kind: "device", device_id: "dev-vps", label: "腾讯云 VPS", platform: "linux" });
    await add({ public_key: me.pub, kind: "client", label: "这台浏览器", platform: "web" });
    devices.push(
      await cloudDevice("dev-mac", mac.pub, "Mac Studio", "mac", true, [{ kind: "lan", url: "http://192.168.1.20:8787" }]),
      await cloudDevice("dev-win", win.pub, "Windows-Lenovo", "windows", true, [{ kind: "tailscale", url: "http://100.88.12.7:8787" }]),
      await cloudDevice("dev-vps", vps.pub, "腾讯云 VPS", "linux", false, [{ kind: "direct", url: "https://vps.example.com" }], 7200),
    );
    requests.push(await request(phone.pub, "iPhone 15 · Safari", "ios", "client"));
  })().catch((e) => console.warn("账号演示数据初始化失败", e));
  // The demo's second device signs locally, like the real requesting endpoint.
  window.addEventListener("demo.enroll.input", async (event) => {
    const {id, pin} = (event as CustomEvent).detail;
    const r = requests.find((r) => r.id === id);
    const device = r && candidates.get(r.public_key);
    if (!r?.approver_public_key || !r.challenge_nonce || !device) return;
    const tag = await computePin6Tag(id, device.pub, r.approver_public_key, head, r.challenge_nonce, pin);
    r.verify_attempts = (r.verify_attempts ?? 0) + 1;
    r.response_proof = {
      pin_tag: b64(tag),
      sig: await sign(device.privateKey, ...pin6SigParts(id, r.challenge_nonce, r.verify_attempts, tag)),
      attempt: r.verify_attempts,
    };
    await refreshDirectory();
    await refreshDirectory();
  });
  const handler = async (method: string, path: string, body?: unknown) => {
    await ready;
    await wait(120);
    const b = (body ?? {}) as Record<string, any>;
    const p = path.split("?")[0];
    if (p === "/api/cp/providers") {
      const providers = (["wechat", "qq", "google", "email"] as const).map((id) => ({ id, enabled: true, mode: id === "email" ? "otp" as const : "oauth" as const }));
      return { providers, control_plane_url: "https://serviceagent.bbfss.net", desktop_download_url: "https://example.com/serviceagent/download" };
    }
    if (p === "/api/auth/email/send") {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.email ?? ""))) throw accountErr("INVALID_EMAIL", 400);
      return { ok: true, challenge_id: "chl-" + Date.now(), expires_in: 300, cooldown: 60 };
    }
    if (p === "/api/auth/email/verify") {
      if (b.code !== "12345678") throw accountErr("INVALID_CODE", 400);
      const email = String(b.email).trim().toLowerCase();
      if (email === "taken@example.com") throw accountErr("EMAIL_EXISTS_USE_EXISTING_LOGIN", 409);
      if (signedIn) {
        if (!identities.some((i) => i.provider === "email" && i.email === email))
          identities.push({ id: "idn-" + Date.now(), provider: "email", subject_masked: maskEmail(email), email, created_at: now() });
      } else {
        signedIn = true;
        if (!identities.some((i) => i.email === email)) {
          account.contact_email = email;
          identities[0] = { ...identities[0], email, subject_masked: maskEmail(email) };
        }
      }
      return { ok: true };
    }
    if (p === "/api/auth/logout") {
      signedIn = false;
      return { ok: true };
    }
    if (!signedIn) throw accountErr("UNAUTHORIZED", 401);
    if (p === "/api/cp/me") return { account: { ...account }, identities: [...identities] };
    if (p === "/api/cp/devices") return { devices: [...devices] };
    if (p === "/api/cp/fleet/log" && method === "GET") return { entries: [...entries], head_seq: head.seq, head_hash: head.hash };
    if (p === "/api/cp/fleet/log") {
      await append(b as FleetEntryBody);
      if (b.op === "remove") {
        const i = devices.findIndex((d) => d.public_key === b.subject?.public_key);
        if (i >= 0) devices.splice(i, 1);
      }
      return { ok: true, head_seq: head.seq, head_hash: head.hash };
    }
    if (p === "/api/cp/fleet/requests" && method === "POST") {
      const r = await request(b.public_key, b.name, b.platform, b.kind, b.device_id);
      if (waiting) {
        r.approver_public_key = v.identities.approver.ed25519_pub_b64;
        r.challenge_nonce = b64(crypto.getRandomValues(new Uint8Array(16)));
        r.challenge_mode = "pin6";
        live.delete(r.id);
      }
      requests.push(r);
      return {request_id: r.id, id: r.id, expires_at: r.expires_at};
    }
    if (p === "/api/cp/fleet/requests") {
      const pending = requests.filter((r) => r.status === "pending");
      return { requests: pending.map((r) => (live.has(r.id) ? { ...r, head_seq: head.seq, head_hash: head.hash, expires_at: now() + 300 } : { ...r })) };
    }
    const m = /^\/api\/cp\/fleet\/requests\/([^/]+)\/(challenge|resolve|respond|reject-pin)$/.exec(p);
    if (m) {
      const r = requests.find((x) => x.id === decodeURIComponent(m[1]) && x.status === "pending");
      if (!r) throw accountErr("REQUEST_UNAVAILABLE", 409);
      if (m[2] === "challenge") {
        Object.assign(r, { head_seq: head.seq, head_hash: head.hash, approver_public_key: b.approver_public_key, challenge_nonce: b.challenge_nonce, challenge_mode: b.mode ?? "qr", expires_at: now() + 300 });
        live.delete(r.id);
        return { ok: true };
      }
      if (m[2] === "respond" && waiting) {
        r.verify_attempts = (r.verify_attempts ?? 0) + 1;
        if (await verifyPin6Response(r.id, r.public_key, r.approver_public_key!, head, r.challenge_nonce!, "482916",
            {pin_tag: b.pin_tag, sig: b.sig, attempt: b.attempt ?? r.verify_attempts})) {
          await append(v.fleet.add_entry as FleetEntryBody);
          r.status = "approved";
        } else if (r.verify_attempts === 3) {
          r.status = "denied";
          recordPinRejected(r.id, 0);
        }
        return {ok: true, attempt: r.verify_attempts};
      }
      if (m[2] === "reject-pin") {
        r.response_proof = null;
        if (r.verify_attempts === 3) r.status = "denied";
        return {ok: true, denied: r.status === "denied", attempts_left: 3 - (r.verify_attempts ?? 0)};
      }
      if (b.status === "approved") {
        await append(b.fleet_entry as FleetEntryBody);
        r.status = "approved";
        if (r.kind === "device" && r.device_id) devices.push(await cloudDevice(r.device_id, r.public_key, r.name, r.platform, true, []));
      } else r.status = "denied";
      return { ok: true };
    }
    if (p === "/api/cp/enroll-tokens") return { enroll_token: b64(crypto.getRandomValues(new Uint8Array(32))), expires_at: now() + 900 };
    if (p === "/api/auth/device/lookup") {
      // 演示：以 0000 开头的设备码视为无效或已过期
      const code = String(new URLSearchParams(path.split("?")[1] ?? "").get("user_code") ?? "");
      if (!/^[0-9A-Z]{8}$/.test(code) || code.startsWith("0000")) throw accountErr("INVALID_CODE", 404);
      return { user_code: code, device_name: "VPS · 新加坡", platform: "linux", created_at: now() - 40, expires_at: now() + 560, status: "pending" };
    }
    if (p === "/api/auth/device/approve") {
      if (!/^[0-9A-Z]{8}$/.test(String(b.user_code ?? ""))) throw accountErr("INVALID_CODE", 400);
      if (b.decision === "approve") {
        // 服务器拿到账号会话后，会像其他新设备一样申请入组
        setTimeout(async () => {
          const k = await generateKey("Ed25519");
          candidates.set(k.pub, k);
          requests.push(await request(k.pub, "VPS · 新加坡", "linux", "device", "dev-vps-" + Math.random().toString(36).slice(2, 6)));
          await refreshDirectory().catch(() => {});
        }, 1500);
      }
      return { ok: true };
    }
    const idn = /^\/api\/auth\/identities\/(.+)$/.exec(p);
    if (idn && method === "DELETE") {
      if (identities.length <= 1) throw accountErr("LAST_IDENTITY", 409);
      const i = identities.findIndex((x) => x.id === decodeURIComponent(idn[1]));
      if (i >= 0) identities.splice(i, 1);
      return { ok: true };
    }
    throw accountErr("NOT_FOUND", 404);
  };
  configureAccountRuntime({
    // 快捷登录不离开页面：模拟第三方授权完成后回到这里
    navigate: (url) => {
      const m = /oauth\/(wechat|qq|google)\/start\?intent=(login|link)/.exec(url);
      if (!m) return;
      const provider = m[1] as ProviderId;
      setTimeout(() => {
        if (!identities.some((i) => i.provider === provider)) {
          identities.push({
            id: "idn-" + provider, provider, created_at: now(),
            subject_masked: provider === "google" ? "demo***@gmail.com" : "o_***" + Math.random().toString(16).slice(2, 6),
            email: provider === "google" ? "demo.rider@gmail.com" : null,
          });
        }
        signedIn = true;
        void refreshDirectory().catch(() => {});
      }, 500);
    },
  });
  installAccountMock(handler);
  await ready;
}

// ---------------------------------------------------------------- 更新
// ?update=current 已是最新 / manual 需手动更新 / rollback 更新后回滚 / broken 回滚失败；默认可以一键更新并成功

const UPDATE_DEMO = new URLSearchParams(location.search).get("update") ?? "";
const demoCommit = (seed: string) => seed.repeat(40).slice(0, 40);
const updateTarget = { version: "0.4.0", commit: demoCommit("b7e2") };
const updateState: UpdateSnapshot = {
  current: { version: "0.3.0", commit: demoCommit("8189"), dirty: false, epoch: "mock-1" },
  disk_commit: demoCommit("8189"),
  latest: {
    ...updateTarget, behind: 3,
    changes: [
      { commit: updateTarget.commit, subject: "feat: 会话列表支持批量标记已读" },
      { commit: demoCommit("5c01"), subject: "fix: 修复知识库分类排序" },
      { commit: demoCommit("93fa"), subject: "perf: 加快客户表加载" },
    ],
  },
  desktop_release: { version: "0.4.0", tag: "v0.4.0", url: "https://github.com/example/serviceagent/releases/tag/v0.4.0" },
  checked_at: Date.now() / 1000, checking: false, check_error: null,
  apply: { mode: "systemd", ready: true, blockers: [], command: null, service_name: "serviceagent.service", web_notice: null },
  job: null,
};
if (UPDATE_DEMO === "current") {
  updateState.latest = { version: "0.3.0", commit: updateState.current.commit!, behind: 0, changes: [] };
  updateState.desktop_release = { version: "0.3.0", tag: "v0.3.0", url: "https://github.com/example/serviceagent/releases/tag/v0.3.0" };
  updateState.apply.ready = false;
}
if (UPDATE_DEMO === "manual") updateState.apply = {
  ...updateState.apply, mode: "manual", ready: false, service_name: null,
  blockers: [{ code: "LOCAL_CHANGES", message: "已跟踪文件有本地修改" }, { code: "UNMANAGED", message: "需要手动重启服务" }],
  command: "git merge --ff-only origin/main",
};
function updateSnapshot(check: boolean): UpdateSnapshot {
  if (check) updateState.checked_at = Date.now() / 1000;
  return structuredClone(updateState);
}
function applyUpdate(body: UpdateApplyRequest): UpdateJob {
  const { current, latest, job: last } = updateState;
  if (last?.request_id === body.request_id) return structuredClone(last);
  if (last && !last.finished_at) throw new ApiError(409, "UPDATE_RUNNING", "UPDATE_RUNNING", { job: structuredClone(last) });
  const conflict = (code: string) => new ApiError(409, code, code, { current, latest, blockers: updateState.apply.blockers, snapshot: updateSnapshot(false) });
  if (body.expected_current !== current.commit) throw conflict("CURRENT_CHANGED");
  if (body.target === current.commit) throw conflict("ALREADY_CURRENT");
  if (body.target !== latest?.commit) throw conflict("TARGET_MOVED");
  if (!updateState.apply.ready) throw conflict("UPDATE_BLOCKED");
  const at = () => Date.now() / 1000;
  const job: UpdateJob = {
    id: "job-" + body.request_id.slice(0, 8), request_id: body.request_id, from_commit: current.commit, from_version: current.version,
    target_commit: body.target, target_version: latest.version, phase: "preparing", error: null, error_code: null, web_notice: null,
    started_at: at(), updated_at: at(), finished_at: null,
  };
  updateState.job = job;
  const move = (ms: number, phase: UpdatePhase, extra: () => void = () => {}) => setTimeout(() => {
    job.phase = phase;
    job.updated_at = at();
    extra();
  }, ms);
  move(3000, "draining");
  move(6000, "switching");
  const error = UPDATE_DEMO === "rollback" || UPDATE_DEMO === "broken" ? "Service health check failed" : null;
  move(10000, UPDATE_DEMO === "rollback" ? "rolled_back" : UPDATE_DEMO === "broken" ? "rollback_failed" : "succeeded", () => {
    job.error = error;
    job.finished_at = at();
    current.epoch = "mock-" + job.id;
    if (error) return;
    Object.assign(current, updateTarget);
    updateState.disk_commit = updateTarget.commit;
    updateState.apply.ready = false;
  });
  return structuredClone(job);
}

/** 本标签页的演示服务端：刷新后保留审阅结果及其写入目标。 */
function resumeDemoReviews() {
  const key = "demo-reviews.v1." + VARIANT;
  function snapshot() {
    const proposals = proposalProposals.filter(p => p.boss_ack_at !== null || p.status !== "open");
    const accepted = proposals.filter(p => p.status === "accepted");
    const customers = [...customerOutcomes.values()].flatMap(outcome => {
      const c = contacts.get(outcome.contact_id);
      return c ? [{...outcome, status:c.status, handoffs:c.handoffs, draft:activeMockDraft(outcome.contact_id)}] : [];
    });
    return {proposals, customers,
      docs:wiki.filter(doc => accepted.some(p => p.applied_patch?.wiki_path === doc.path)),
      skills:skills.filter(skill => accepted.some(p => p.applied_patch?.skill_id === skill.id)),
      versions:accepted.flatMap(p => {
        const field = FIELD_OF[p.target], version = personas.get(p.persona_id)?.versions[p.persona_version];
        return field && version ? [{id:p.persona_id, version:p.persona_version, field, text:version[field]}] : [];
      }),
    };
  }
  const raw = sessionStorage.getItem(key);
  if (raw) {
    const saved: ReturnType<typeof snapshot> = JSON.parse(raw);
    for (const p of saved.proposals) {
      const current = proposalProposals.find(x => x.id === p.id);
      if (current) Object.assign(current,p);
      else {proposalProposals.push(p); proposalPropId = Math.max(proposalPropId,p.id+1);}
    }
    for (const doc of saved.docs) {
      const current = wiki.find(x => x.path === doc.path);
      if (current) Object.assign(current,doc); else wiki.push(doc);
    }
    for (const skill of saved.skills) {
      const current = skills.find(x => x.id === skill.id);
      if (current) Object.assign(current,skill); else skills.push(skill);
    }
    for (const {id,version,field,text} of saved.versions) {
      const target = personas.get(id)?.versions[version];
      if (target) target[field] = text;
    }
    for (const {status,handoffs,draft,...outcome} of saved.customers) {
      const c = contacts.get(outcome.contact_id);
      if (!c) continue;
      Object.assign(c,{status,handoffs});
      for (const d of mockDrafts.values()) if (d.contact_id === outcome.contact_id) d.consumed = true;
      if (draft) mockDrafts.set(draft.id,{...draft,consumed:false});
      customerOutcomes.set(outcome.contact_id,outcome);
    }
  }
  window.addEventListener("pagehide", () => sessionStorage.setItem(key, JSON.stringify(snapshot())), {once:true});
}

export async function enableMock() {
  resumeDemoReviews();
  installMock((method, path, body) => handle(method, path, body));
  // 演示：40 秒后一位新客户发来消息；冷启动演示保持空白
  if (VARIANT !== "empty") setTimeout(() => {
    handle("POST", "/api/inbound", { name: TEXT.newName, text: TEXT.newText }).catch(() => {});
  }, 40000);
  await installAccountDemo(new URLSearchParams(location.search).get("enroll") === "wait");
}
