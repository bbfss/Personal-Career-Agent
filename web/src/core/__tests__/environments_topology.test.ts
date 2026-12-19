// 环境与账号 › 全网多端连接拓扑：连线建模与双向选择高亮（纯函数）
import { describe, expect, it } from "vitest";
import type { AccountMember } from "../account";
import type { CloudEndpoint } from "../cp-types";
import {
  buildTopology, SELF_CLIENT, toggleSelection, topologyFocus, type TopoServer, type TopologyInput,
} from "../../pages/Environments";
import appSource from "../../App.tsx?raw";
import accountSource from "../../pages/Account.tsx?raw";
import environmentsSource from "../../pages/Environments.tsx?raw";
import settingsModalSource from "../../components/SettingsModal.tsx?raw";

const ep = (o: Partial<CloudEndpoint> & Pick<CloudEndpoint, "key_fp" | "public_key" | "role">): CloudEndpoint => ({
  device_id: null, kind: o.role === "lan_guest" ? "lan_guest" : "client", name: o.key_fp, reported_name: null, custom_name: null, name_rev: 0,
  platform: "windows", scopes: ["read", "operate"], targets: "*", online: true, connections: 1, status: o.online === false ? "offline" : "online",
  last_seen_at: 0, ...o,
});
const server = (o: Partial<TopoServer> & Pick<TopoServer, "id">): TopoServer => ({
  deviceId: o.id, name: o.id, online: true, selfWire: "in-use", selfLabel: "云中继 · 540 ms", ...o,
});

function fixture(over: Partial<TopologyInput> = {}): TopologyInput {
  return {
    self: { key: "pk-self", name: "Mac", platform: "mac" },
    members: [
      { public_key: "pk-self", scopes: ["read", "operate"], targets: "*" },
      { public_key: "pk-win", scopes: ["read", "operate"], targets: "*" },
      { public_key: "pk-phone", scopes: ["read"], targets: ["dev-vps"] },
    ] satisfies AccountMember[],
    endpoints: [
      ep({ key_fp: "fp-self", public_key: "pk-self", role: "server", device_id: "dev-local" }),
      ep({ key_fp: "fp-win", public_key: "pk-win", role: "remote", name: "Windows · Chrome" }),
      ep({ key_fp: "fp-phone", public_key: "pk-phone", role: "remote", name: "iPhone · Safari", online: false }),
      ep({ key_fp: "fp-guest", public_key: "pk-guest", role: "lan_guest", name: "访客平板", host_device_id: "dev-desk", session_id: "s1", temporary: true }),
      ep({ key_fp: "fp-vps", public_key: "pk-vps", role: "server", device_id: "dev-vps" }),
    ],
    servers: [
      server({ id: "local", deviceId: "dev-local", local: true, selfLabel: "本机" }),
      server({ id: "dev-vps" }),
      server({ id: "dev-desk", online: false, selfWire: "down", selfLabel: "离线" }),
      server({ id: "req:r1", deviceId: null, online: false, selfWire: "trying", selfLabel: "待批准", pending: true }),
    ],
    ...over,
  };
}

const linkOf = (t: ReturnType<typeof buildTopology>, from: string, to: string) => t.links.find((l) => l.from === from && l.to === to);

describe("connection topology model", () => {
  it("pins the current client first and lists remote clients and LAN guests on the left", () => {
    const t = buildTopology(fixture());
    expect(t.clients.map((c) => c.id)).toEqual([SELF_CLIENT, "ep:fp-win", "ep:fp-phone", "lan:s1"]);
    expect(t.clients[0]).toMatchObject({ kind: "self", name: "Mac", online: true });
    // 服务端端点不会出现在左列，当前客户端也不会被重复列出
    expect(t.clients.some((c) => c.endpoint?.public_key === "pk-vps")).toBe(false);
    expect(t.clients.filter((c) => c.endpoint?.public_key === "pk-self")).toHaveLength(0);
  });

  it("links the current client to every server with its live route label", () => {
    const t = buildTopology(fixture());
    expect(linkOf(t, SELF_CLIENT, "local")).toMatchObject({ wire: "in-use", label: "本机" });
    expect(linkOf(t, SELF_CLIENT, "dev-vps")).toMatchObject({ wire: "in-use", label: "云中继 · 540 ms" });
    expect(linkOf(t, SELF_CLIENT, "dev-desk")).toMatchObject({ wire: "down", label: "离线" });
    expect(linkOf(t, SELF_CLIENT, "req:r1")).toMatchObject({ wire: "trying", label: "待批准" });
  });

  it("follows member targets: * reaches every server, a list only the named device ids", () => {
    const t = buildTopology(fixture());
    expect(t.links.filter((l) => l.from === "ep:fp-win").map((l) => l.to)).toEqual(["local", "dev-vps", "dev-desk"]);
    expect(t.links.filter((l) => l.from === "ep:fp-phone").map((l) => l.to)).toEqual(["dev-vps"]);
    // 其他客户端不会连向待批准请求
    expect(t.links.some((l) => l.from !== SELF_CLIENT && l.to === "req:r1")).toBe(false);
  });

  it("draws other clients' wires by both sides' presence with connection route labels", () => {
    const t = buildTopology(fixture());
    expect(linkOf(t, "ep:fp-win", "dev-vps")).toMatchObject({ wire: "in-use", routeKind: "connect", label: "云中继" });
    expect(linkOf(t, "ep:fp-win", "dev-desk")).toMatchObject({ wire: "down", routeKind: "connect", label: "云中继 · 离线" });
    expect(linkOf(t, "ep:fp-phone", "dev-vps")).toMatchObject({ wire: "down", routeKind: "connect", label: "云中继 · 离线" });
    const withTailscale = buildTopology(fixture({
      servers: fixture().servers.map((s) => (s.id === "dev-vps" ? { ...s, routeKind: "tailscale" } : s)),
    }));
    expect(linkOf(withTailscale, "ep:fp-win", "dev-vps")).toMatchObject({ wire: "in-use", routeKind: "tailscale", label: "Tailscale" });
  });

  it("connects a LAN guest only to its host server", () => {
    const t = buildTopology(fixture());
    const guest = t.links.filter((l) => l.from === "lan:s1");
    expect(guest).toHaveLength(1);
    expect(guest[0]).toMatchObject({ to: "dev-desk", routeKind: "lan", label: "局域网 · 离线", wire: "down" });
    const hostOnline = buildTopology(fixture({ servers: fixture().servers.map((s) => (s.id === "dev-desk" ? { ...s, online: true } : s)) }));
    expect(linkOf(hostOnline, "lan:s1", "dev-desk")).toMatchObject({ wire: "in-use", routeKind: "lan", label: "局域网" });
    const hostMissing = buildTopology(fixture({ servers: fixture().servers.filter((s) => s.id !== "dev-desk") }));
    expect(hostMissing.links.some((l) => l.from === "lan:s1")).toBe(false);
    expect(hostMissing.clients.some((c) => c.id === "lan:s1")).toBe(true);
  });

  it("falls back to trust-group members when the directory has no endpoint list", () => {
    const t = buildTopology(fixture({
      endpoints: [],
      members: [
        { public_key: "pk-self", scopes: ["read", "operate"], targets: "*" },
        { public_key: "pk-old", scopes: ["read"], targets: ["dev-vps"], kind: "client", label: "旧手机" },
        { public_key: "pk-srv", scopes: ["read", "operate"], targets: "*", kind: "device", device_id: "dev-vps" },
      ],
    }));
    expect(t.clients.map((c) => c.name)).toEqual(["Mac", "旧手机"]);
    expect(t.links.filter((l) => l.from === "m:pk-old")).toEqual([expect.objectContaining({ to: "dev-vps", wire: "down" })]);
  });
});

