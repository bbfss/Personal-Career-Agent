// @vitest-environment jsdom
// 学习入口拆分：「代替回答」只在真人改字后提交改写；「指出错误」绝不提交改写文本
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnnotationPopover, isCritiqueOnly, type AnnotationAnchor } from "../../pages/Annotate";
import type { Annotation, Message } from "../types";

vi.mock("../index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../index")>()),
  useDeviceConn: () => null,
  useClient: () => ({}),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const msg = (id: number, text: string, role: Message["role"] = "agent"): Message => ({
  id,
  contact_id: "c1",
  role,
  kind: "text",
  text,
  meta: {},
  created_at: id,
});
const msgs = [msg(1, "你好", "customer"), msg(2, "第一条回复"), msg(3, "第二条回复")];

const annotation = (over: Partial<Annotation> = {}, sample: Partial<Annotation["sample"]> = {}): Annotation =>
  ({
    id: 9,
    contact_id: "c1",
    turn_key: "legacy:2",
    message_ids: [2, 3],
    source: "message",
    edits: [],
    comment: "",
    tool_feedback: [],
    has_rewrite: false,
    dpo_eligible: false,
    ineligible_reason: null,
    revision: 4,
    sample: { v: 1, context: [], rejected: "第一条回复<sep>第二条回复", chosen: null, edit_ratio: 0, tool_trace: [], redaction: {}, ...sample },
    ...over,
  }) as Annotation;

let host: HTMLDivElement;
let root: Root;
const onSave = vi.fn(async (_mid: number, _body: object) => annotation());
const onPatch = vi.fn(async (_aid: number, _body: object) => annotation());

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  onSave.mockClear();
  onPatch.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

function render(anchor: AnnotationAnchor, ann?: Annotation) {
  const threadRef = createRef<HTMLElement>();
  act(() =>
    root.render(
      <AnnotationPopover
        anchor={anchor}
        threadRef={threadRef}
        msgs={msgs}
        annotation={ann}
        aiPending={false}
        mobile
        onSave={onSave}
        onPatch={onPatch}
        onDelete={async () => {}}
        onReload={async () => {}}
        onClose={() => {}}
      />,
    ),
  );
}

const q = (sel: string) => document.body.querySelector<HTMLElement>(sel);
const field = (label: string) => q(`[aria-label="${label}"]`) as HTMLTextAreaElement | null;
const tab = (name: string) => [...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === name)!;
const saveBtn = () => [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "保存")!;

