// 演示数据：dev 模式下 ?mock=1 启用，后端不可用时也能渲染全部界面
import {
  ApiError,
  emit,
  installMock,
  type Annotation,
  type AnnotationEdit,
  type Contact,
  type Agent,
  type ModelService,
  type EmbeddingService,
  type Plugin,
  type Skill,
  type ConvStatus,
  type FieldSpec,
  type Job,
  type Message,
  type ToolDef,
} from "./core";

const now = () => Math.floor(Date.now() / 1000);
const T = now();

const schema: FieldSpec[] = [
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
];

type Rec = { meta: Record<string, any>; body: string; status: ConvStatus; unread: number; updated_at: number; handoffs: Contact["handoffs"] };
const contacts = new Map<string, Rec>();
const messages: Message[] = [];
const mockAnnotations: Annotation[] = [];
const mockDrafts = new Map<string, { id: string; contact_id: string; text: string; consumed: boolean }>();
let mid = 1;
let hid = 1;
let annId = 1;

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
    tags: c.meta.tags,
  };
}

function addContact(meta: Record<string, any>, status: ConvStatus, unread = 0) {
  contacts.set(meta.id, {
    meta: { tags: [], has_ebike: false, health_cert: false, ...meta },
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
addContact({ id: "c004", name: "赵磊", phone: "18600002222", channel: "qq", stage: "已推荐岗位", city: "杭州", district: "滨江区", address: "滨江区长河街道", age: 24, has_ebike: true, health_cert: true, experience: "闪送 1 年", intended_job: "专送早班", shift: "早班" }, "bot");
addContact({ id: "c005", name: "周敏", phone: "15000003333", channel: "wechat", stage: "已入职", city: "杭州", district: "萧山区", address: "萧山区市心中路", age: 35, has_ebike: true, health_cert: true, experience: "3 年", intended_job: "站点骑手", shift: "全职", tags: ["已入职"] }, "resolved");
addContact({ id: "c006", name: "Kevin", phone: "", channel: "web", stage: "流失", city: "上海", district: "徐汇区", address: "", age: 29, experience: "", shift: "兼职" }, "resolved");
addContact({ id: "c007", name: "孙大伟", phone: "13600004444", channel: "wechat", stage: "沟通中", city: "杭州", district: "余杭区", address: "余杭区未来科技城", age: 30, has_ebike: false, health_cert: false, experience: "外卖 3 个月", shift: "兼职" }, "bot");

msg("c001", "customer", "你好，请问上城区还招骑手吗？", 3600 * 3);
msg("c001", "agent", "您好王师傅！上城区目前有 2 个专送岗位在招，近江、望江附近都有站点。方便说下您平时住在哪一带吗？", 3600 * 3 - 30);
msg("c001", "customer", "我住近江家园", 3600 * 3 - 120);
msg("c001", "system", "check_job_available：2 个在招岗位", 3600 * 3 - 110, "event", { event: "tool", name: "check_job_available", arguments: { near: "杭州市上城区近江家园", city: "杭州" }, ok: true, result: "2 个在招岗位：上城望江站 专送全职（1.2 km）、近江 早班专送（2.0 km）" });
msg("c001", "agent", "离您最近的是「上城望江站 专送全职」，约 1.2 km，月薪 8000–12000，还剩 3 个名额。另一个是「近江 早班专送」，约 2.0 km。需要我把详细介绍发您吗？", 3600 * 3 - 100);
msg("c001", "customer", "发一下吧，押金要交多少？", 600);
msg("c001", "agent", "这两个岗位都不收押金，电动车可以自带，也可以站点租赁（每月 300 元左右）。", 590);
msg("c001", "system", "", 580, "event", { event: "tool", name: "send_message", arguments: { text: "岗位介绍" }, ok: true });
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

const jobs: Job[] = [
  { id: "hz-sc-01", title: "上城望江站 专送全职", company: "美团专送 · 望江站", city: "杭州", district: "上城区", address: "上城区望江东路 128 号", location: "120.196,30.236", salary: "8000–12000 元/月", headcount: 10, filled: 7, remaining: 3, status: "open", requirements: ["18–50 岁", "健康证", "熟悉周边路况"], tags: ["无押金", "包住"], updated: "2026-11-19", body: "## 岗位说明\n\n- 每天 10 小时，月休 4 天\n- 单价 6.5 元起，冲单奖励另计\n\n## 福利\n\n- 提供宿舍（4 人间）\n- 意外险站点承担" },
  { id: "hz-sc-02", title: "近江 早班专送", company: "饿了么 · 近江站", city: "杭州", district: "上城区", address: "上城区近江路 55 号", location: "", salary: "6000–9000 元/月", headcount: 6, filled: 2, remaining: 4, status: "open", requirements: ["有电动车优先"], tags: ["早班"], updated: "2026-11-18", body: "早班 6:30–14:30，适合想下午有空的骑手。" },
  { id: "hz-xh-01", title: "文三路 兼职晚班", company: "美团众包 · 文三站", city: "杭州", district: "西湖区", address: "西湖区文三路 300 号", location: "", salary: "按单 5–8 元", headcount: 20, filled: 18, remaining: 2, status: "open", requirements: ["每周至少 3 晚"], tags: ["兼职", "学生友好"], updated: "2026-11-20", body: "18:00–22:00 高峰时段，按单计费，周结。" },
  { id: "hz-bj-01", title: "滨江 站点骑手", company: "顺丰同城 · 长河站", city: "杭州", district: "滨江区", address: "滨江区长河路 590 号", location: "", salary: "7000–10000 元/月", headcount: 8, filled: 8, remaining: 0, status: "paused", requirements: ["1 年以上经验"], tags: [], updated: "2026-11-10", body: "名额已满，暂停招聘。" },
  { id: "hz-yh-01", title: "未来科技城 全职专送", company: "美团专送 · 梦想小镇站", city: "杭州", district: "余杭区", address: "余杭区文一西路 1818 号", location: "", salary: "9000–13000 元/月", headcount: 15, filled: 4, remaining: 11, status: "open", requirements: ["健康证", "有电动车"], tags: ["急招", "高单价"], updated: "2026-11-21", body: "园区订单密集，日均 60 单以上。" },
  { id: "hz-gs-01", title: "拱墅 夜宵专送", company: "美团专送 · 大关站", city: "杭州", district: "拱墅区", address: "拱墅区大关路 100 号", location: "", salary: "面议", headcount: null, filled: null, remaining: null, status: "open", requirements: ["能上夜班"], tags: ["夜班"], updated: "2026-11-21", body: "名额待和站点确认。" },
  { id: "sh-xh-01", title: "徐汇 午高峰兼职", company: "饿了么 · 漕河泾站", city: "上海", district: "徐汇区", address: "徐汇区宜山路 700 号", location: "", salary: "按单 7–10 元", headcount: 12, filled: 12, remaining: 0, status: "closed", requirements: [], tags: ["兼职"], updated: "2026-10-30", body: "已结束招聘。" },
];

const wiki = [
  { path: "general/faq.md", title: "常见问题", category: "general", body: "# 常见问题\n\n## 押金\n\n合作站点**均不收押金**，租车押金另计。\n\n## 工资发放\n\n每月 15 日发放上月工资。\n\n## 保险\n\n站点统一购买意外险。" },
  { path: "general/health-cert.md", title: "健康证办理", category: "general", body: "# 健康证办理\n\n1. 携带身份证到区疾控中心\n2. 体检约 50 元\n3. 3–5 个工作日出证" },
  { path: "general/script.md", title: "沟通话术", category: "general", body: "# 沟通话术\n\n> 先问住址，再推荐最近岗位。\n\n- 不承诺预支工资\n- 涉及合同、纠纷立即转人工" },
  ...jobs.map((j) => ({ path: `jobs/${j.id}.md`, title: j.title, category: "jobs", body: j.body })),
];

const params = (props: Record<string, any>, required: string[] = []) => ({ type: "object", properties: props, required });
const tools: ToolDef[] = [
  { type: "function", writes: false, function: { name: "check_job_available", description: "按骑手住址查询附近在招岗位，返回剩余名额与距离。", parameters: params({ job_id: { type: "string", description: "只查这个岗位编号" }, city: { type: "string", description: "城市" }, near: { type: "string", description: "骑手的住址或常驻位置" }, max_km: { type: "number" }, shift: { type: "string", description: "全职 / 兼职 / 早班 / 晚班 / 不限" }, limit: { type: "integer", default: 5, minimum: 1, maximum: 50 } }) } },
  { type: "function", writes: false, function: { name: "search_wiki", description: "检索知识库。", parameters: params({ query: { type: "string" }, top_k: { type: "integer", default: 5 }, category: { type: ["string", "null"], enum: ["jobs", "general", null] } }, ["query"]) } },
  { type: "function", writes: true, function: { name: "send_message", description: "给当前骑手发送一条消息。", parameters: params({ text: { type: "string", description: "纯文本内容，换行会拆成多条气泡" }, contact_id: { type: "string", description: "骑手编号，省略则为当前对话骑手" } }, ["text"]) } },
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
type MockPersona = { name: string; description: string; versions: Record<string, { persona: string; playbook: string }> };
const personas = new Map<string, MockPersona>(agents.map((a) => [a.id, { name: a.name, description: "", versions: { v0: { persona: a.persona, playbook: a.playbook } } }]));
const personaVersions = (p: MockPersona) => Object.keys(p.versions).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
const personaOut = (id: string, version?: string) => {
  const p = personas.get(id);
  if (!p) throw new ApiError(404, "人格不存在");
  const versions = personaVersions(p);
  const ver = version || versions[versions.length - 1];
  if (!p.versions[ver]) throw new ApiError(422, "人格版本不存在");
  const users = agents.filter((a) => a.persona_id === id).map((a) => ({ id: a.id, name: a.name, avatar: a.avatar, version: a.persona_version }));
  return { id, name: p.name, description: p.description, versions, users, version: ver, ...p.versions[ver] };
};
const withPersona = (a: Agent): Agent => {
  const p = a.persona_id ? personas.get(a.persona_id) : undefined;
  const text = p && a.persona_version ? p.versions[a.persona_version] : undefined;
  return { ...a, persona_name: p?.name ?? null, persona: text?.persona ?? "", playbook: text?.playbook ?? "" };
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
    schema,
    conversation: { contact_id: id, agent_id: assigned(id), channel: c.meta.channel, status: c.status, unread: c.unread, updated_at: c.updated_at },
    handoffs: c.handoffs,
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

function aiReply(cid: string, delay = 900) {
  setTimeout(() => {
    const c = contacts.get(cid);
    if (!c || c.status !== "bot") return;
    push({ contact_id: cid, role: "agent", kind: "text", text: "收到～我查一下离您最近的在招岗位，稍等。", meta: {} });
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

async function handle(method: string, url: string, body: any): Promise<unknown> {
  await wait(120);
  const u = new URL(url, location.origin);
  const p = u.pathname;
  const q = u.searchParams;
  let m: RegExpMatchArray | null;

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
    if (!fresh.persona_id || !template && !body.persona_id) {
      personas.set(fresh.id, { name: fresh.name, description: "", versions: { v0: { persona: "", playbook: "" } } });
      fresh.persona_id = fresh.id;
      fresh.persona_version = "v0";
    }
    if (fresh.default) agents.forEach((a) => { a.default = false; });
    agents.push(fresh);
    return withPersona(fresh);
  }
  if ((m = p.match(/^\/api\/agents\/([^/]+)$/))) {
    const index = agents.findIndex((a) => a.id === decodeURIComponent(m![1]));
    if (index < 0) throw new ApiError(404, "员工不存在");
    const agent = agents[index];
    if (method === "DELETE") {
      if (agent.default) throw new ApiError(409, "默认员工不可删除");
      agents.splice(index, 1);
      for (const [id, owner] of assignments) if (owner === agent.id) assignments.set(id, defaultAgent().id);
      return { ok: true };
    }
    if (method === "PATCH") {
      if (body.default) agents.forEach((a) => { a.default = false; });
      agents[index] = { ...agent, ...body };
    }
    return withPersona(withCount(agents[index]));
  }
  if (p === "/api/personas") {
    if (method === "GET") return [...personas.keys()].map((id) => { const { version: _v, persona: _p, playbook: _b, ...rest } = personaOut(id); return rest; });
    const id = `p-${crypto.randomUUID().slice(0, 6)}`;
    const src = body.from ? personaOut(body.from.id, body.from.version) : null;
    personas.set(id, { name: body.name, description: body.description ?? "", versions: { v0: { persona: src?.persona ?? body.persona ?? "", playbook: src?.playbook ?? body.playbook ?? "" } } });
    return personaOut(id);
  }
  if ((m = p.match(/^\/api\/personas\/([^/]+)(?:\/versions(?:\/([^/]+))?)?$/))) {
    const id = decodeURIComponent(m[1]);
    const persona = personas.get(id);
    if (!persona) throw new ApiError(404, "人格不存在");
    if (p.endsWith("/versions") && method === "POST") {
      const vers = personaVersions(persona);
      const from = body.from_version || vers[vers.length - 1];
      const next = `v${Number(vers[vers.length - 1].slice(1)) + 1}`;
      persona.versions[next] = { ...persona.versions[from] };
      return personaOut(id, next);
    }
    if (m[2] && method === "PUT") {
      const ver = decodeURIComponent(m[2]);
      persona.versions[ver] = { ...persona.versions[ver], ...body };
      return personaOut(id, ver);
    }
    if (method === "PATCH") Object.assign(persona, body);
    if (method === "DELETE") {
      if (agents.some((a) => a.persona_id === id)) throw new ApiError(409, "有员工在用这个人格");
      personas.delete(id);
      return { ok: true };
    }
    return personaOut(id, q.get("version") ?? undefined);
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

  if (p === "/api/health") return { llm: true, amap: false, workspace: "examples/workspace" };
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
      schema,
      rows: [...contacts.entries()].map(([id, c]) => {
        const h = c.handoffs[c.handoffs.length - 1];
        return { ...convRow(id, c), meta: c.meta, handoff: h ? { reason: h.reason, urgency: h.urgency, created_at: h.created_at } : null };
      }).sort((a, b) => b.updated_at - a.updated_at),
    };
  }
  if (p === "/api/contacts" && method === "POST") {
    const id = `c${String(contacts.size + 1).padStart(3, "0")}`;
    addContact({ id, name: body.name, phone: body.phone ?? "", channel: body.channel ?? "web", city: body.city ?? "", stage: "新线索" }, "bot");
    contacts.get(id)!.updated_at = now();
    emit({ type: "contact", contact_id: id });
    return contactOut(id);
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)$/))) {
    const id = decodeURIComponent(m[1]);
    if (method === "DELETE") {
      contacts.delete(id);
      for (let i = messages.length - 1; i >= 0; i--) if (messages[i].contact_id === id) messages.splice(i, 1);
      emit({ type: "contact", contact_id: id, deleted: true });
      return null;
    }
    if (method === "PATCH") {
      const c = contacts.get(id)!;
      for (const [k, v] of Object.entries(body.updates as Record<string, unknown>)) {
        const spec = schema.find((s) => s.name === k);
        if (!spec || !spec.editable) throw new ApiError(422, `字段 ${k} 不可修改`);
        if (spec.type === "int" && v !== null && v !== "" && !Number.isInteger(Number(v))) throw new ApiError(422, `${spec.label} 需要整数`);
        if (k === "phone" && v && !/^1\d{10}$/.test(String(v))) throw new ApiError(422, "手机号格式不正确");
        c.body += `\n- ${new Date().toLocaleDateString()} human：${k} ${JSON.stringify(c.meta[k] ?? "")} → ${JSON.stringify(v)}`;
        c.meta[k] = spec.type === "int" && v !== "" && v !== null ? Number(v) : v;
      }
      setTimeout(() => emit({ type: "contact", contact_id: id }));
    }
    return contactOut(id);
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/messages$/))) {
    const id = decodeURIComponent(m[1]);
    if (method === "POST") {
      const sent = String(body.text).split(/\n+/).filter(Boolean).map((t) => push({ contact_id: id, role: "human", kind: "text", text: t, meta: {} }));
      if (body.draft_id) {
        const d = mockDrafts.get(String(body.draft_id));
        if (d && !d.consumed && d.contact_id === id && d.text.trim() !== String(body.text).trim()) {
          d.consumed = true;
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
            sample: { v: 1, context: [], rejected: d.text, chosen: sent.map((x) => x.text).join("<sep>"), edit_ratio: 0.3, tool_trace: [], redaction: {} },
            sample_sha: `mock-${d.id}`,
            agent_id: assigned(id),
            persona_id: assigned(id),
            persona_version: "v0",
            provider: "local",
            model: "Qwen3-8B",
            base_model: "Qwen3-8B",
            lora: null,
            prompt_sha: "mock00000000",
            dream_status: "pending",
            dream_run_id: null,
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
    c.status = body.status;
    if (body.awaiting_handoff) {
      const handoff = { id: mid++, contact_id: id, reason: "客服将会话放回待人工", urgency: "normal" as const, created_at: now() };
      c.handoffs.push(handoff);
      emit({ type: "handoff", contact_id: id, handoff });
      return contactOut(id);
    }
    const hadOpen = c.handoffs.length > 0;
    c.handoffs = [];
    emit({ type: "conversation", contact_id: id, status: c.status });
    if (hadOpen) emit({ type: "handoff", contact_id: id, resolved: true });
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
        has_rewrite: hasRewrite,
        dpo_eligible: hasRewrite,
        ineligible_reason: hasRewrite ? null : "no_rewrite",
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
      has_rewrite: hasRewrite,
      dpo_eligible: hasRewrite,
      ineligible_reason: hasRewrite ? null : "no_rewrite",
      sample: { v: 1, context: [], rejected: msgObj.text, chosen: hasRewrite ? msgObj.text : null, edit_ratio: hasRewrite ? 0.2 : 0, tool_trace: [], redaction: {} },
      sample_sha: `mock-${turnKey}`,
      agent_id: assigned(cid),
      persona_id: assigned(cid),
      persona_version: "v0",
      provider: "local",
      model: "Qwen3-8B",
      base_model: "Qwen3-8B",
      lora: null,
      prompt_sha: "mock00000000",
      dream_status: "pending",
      dream_run_id: null,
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
  if ((m = p.match(/^\/api\/annotations\/(\d+)$/)) && method === "DELETE") {
    const aid = Number(m[1]);
    const item = mockAnnotations.find((a) => a.id === aid && !a.deleted_at);
    if (!item) throw new ApiError(404, "标注不存在");
    item.deleted_at = now();
    emit({ type: "annotation", contact_id: item.contact_id, deleted: aid });
    return null;
  }
  if ((m = p.match(/^\/api\/contacts\/([^/]+)\/agent\/draft$/))) {
    await wait(500);
    const cid = decodeURIComponent(m[1]);
    const draft = "您好！这边预支工资需要站长审批，我已经帮您转给站长，稍后会有专人联系您，请保持电话畅通。";
    const draftId = `d-${crypto.randomUUID().slice(0, 8)}`;
    mockDrafts.set(draftId, { id: draftId, contact_id: cid, text: draft, consumed: false });
    return { draft, draft_id: draftId };
  }
  if (p === "/api/inbound") {
    let id = body.contact_id;
    if (!id) {
      id = `c${String(contacts.size + 1).padStart(3, "0")}`;
      addContact({ id, name: body.name || "新骑手", channel: "web", stage: "新线索", city: "杭州" }, "bot");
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
  if (p === "/api/wiki") return wiki.map(({ path, title, category }) => ({ path, title, category }));
  if (p === "/api/wiki/doc") {
    const d = wiki.find((w) => w.path === q.get("path"));
    if (!d) throw new ApiError(404, "文档不存在");
    return { path: d.path, meta: { title: d.title, category: d.category }, body: d.body };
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
      const parts = String(args.text).split(/\n+/).filter(Boolean);
      parts.forEach((t) => push({ contact_id: cid, role: "human", kind: "text", text: t, meta: {} }));
      return { ok: true, result: { sent: true, contact_id: cid, bubbles: parts.length } };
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

export function enableMock() {
  installMock((method, path, body) => handle(method, path, body));
  // 演示：40 秒后一位新骑手发来消息
  setTimeout(() => {
    handle("POST", "/api/inbound", { name: "刘洋", text: "你好，滨江这边还招人吗？" }).catch(() => {});
  }, 40000);
}
