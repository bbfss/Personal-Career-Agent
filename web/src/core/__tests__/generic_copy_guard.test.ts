// 通用页面和核心模块不得写死招聘或客服业务词；业务词只能来自工作区数据或岗位模块
import { describe, expect, it } from "vitest";

const sources = import.meta.glob("../../**/*.{ts,tsx,css}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const WORDS = /骑手|招聘|入职|美团|饿了么|老板|客服|站长/;
/** 允许出现业务词的文件；值为 true 表示整个文件，正则表示只允许匹配到的片段 */
const ALLOWED: Record<string, true | RegExp> = {
  "pages/Progress.tsx": true, // 历史开发记录，不改写
  "pages/Jobs.tsx": true, // 岗位模块
  "mock.ts": true, // 岗位演示数据
  "core/workspace.ts": /\/\/ -+ 旧服务端回退\n[\s\S]*?(?=\n\/\/ -{10,})/, // 旧版回退适配器
};
const files = Object.entries(sources)
  .map(([path, text]) => [path.startsWith("../../") ? path.slice(6) : path.startsWith("../") ? "core/" + path.slice(3) : "core/__tests__/" + path.slice(2), text] as const)
  .filter(([path]) => !path.includes("__tests__"));

describe("generic wording", () => {
  it("scans the whole source tree", () => {
    const paths = files.map(([p]) => p);
    for (const expected of ["App.tsx", "ui.tsx", "toolMeta.ts", "index.css", "core/workspace.ts", "pages/Boss.tsx", "pages/Profile.tsx", "pages/Fields.tsx", "pages/Wiki.tsx"])
      expect(paths).toContain(expected);
    for (const allowed of Object.keys(ALLOWED)) expect(paths).toContain(allowed);
    expect(paths.length).toBeGreaterThan(35);
  });
  it("keeps recruiting words out of generic pages and core modules", () => {
    const hits: string[] = [];
    for (const [path, text] of files) {
      const rule = ALLOWED[path];
      if (rule === true) continue;
      if (rule) expect(text, `${path} 的允许片段`).toMatch(rule);
      (rule ? text.replace(rule, (m) => m.replace(/[^\n]/g, "")) : text).split("\n").forEach((line, i) => {
        if (WORDS.test(line)) hits.push(`${path}:${i + 1} ${line.trim().slice(0, 80)}`);
      });
    }
    expect(hits).toEqual([]);
  });
  it("gates job and interview sections in the customer profile by module", () => {
    const profile = files.find(([p]) => p.endsWith("pages/Profile.tsx"))![1];
    expect(profile).toContain('modules.includes("jobs")');
    expect(profile).toContain('modules.includes("interview")');
    expect(profile).toMatch(/\{hasJobs && <details/);
    expect(profile).not.toMatch(/import\s+\{[^}]*RecommendedJobs/);
  });
  it("still names tools found in older conversations", () => {
    const tools = files.find(([p]) => p.endsWith("toolMeta.ts"))![1];
    for (const name of ["get_rider_profile", "update_rider_profile", "check_job_available", "schedule_interview", "get_customer_profile", "update_customer_profile", "read_wiki"])
      expect(tools).toContain(`${name}: {`);
  });
  it("keeps draft rejection streamlined without a separate write-reason button", () => {
    const chat = files.find(([p]) => p.endsWith("pages/Chat.tsx"))![1];
    expect(chat).not.toContain("ReasonChip");
    expect(chat).not.toContain('"写原因"');
    expect(chat).toContain("用于 AI 学习");
    expect(chat).toMatch(
      /const rejectReply = \(\) => \{\s*if \(openPop === "reply" && replyStatus === "rejected" && replyTab === "reason"\)[\s\S]*?setReplyStatus\("rejected"\);\s*openReplyPop\("reason"\);/,
    );
  });
  it("removes the composer AI 帮写 menu and direct-send confirm dialog", () => {
    const chat = files.find(([p]) => p.endsWith("pages/Chat.tsx"))![1];
    expect(chat).not.toContain("AI 帮写");
    expect(chat).not.toContain("让 AI 直接发给客户");
  });
});