function type(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function save() {
  await act(async () => {
    saveBtn().click();
  });
}

describe("AnnotationPopover · turn", () => {
  it("指出错误 hides the reply editor and submits edits: []", async () => {
    render({ mode: "turn", mid: 2, initialMode: "critique" });
    expect(tab("指出错误").getAttribute("aria-selected")).toBe("true");
    expect(field("第 1 条气泡")).toBeNull();
    expect(saveBtn().disabled).toBe(true);
    type(field("指出错误")!, "  语气太生硬  ");
    await save();
    expect(onSave).toHaveBeenCalledWith(2, { edits: [], comment: "语气太生硬", tool_feedback: [], revision: 0 });
  });

  it("代替回答 needs a real text change and submits the rewritten bubbles", async () => {
    render({ mode: "turn", mid: 2, initialMode: "rewrite" });
    expect(field("指出错误")).toBeNull();
    type(field("说明（选填）")!, "更口语");
    expect(saveBtn().disabled).toBe(true);
    type(field("第 1 条气泡")!, "改过的第一条");
    expect(saveBtn().disabled).toBe(false);
    await save();
    expect(onSave).toHaveBeenCalledWith(2, {
      edits: [{ message_id: null, bubbles: ["改过的第一条", "第二条回复"], comment: null }],
      comment: "更口语",
      tool_feedback: [],
      revision: 0,
    });
  });

  it("switching to 指出错误 drops rewritten text from the payload", async () => {
    render({ mode: "turn", mid: 2 });
    expect(tab("代替回答").getAttribute("aria-selected")).toBe("true");
    type(field("第 1 条气泡")!, "顺手改了字");
    act(() => tab("指出错误").click());
    expect(field("第 1 条气泡")).toBeNull();
    type(field("指出错误")!, "报价错了");
    await save();
    expect(onSave.mock.calls[0][1]).toMatchObject({ edits: [], comment: "报价错了" });
  });

  it("opens an existing critique-only annotation in 指出错误", () => {
    const ann = annotation({ comment: "漏了地址" }, { entry_mode: "critique_only", chosen_human_written: false });
    expect(isCritiqueOnly(ann)).toBe(true);
    render({ mode: "turn", mid: 2 }, ann);
    expect(tab("指出错误").getAttribute("aria-selected")).toBe("true");
    expect(field("指出错误")!.value).toBe("漏了地址");
  });

  it("allows saving tool feedback alone in 指出错误", () => {
    const ann = annotation({ tool_feedback: [{ step_index: 0, tool_name: "read_wiki", verdict: "issue", reason: "查错条目" }] });
    render({ mode: "turn", mid: 2, initialMode: "critique" }, ann);
    expect(saveBtn().disabled).toBe(false);
  });

  it("指出错误 preserves existing span comments and commentless highlight spans instead of wiping edits", async () => {
    const spanNote = { message_id: 2, start: 0, end: 2, quote: "第一", replacement: null, comment: "这里说错" };
    const spanHighlightOnly = { message_id: 2, start: 2, end: 4, quote: "段话", replacement: null, comment: null };
    const spanRewrite = { message_id: 3, start: 0, end: 2, quote: "第二", replacement: "二段", comment: "语气太硬" };
    render(
      { mode: "turn", mid: 2, initialMode: "critique" },
      annotation({ edits: [spanNote, spanHighlightOnly, spanRewrite], has_rewrite: true }),
    );
    expect(document.body.textContent).toContain("保存后将移除已代替的回答");
    type(field("指出错误")!, "整体顺序也不对");
    await save();
    expect(onSave).toHaveBeenCalledWith(2, {
      edits: [
        spanNote,
        spanHighlightOnly,
        { message_id: 3, start: 0, end: 2, quote: "第二", replacement: null, comment: "语气太硬" },
      ],
      comment: "整体顺序也不对",
      tool_feedback: [],
      revision: 4,
    });
  });

  it("指出错误 does not warn about dropping rewrites when only span comments exist", () => {
    const spanNote = { message_id: 2, start: 0, end: 2, quote: "第一", replacement: null, comment: "这里说错" };
    render({ mode: "turn", mid: 2, initialMode: "critique" }, annotation({ edits: [spanNote], has_rewrite: false }));
    expect(document.body.textContent).not.toContain("保存后将移除已代替的回答");
  });
});

describe("AnnotationPopover · span", () => {
  const anchor = (initialMode?: "rewrite" | "critique"): AnnotationAnchor => ({ mode: "span", mid: 2, start: 0, end: 2, quote: "第一", initialMode });

  it("指出错误 quotes the span read-only and submits replacement: null, keeping other spans", async () => {
    const other = { message_id: 3, start: 0, end: 1, quote: "第", replacement: "首", comment: null };
    render(anchor("critique"), annotation({ edits: [other], has_rewrite: true }));
    expect(field("改成")).toBeNull();
    expect(document.body.textContent).toContain("第一");
    type(field("指出错误")!, "用词不对");
    await save();
    expect(onSave).toHaveBeenCalledWith(2, {
      edits: [other, { message_id: 2, start: 0, end: 2, quote: "第一", replacement: null, comment: "用词不对" }],
      comment: "",
      tool_feedback: [],
      revision: 4,
    });
  });

  it("代替回答 requires a changed replacement", async () => {
    render(anchor());
    expect(saveBtn().disabled).toBe(true);
    type(field("改成")!, "首先");
    await save();
    expect(onSave.mock.calls[0][1]).toMatchObject({
      edits: [{ message_id: 2, start: 0, end: 2, quote: "第一", replacement: "首先", comment: null }],
    });
  });
});

describe("AnnotationPopover · draft_edit", () => {
  // AI 重试生成的 d2 落在 chosen，但不是真人改写
  const retried = () =>
    annotation(
      { source: "draft_edit", has_rewrite: true, comment: "" },
      { rejected: "AI 初稿", chosen: "AI 重试稿", entry_mode: "critique_only", chosen_human_written: false },
    );

  it("指出错误 patches only the comment, never chosen_bubbles", async () => {
    render({ mode: "draft_edit", mid: 2, annotationId: 9 }, retried());
    expect(tab("指出错误").getAttribute("aria-selected")).toBe("true");
    expect(document.body.textContent).toContain("AI 初稿");
    expect(field("第 1 条气泡")).toBeNull();
    type(field("指出错误")!, "不该承诺退款");
    await save();
    expect(onPatch).toHaveBeenCalledWith(9, { comment: "不该承诺退款", revision: 4 });
  });

  it("代替回答 does not treat the AI retry as a human rewrite until edited", async () => {
    render({ mode: "draft_edit", mid: 2, annotationId: 9, initialMode: "rewrite" }, retried());
    expect(field("第 1 条气泡")!.value).toBe("AI 重试稿");
    expect(saveBtn().disabled).toBe(true);
    // 仅插入内部空格不构成实质改写
    type(field("第 1 条气泡")!, "AI  重试 稿");
    expect(saveBtn().disabled).toBe(true);
    type(field("第 1 条气泡")!, "人工定稿");
    await save();
    expect(onPatch).toHaveBeenCalledWith(9, { chosen_bubbles: ["人工定稿"], comment: "", revision: 4 });
  });

  it("treats legacy retry draft_edit without provenance fields as critique-only", () => {
    const legacyRetry = annotation(
      { source: "draft_edit", has_rewrite: true },
      { rejected: "AI 初稿", chosen: "AI 重试稿", retry_count: 1 },
    );
    expect(isCritiqueOnly(legacyRetry)).toBe(true);
  });

  it("代替回答 on an existing human rewrite allows a note-only update", async () => {
    const human = annotation(
      { source: "draft_edit", has_rewrite: true },
      { rejected: "AI 初稿", chosen: "人工定稿", entry_mode: "human_rewrite", chosen_human_written: true },
    );
    render({ mode: "draft_edit", mid: 2, annotationId: 9 }, human);
    expect(tab("代替回答").getAttribute("aria-selected")).toBe("true");
    type(field("说明（选填）")!, "补充说明");
    await save();
    expect(onPatch).toHaveBeenCalledWith(9, { comment: "补充说明", revision: 4 });
  });
});
