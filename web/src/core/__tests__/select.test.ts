import { describe, expect, it } from "vitest";
import { applyMultiSelectEdits, findTypeaheadIndex, groupSelectOptions, resolveSelectFormValue, resolveSelectOption, stepSelectIndex, type SelectOption } from "../../ui";

const sources = import.meta.glob("../../**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const srcFiles = Object.entries(sources)
  .map(([path, text]) => [path.startsWith("../../") ? path.slice(6) : path, text] as const)
  .filter(([path]) => !path.includes("__tests__"));

describe("Select helpers", () => {
  const sample: SelectOption[] = [
    { value: "", label: "未填写", muted: true },
    { value: "true", label: "是" },
    { value: "false", label: "否" },
  ];

  it("resolves selected option including empty string value", () => {
    expect(resolveSelectOption(sample, "")?.label).toBe("未填写");
    expect(resolveSelectOption(sample, "true")?.label).toBe("是");
    expect(resolveSelectOption(sample, "missing")).toBeUndefined();
  });

  it("drops unlisted stale values from native form proxy value", () => {
    const reqOptions: SelectOption[] = [
      { value: "", label: "请选择", muted: true },
      { value: "v1", label: "选项一" },
    ];
    expect(resolveSelectFormValue(reqOptions, "v1")).toBe("v1");
    expect(resolveSelectFormValue(reqOptions, "")).toBe("");
    expect(resolveSelectFormValue(reqOptions, "removed_option")).toBe("");
  });

  it("applies MultiSelect deltas onto latest external value without overwriting SSE refreshes", () => {
    // External SSE refreshed ["A"] -> ["B"] while open, user made no edits -> keeps ["B"]
    expect(applyMultiSelectEdits(["B"], new Map())).toEqual(["B"]);
    // User added "C" while SSE refreshed ["A"] -> ["B"] -> preserves both ["B", "C"]
    expect(applyMultiSelectEdits(["B"], new Map([["C", true]]))).toEqual(["B", "C"]);
    // User removed "A" and added "C" on ["A", "B"] -> ["B", "C"]
    expect(applyMultiSelectEdits(["A", "B"], new Map([["A", false], ["C", true]]))).toEqual(["B", "C"]);
    // User added "B" that SSE also added -> no duplicates
    expect(applyMultiSelectEdits(["B"], new Map([["B", true]]))).toEqual(["B"]);
  });

  it("groups consecutive options while preserving global indices", () => {
    const grouped = groupSelectOptions([
      { value: "", label: "系统默认" },
      { value: "l1", label: "Ollama", group: "本地" },
      { value: "l2", label: "vLLM", group: "本地" },
      { value: "r1", label: "DeepSeek", group: "远程" },
      { value: "x", label: "其他" },
    ]);
    expect(grouped.map((g) => ({ label: g.label, idx: g.items.map((x) => x.index) }))).toEqual([
      { label: undefined, idx: [0] },
      { label: "本地", idx: [1, 2] },
      { label: "远程", idx: [3] },
      { label: undefined, idx: [4] },
    ]);
  });

  it("steps through enabled options and skips disabled entries", () => {
    const opts = [
      { disabled: true },
      { disabled: false },
      { disabled: true },
      { disabled: false },
      { disabled: true },
    ];
    expect(stepSelectIndex(opts, -1, "first")).toBe(1);
    expect(stepSelectIndex(opts, -1, "last")).toBe(3);
    expect(stepSelectIndex(opts, -1, "next")).toBe(1);
    expect(stepSelectIndex(opts, -1, "prev")).toBe(3);
    expect(stepSelectIndex(opts, 1, "next")).toBe(3);
    expect(stepSelectIndex(opts, 3, "next")).toBe(3);
    expect(stepSelectIndex(opts, 3, "prev")).toBe(1);
    expect(stepSelectIndex(opts, 1, "prev")).toBe(1);
    expect(stepSelectIndex([{ disabled: true }, { disabled: true }], -1, "first")).toBe(-1);
    expect(stepSelectIndex([], 0, "next")).toBe(-1);
  });

  it("matches typeahead prefixes, cycles repeated characters, and skips disabled options", () => {
    const opts = [
      { label: "Alpha", disabled: false },
      { label: "Apple", disabled: true },
      { label: "Apricot", disabled: false },
      { label: "Beta", disabled: false },
      { label: "是", disabled: false },
      { label: "否", disabled: false },
    ];
    expect(findTypeaheadIndex(opts, "a", -1)).toBe(0);
    expect(findTypeaheadIndex(opts, "a", 0)).toBe(2); // skips disabled "Apple"
    expect(findTypeaheadIndex(opts, "aa", 2)).toBe(0); // repeated char wraps to Alpha
    expect(findTypeaheadIndex(opts, "ap", 0)).toBe(2); // multi-char matches Apricot
    expect(findTypeaheadIndex(opts, "b", 0)).toBe(3);
    expect(findTypeaheadIndex(opts, "否", 0)).toBe(5);
    expect(findTypeaheadIndex(opts, "zzz", 0)).toBe(-1);
    expect(findTypeaheadIndex(opts, "   ", 0)).toBe(-1);
  });
});

describe("custom Select adoption guard", () => {
  it("contains zero raw native <select> elements across web/src", () => {
    const hits: string[] = [];
    for (const [path, text] of srcFiles) {
      text.split("\n").forEach((line, i) => {
        if (/<select\b/.test(line)) hits.push(`${path}:${i + 1} ${line.trim()}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it("renders Select with Portal + Floating UI + combobox/listbox ARIA roles and guards", () => {
    const ui = srcFiles.find(([p]) => p === "ui.tsx")?.[1] ?? "";
    expect(ui).toContain("export function Select(");
    expect(ui).toContain('role="combobox"');
    expect(ui).toContain('role="listbox"');
    expect(ui).toContain('role="option"');
    expect(ui).toContain("createPortal");
    expect(ui).toContain("computePosition");
    expect(ui).toContain("hide()");
    expect(ui).toContain("useCloseWhenTriggerDisabled");
    expect(ui).toContain("MutationObserver");
    expect(ui).toContain("onPositioned: focusMenu");
    expect(ui).toContain("event.isComposing");
    expect(ui).toContain("applyMultiSelectEdits");
    const modalIdx = ui.indexOf("export function Modal(");
    expect(modalIdx).toBeGreaterThan(-1);
    expect(ui.slice(modalIdx, modalIdx + 1600)).toContain("if (event.isComposing) return;");
    const profile = srcFiles.find(([p]) => p === "pages/Profile.tsx")?.[1] ?? "";
    expect(profile).toContain("<Select");
    expect(profile).not.toContain("<select");
    expect(profile).toContain("FIELD_EDITOR_SELECTOR");
    expect(profile).not.toContain('querySelector<HTMLElement>("input, textarea, button:not([disabled])")');
  });
});