describe("bidirectional focus", () => {
  const t = buildTopology(fixture());

  it("focuses the current client by default", () => {
    const f = topologyFocus(t, null);
    expect(f.explicit).toBe(false);
    expect(f.anchor).toEqual({ side: "client", id: SELF_CLIENT });
    expect([...f.servers]).toEqual(["local", "dev-vps", "dev-desk", "req:r1"]);
    expect([...f.links].every((id) => id.startsWith(`${SELF_CLIENT}>`))).toBe(true);
  });

  it("selecting a client highlights all its wires and the servers it reaches", () => {
    const f = topologyFocus(t, { side: "client", id: "ep:fp-phone" });
    expect(f.explicit).toBe(true);
    expect([...f.clients]).toEqual(["ep:fp-phone"]);
    expect([...f.servers]).toEqual(["dev-vps"]);
    expect([...f.links]).toEqual(["ep:fp-phone>dev-vps"]);
  });

  it("selecting a server highlights every client wired to it", () => {
    const vps = topologyFocus(t, { side: "server", id: "dev-vps" });
    expect([...vps.servers]).toEqual(["dev-vps"]);
    expect([...vps.clients]).toEqual([SELF_CLIENT, "ep:fp-win", "ep:fp-phone"]);
    const desk = topologyFocus(t, { side: "server", id: "dev-desk" });
    expect([...desk.clients]).toEqual([SELF_CLIENT, "ep:fp-win", "lan:s1"]);
    const local = topologyFocus(t, { side: "server", id: "local" });
    expect(local.clients.has("ep:fp-phone")).toBe(false);
    expect(local.clients.has("lan:s1")).toBe(false);
  });

  it("falls back to the current client when the selected node disappears", () => {
    const f = topologyFocus(t, { side: "server", id: "dev-gone" });
    expect(f.explicit).toBe(false);
    expect(f.anchor.id).toBe(SELF_CLIENT);
  });

  it("clicking the selected node again returns to the default focus", () => {
    const sel = toggleSelection(null, { side: "server", id: "dev-vps" });
    expect(sel).toEqual({ side: "server", id: "dev-vps" });
    expect(toggleSelection(sel, { side: "server", id: "dev-vps" })).toBeNull();
    expect(toggleSelection(sel, { side: "client", id: "dev-vps" })).toEqual({ side: "client", id: "dev-vps" });
  });
});

describe("merged environments & account page", () => {
  it("shows one settings tab for both routes", () => {
    expect(settingsModalSource).toContain('page: "environments", label: "环境与账号"');
    expect(settingsModalSource).not.toMatch(/page: "account", label:/);
    expect(settingsModalSource).toContain('route.page === "account" || route.page === "environments"');
    expect(appSource).toMatch(/route\.page === "account" && <Account \/>/);
  });

  it("renders the merged page from the legacy account entry and drops the duplicate device list", () => {
    expect(accountSource).toMatch(/import Environments from "\.\/Environments"/);
    expect(environmentsSource).not.toContain("账号下所有设备");
    expect(environmentsSource).not.toContain("AccountEndpointsList");
    for (const text of ["运行 AI 服务端", "仅远程遥控", "登录方式", "邮箱登录", "第三方应用登录", "其他设备确认登录", "直连与隧道", "接入 Linux 服务器（VPS）", "push_login_enabled"])
      expect(environmentsSource).toContain(text);
    expect(environmentsSource).not.toContain("输入服务器设备码");
    expect(environmentsSource).not.toContain("title=\"局域网访问\"");
  });
});
