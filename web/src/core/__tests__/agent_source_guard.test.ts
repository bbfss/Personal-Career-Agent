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
