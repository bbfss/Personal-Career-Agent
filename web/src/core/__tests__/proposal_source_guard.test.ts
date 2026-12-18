import { expect, it } from "vitest";
import boss from "../../pages/Boss.tsx?raw";
import proposals from "../../pages/Proposals.tsx?raw";
import { readFileSync } from "node:fs";
const css = readFileSync("src/index.css", "utf8");

it("keeps decisions in the original review cards", () => {
  expect(boss).not.toMatch(/\b(?:acceptProposal|rejectProposal|resolveConflictProposal)\s*\(/);
  for (const name of ["CompanyCard", "ProposalCard"])
    expect(proposals.match(new RegExp("function " + name + "\\(", "g"))).toHaveLength(1);
});
it("uses semantic states for completed tasks", () => {
  const rules = css.match(/\.task-card-done[^{]*\{[^}]*\}/g);
  expect(rules?.length).toBeGreaterThan(0);
  expect(rules!.join(" ")).not.toMatch(/opacity|line-through/);
  expect(rules![0]).toMatch(/bg-hover/);
});
it("keeps business review accessible outside assistant reminders", async () => {
  expect(boss).toContain("<ReviewLinks phone />");
  expect(boss).toContain("<ReviewLinks selected=");
  const { default: assistant } = await import("../../components/Assistant.tsx?raw");
  for (const src of [boss, assistant]) {
    expect(src).not.toMatch(/\b(?:proposalTasks|taskCounts)\s*\(/);
    expect(src).not.toMatch(/已阅|查看提议|未完成的提醒|ProposalRows/);
  }
  expect(boss).not.toMatch(/\.ack\(/);
});
