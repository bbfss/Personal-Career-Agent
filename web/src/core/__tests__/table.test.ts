import { describe, expect, it } from "vitest";
import { coerceCsvCell, compareCells, matchAll, matchCond, orderColumns, parseCsv, sortRows, toCsv, type Cond } from "../table";

const c = (op: Cond["op"], value: Cond["value"] = ""): Cond => ({ id: "x", key: "k", op, value });

describe("表格筛选", () => {
  it("文本条件不区分大小写，值没填的条件不参与筛选", () => {
    expect(matchCond(c("contains", "VIP"), "老客户 vip", "text")).toBe(true);
    expect(matchCond(c("not_contains", "vip"), "老客户 vip", "text")).toBe(false);
    expect(matchCond(c("eq", ""), "任何值", "text")).toBe(true);
  });
  it("空与非空、是与否", () => {
    expect(matchCond(c("empty"), "", "text")).toBe(true);
    expect(matchCond(c("empty"), [], "list")).toBe(true);
    expect(matchCond(c("not_empty"), ["a"], "list")).toBe(true);
    expect(matchCond(c("yes"), true, "bool")).toBe(true);
    expect(matchCond(c("no"), true, "bool")).toBe(false);
  });
  it("数字比较，空值只满足「不等于」", () => {
    expect(matchCond(c("gt", "10"), 12, "number")).toBe(true);
    expect(matchCond(c("lte", "1,000"), "999", "number")).toBe(true);
    expect(matchCond(c("gt", "10"), "", "number")).toBe(false);
    expect(matchCond(c("neq", "10"), "", "number")).toBe(true);
  });
  it("日期按本地日历的天比较", () => {
    const evening = new Date(2026, 11, 1, 22, 30).getTime();
    expect(matchCond(c("eq", "2026-12-01"), evening, "date")).toBe(true);
    expect(matchCond(c("before", "2026-12-02"), evening, "date")).toBe(true);
    expect(matchCond(c("after", "2026-12-01"), evening, "date")).toBe(false);
  });
  it("选项与列表：是其中之一 / 都不是", () => {
    expect(matchCond(c("any", ["意向", "成交"]), "成交", "enum")).toBe(true);
    expect(matchCond(c("none", ["意向"]), ["老客户", "意向"], "list")).toBe(false);
  });
  it("满足全部 / 任一条件", () => {
    const row: Record<string, unknown> = { a: "x", b: 5 };
    const conds: Cond[] = [{ id: "1", key: "a", op: "eq", value: "x" }, { id: "2", key: "b", op: "gt", value: "9" }];
    const cell = (key: string) => (key in row ? { raw: row[key], kind: key === "b" ? "number" as const : "text" as const } : null);
    expect(matchAll(conds, "and", cell)).toBe(false);
    expect(matchAll(conds, "or", cell)).toBe(true);
    expect(matchAll([{ id: "3", key: "gone", op: "eq", value: "1" }], "and", cell)).toBe(true);
  });
});

describe("表格排序", () => {
  it("空值不论升降序都排在最后", () => {
    expect(compareCells("", "a", "text", "asc")).toBeGreaterThan(0);
    expect(compareCells("", "a", "text", "desc")).toBeGreaterThan(0);
  });
  it("选项按设置里的顺序，多条规则依次比较且保持原顺序", () => {
    const rows = [{ s: "成交", n: 2 }, { s: "意向", n: 1 }, { s: "成交", n: 1 }, { s: "", n: 3 }];
    const cell = (r: typeof rows[number], key: string) =>
      key === "s" ? { raw: r.s, kind: "enum" as const, options: ["意向", "成交"] } : { raw: r.n, kind: "number" as const };
    expect(sortRows(rows, [{ key: "s", dir: "asc" }, { key: "n", dir: "desc" }], cell)).toEqual([rows[1], rows[0], rows[2], rows[3]]);
  });
  it("视图记住的列顺序在前，新列接在后面", () => {
    expect(orderColumns([{ key: "a" }, { key: "b" }, { key: "c" }], ["c", "a"]).map((x) => x.key)).toEqual(["c", "a", "b"]);
  });
});

