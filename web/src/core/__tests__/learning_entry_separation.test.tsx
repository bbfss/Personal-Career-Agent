import { expect, it } from "vitest";
import { readFileSync } from "node:fs";

it("keeps correction, replay and draft review separate from retired annotations", () => {
  const chat = readFileSync("src/pages/Chat.tsx", "utf8");
  expect(chat).toContain("<LearningControls");
  expect(chat).toContain("replayReply(");
  expect(chat).toContain("PendingDraftStream");
  expect(chat).not.toMatch(/AnnotationPopover|useBubbleSelection|代替回答|指出错误|saveAnnotation/);
});
