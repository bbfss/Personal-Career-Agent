import { describe, expect, it } from "vitest";
import { parseHomeRoute, homePath, agentPath, editKey, parseAgentRoute, canonicalHash, formatHref, GLOBAL_PAGES, PAGES, parseHash } from "../index";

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
  it("opens the channel overview globally and keeps duplicate account IDs scoped to their devices", () => {
    expect(formatHref("channels", undefined, "dev-b")).toBe("#/channels");
    expect(parseHash("#/d/dev-b/channels")).toEqual({ page: "channels", device: "local", id: undefined });
    for (const device of ["local", "dev-b"]) {
      expect(parseHash(formatHref("channels", "wx-main", device))).toEqual({ page: "channels", device, id: "wx-main" });
    }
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

describe("agent editor routes", () => {
  it("round trips version and tab and scopes drafts by device, employee and version", () => {
    for (const tab of ["prompt", "learn", "setup"] as const) for (const version of [undefined, "v2"]) {
      const path = agentPath("a1", { version, tab });
      const route = parseHash(formatHref("agents", path, "peer"));
      expect(parseAgentRoute(route.id)).toEqual({ id: "a1", version, tab });
      expect(editKey(route)).toBe(editKey(parseHash(formatHref("agents", agentPath("a1", { version }), "peer"))));
    }
    const keys = ["agents/a", "agents/b", "agents/a@v2", "d/x/agents/a"].map(p => editKey(parseHash(p)));
    expect(new Set(keys).size).toBe(keys.length);
    expect(editKey(parseHash("wiki/a/b"))).toBe("local/wiki/a/b");
  });
  it("rewrites encoded persona aliases once", () => {
    expect(PAGES).not.toContain("personas");
    for (const prefix of ["#/", "#/d/x%20y/"]) for (const [old, next] of [
      ["personas", "agents"], ["personas/new", "agents/new"], ["personas/p%20x%40v2", "agents/p%20x%40v2"],
    ]) {
      expect(canonicalHash(prefix + old)).toBe(prefix + next);
      expect(canonicalHash(prefix + next)).toBeNull();
    }
    expect(parseAgentRoute(parseHash("#/personas/p%20x%40v2").id)).toEqual({ id: "p x", version: "v2", tab: "prompt" });
  });
});

describe("home routes", () => {
  it("retains device and encoded employee identity for proposal pages", () => {
    for (const kind of ["knowledge","skill","style"] as const) for (const pid of [undefined,"员工 #1/%2F"]) {
      const route = parseHash(formatHref("home",homePath(kind,pid),"d /1"));
      expect(route.device).toBe("d /1");
      expect(parseHomeRoute(route.id)).toEqual({view:"proposals",kind,...(kind === "style" && pid ? {personaId:pid} : {})});
    }
  });
  it("preserves customer filters, assistant and unknown-home fallback", () => {
    for (const filter of ["take","approve","human","settled","todo"]) expect(parseHomeRoute(parseHash(formatHref("home",filter)).id)).toEqual({view:"todo",filter});
    expect(parseHomeRoute("assistant")).toEqual({view:"assistant"});
    expect(parseHomeRoute("unknown")).toEqual({view:"todo"});
  });
});