describe("导出 CSV", () => {
  it("带 BOM、CRLF，特殊字符加引号，公式开头按文本", () => {
    expect(toCsv([["姓名", "备注"], ["王, 先生", '说"好"'], ["=1+1", "-5"]]))
      .toBe('﻿姓名,备注\r\n"王, 先生","说""好"""\r\n\'=1+1,\'-5\r\n');
  });
});

describe("筛选与导出的边界", () => {
  it("刚添加、还没填值的条件不让「满足任一」变成全部通过", () => {
    const cell = () => ({ raw: 5, kind: "number" as const });
    expect(matchAll([{ id: "1", key: "b", op: "gt", value: "9" }, { id: "2", key: "b", op: "eq", value: "" }], "or", cell)).toBe(false);
  });
  it("前导空白、换行后再接公式符号同样按文本导出", () => {
    expect(toCsv([["  =cmd", "\n@SUM(A1)", "\t1"]])).toBe("\uFEFF'  =cmd,\"'\n@SUM(A1)\",'\t1\r\n");
  });
  it("支持相对日期快捷筛选（今天 / 近7天 / 未来7天 / 本周 / 本月 / 已过期）", () => {
    // 2026-12-16 为周三
    const now = new Date(2026, 11, 16, 14, 0);
    expect(matchCond(c("eq", "@today"), "2026-12-16", "date", now)).toBe(true);
    expect(matchCond(c("eq", "@today"), "2026-12-15", "date", now)).toBe(false);
    expect(matchCond(c("eq", "@yesterday"), "2026-12-15", "date", now)).toBe(true);
    expect(matchCond(c("eq", "@tomorrow"), "2026-12-17", "date", now)).toBe(true);
    expect(matchCond(c("eq", "@past_7d"), "2026-12-10", "date", now)).toBe(true);
    expect(matchCond(c("eq", "@past_7d"), "2026-12-09", "date", now)).toBe(false);
    expect(matchCond(c("eq", "@next_7d"), "2026-12-22", "date", now)).toBe(true);
    expect(matchCond(c("eq", "@next_7d"), "2026-12-23", "date", now)).toBe(false);
    expect(matchCond(c("eq", "@this_week"), "2026-12-14", "date", now)).toBe(true); // 周一
    expect(matchCond(c("eq", "@this_week"), "2026-12-20", "date", now)).toBe(true); // 周日
    expect(matchCond(c("eq", "@this_week"), "2026-12-21", "date", now)).toBe(false);
    expect(matchCond(c("eq", "@this_month"), "2026-12-31", "date", now)).toBe(true);
    expect(matchCond(c("eq", "@overdue"), "2026-12-15", "date", now)).toBe(true);
    expect(matchCond(c("eq", "@overdue"), "2026-12-16", "date", now)).toBe(false);
  });
  it("解析 CSV 与 Excel 复制的 TSV 并按字段类型规范化", () => {
    expect(parseCsv('\uFEFF项目,金额,备注\r\n"华东,仓储","¥185,000","第一行\n第二行"')).toEqual([
      ["项目", "金额", "备注"],
      ["华东,仓储", "¥185,000", "第一行\n第二行"],
    ]);
    expect(parseCsv("项目\t金额\t日期\n星辰中台\t¥240,000\t2026/12/18")).toEqual([
      ["项目", "金额", "日期"],
      ["星辰中台", "¥240,000", "2026/12/18"],
    ]);
    expect(coerceCsvCell({ type: "number" }, "¥185,000")).toBe(185000);
    expect(coerceCsvCell({ type: "int" }, "68%")).toBe(68);
    expect(coerceCsvCell({ type: "bool" }, "是")).toBe(true);
    expect(coerceCsvCell({ type: "date" }, "2026/12/8")).toBe("2026-12-08");
    expect(coerceCsvCell({ type: "enum", options: ["待启动", "交付中"] }, "交付中")).toBe("交付中");
    expect(coerceCsvCell({ type: "list" }, "华东、重点,核心")).toEqual(["华东", "重点", "核心"]);
  });
});
