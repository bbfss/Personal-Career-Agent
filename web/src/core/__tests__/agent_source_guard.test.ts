import { expect, it } from "vitest";

const sources = import.meta.glob("../../{pages/*.tsx,App.tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
it("keeps one employee learning and export surface", () => {
  expect(sources["../../pages/Personas.tsx"]).toBeUndefined();
  expect(sources["../../App.tsx"]).not.toMatch(/personas|Drama/);
  expect(Object.values(sources).join("\n")).not.toContain("PersonaPicker");
  expect(Object.values(sources).join("\n").match(/<DpoExportControl\b/g)).toHaveLength(1);
  const learn = sources["../../pages/Agents.tsx"].match(/function Learning\([\s\S]*?\n\}/)?.[0];
  expect(learn).toContain("<DpoExportControl");
  expect(learn).not.toContain("<form");
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { vi } from "vitest";
import type { Agent } from "../types";
import { Learning } from "../../pages/Agents";

// Each child may show its own form when a proposal or an import is being edited.
vi.mock("../../pages/Proposals", () => ({ ProposalSections: () => createElement("form", { id: "proposal" }) }));
vi.mock("../../pages/HistoryImports", () => ({ HistoryImports: () => createElement("form", { id: "import" }) }));
vi.mock("../../pages/Annotate", () => ({ DpoExportControl: () => createElement("button", null, "export") }));
it("renders the proposal and import forms as independent forms", () => {
  const html = renderToStaticMarkup(createElement(Learning, { agent: { id: "a", persona_id: "a" } as Agent, onTextChanged() {} }));
  let depth = 0;
  const tags = html.match(/<\/?form\b[^>]*>/g) ?? [];
  expect(tags).toHaveLength(4);
  for (const tag of tags) {
    depth += tag.startsWith("</") ? -1 : 1;
    expect(depth).toBeLessThanOrEqual(1);
  }
  expect(depth).toBe(0);
});
