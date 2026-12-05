// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FOLD_ALL_EVENT, FoldSection, useFold } from "../../pages/Proposals";

let root: Root;
let setAuto: (v: boolean | undefined) => void;
const action = vi.fn();

function Harness() {
  const [auto, set] = useState<boolean | undefined>(undefined);
  setAuto = set;
  const fold = useFold(auto);
  return <div data-fold-scope>
    <FoldSection fold={fold} title="规则与流程" summary={<span>3 条待审阅</span>}
      actions={<button type="button" onClick={action}>一键全部接受</button>}>
      <p>正文</p>
    </FoldSection>
  </div>;
}

const toggle = () => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
const body = () => document.getElementById(toggle().getAttribute("aria-controls")!)!;
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.replaceChildren();
  action.mockReset();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Harness />));
});
afterEach(async () => { await act(async () => root.unmount()); });

it("stays collapsed until data decides, then keeps that default", async () => {
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(body().hasAttribute("inert")).toBe(true);
  await act(async () => setAuto(true));
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(body().hasAttribute("inert")).toBe(false);
  // 待审清空后不自动收起
  await act(async () => setAuto(false));
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
});

it("toggles from the whole title row but not from its actions", async () => {
  await click(toggle().closest("section")!.firstElementChild!.querySelector("span")!);
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  await click(toggle());
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  await click(document.querySelector("button:not([aria-expanded])")!);
  expect(action).toHaveBeenCalledOnce();
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(body().textContent).toBe("正文");
});

it("follows expand-all and collapse-all from the page scope", async () => {
  const scope = document.querySelector("[data-fold-scope]")!;
  await act(async () => { scope.dispatchEvent(new CustomEvent(FOLD_ALL_EVENT, { detail: true })); });
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  await act(async () => { scope.dispatchEvent(new CustomEvent(FOLD_ALL_EVENT, { detail: false })); });
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
});

it("broadcasts the same event name from the learning page", async () => {
  const agents = (await import("../../pages/Agents.tsx?raw")).default;
  const learn = agents.match(/function Learning\([\s\S]*?\n\}/)![0];
  expect(learn).toContain(`"${FOLD_ALL_EVENT}"`);
  expect(learn).toContain("data-fold-scope");
});
