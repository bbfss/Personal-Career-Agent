import { describe, expect, it } from "vitest";
import { canonicalHash, formatHref, GLOBAL_PAGES, PAGES, parseHash } from "../index";

const normalize = (key: string) => (key === "host-uuid" ? "local" : key || "local");

describe("canonical routes", () => {
  it("rewrites legacy boss links and keeps the device prefix", () => {
    const cases: [string, string, ReturnType<typeof parseHash>][] = [
      ["boss", "home", { device: "local", page: "home", id: undefined }],
      ["boss/", "home", { device: "local", page: "home", id: undefined }],
      ["boss/take", "home/take", { device: "local", page: "home", id: "take" }],
      ["boss/settled", "home/settled", { device: "local", page: "home", id: "settled" }],
      ["boss/assistant", "home/assistant", { device: "local", page: "home", id: "assistant" }],
      ["boss/board", "contacts", { device: "local", page: "contacts", id: undefined }],
    ];
    for (const [legacy, canonical, route] of cases) {
      expect(canonicalHash("#/" + legacy)).toBe("#/" + canonical);
      expect(parseHash("#/" + legacy)).toEqual(route);
      expect(canonicalHash("#/d/dev-b/" + legacy)).toBe("#/d/dev-b/" + canonical);
      expect(parseHash("#/d/dev-b/" + legacy)).toEqual({ ...route, device: "dev-b" });
    }
  });
  it("preserves raw encoding of device keys and ids", () => {
    expect(canonicalHash("#/d/dev%2Fb%20c/boss/a%2Fb%20%E4%B8%AD")).toBe("#/d/dev%2Fb%20c/home/a%2Fb%20%E4%B8%AD");
    expect(parseHash("#/d/dev%2Fb%20c/boss/%E4%B8%AD")).toEqual({ device: "dev/b c", page: "home", id: "中" });
    expect(parseHash("#/d/host-uuid/boss/take", normalize)).toEqual({ device: "local", page: "home", id: "take" });
  });
  it("is idempotent, so replaceState cannot loop, and leaves other links alone", () => {
    for (const hash of ["#/boss", "#/boss/board", "#/boss/assistant", "#/d/x/boss/take"]) {
      expect(canonicalHash(canonicalHash(hash)!)).toBeNull();
    }
    for (const hash of ["", "#/", "#/home", "#/contacts/c1", "#/d/x/contacts/c1", "#/chat/c1", "#/tools/feishu", "#/d/boss/home", "#/contacts/boss"]) {
      expect(canonicalHash(hash)).toBeNull();
    }
  });
  it("keeps chat and tools links working, with device prefix and encoded ids", () => {
    for (const prefix of ["#/", "#/d/x/"]) {
      expect(parseHash(prefix + "chat/c%201")).toMatchObject({ page: "inbox", id: "c 1" });
      expect(parseHash(prefix + "tools/feishu")).toMatchObject({ page: "channels", id: "feishu" });
      expect(parseHash(prefix + "tools/mcp-x")).toMatchObject({ page: "mcp" });
      expect(parseHash(prefix + "tools/abc")).toMatchObject({ page: "plugins" });
    }
  });
  it("treats workspace and fields as device pages", () => {
    for (const page of ["workspace", "fields"] as const) {
      expect(PAGES).toContain(page);
      expect(GLOBAL_PAGES.has(page)).toBe(false);
      expect(formatHref(page, undefined, "dev-b")).toBe(`#/d/dev-b/${page}`);
      expect(parseHash(`#/d/dev-b/${page}`)).toEqual({ device: "dev-b", page, id: undefined });
    }
    expect(PAGES).not.toContain("boss");
  });
  it("round trips wiki paths and the new-document page", () => {
    expect(parseHash(formatHref("wiki", "docs/中文 %2F.md", "dev-b"))).toEqual({ device: "dev-b", page: "wiki", id: "docs/中文 %2F.md" });
    expect(parseHash("#/wiki/new")).toEqual({ device: "local", page: "wiki", id: "new" });
    expect(parseHash("#/jobs/j1")).toEqual({ device: "local", page: "jobs", id: "j1" });
  });
  it("removes the old sharing page after merging into account", () => {
    expect(PAGES).not.toContain("sharing");
    expect(PAGES).toContain("account");
    expect(GLOBAL_PAGES.has("account")).toBe(true);
  });
});
