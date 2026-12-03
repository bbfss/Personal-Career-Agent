// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import Tools from "../../pages/Tools";

const driver = {
  id: "wechat-channel", channel_type: "wechat", name: "微信", implemented: true,
  config_schema: [], capabilities: { qr_login: true },
};
const account = {
  id: "wx-main", name: "微信主号", driver: driver.id, channel_type: "wechat",
  enabled: true, status: "qr_pending", login_state: { status: "qr_pending" },
};
const devices = ["a", "b"].map((key) => ({
  key, name: `设备 ${key.toUpperCase()}`, identityKey: key, enabled: true, canOperate: true,
  status: { phase: "online" }, client: { createChannel: vi.fn().mockResolvedValue(account) },
}));
const reload = vi.fn();
vi.mock("../index", async (importOriginal) => ({
  ...await importOriginal<typeof import("../index")>(),
  useConnections: () => devices,
  useDeviceConn: () => undefined,
  useDeviceKey: () => "local",
  useDeviceAgents: () => ({}),
  useDeviceResources: () => ({
    sources: devices.map((conn) => ({ conn, data: { accounts: [account], drivers: [driver] }, error: null, loading: false })),
    reload,
  }),
}));

it("lists equal account IDs on both devices and creates an account on the selected host", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const el = document.body.appendChild(document.createElement("main"));
  const root = createRoot(el);
  try {
    await act(async () => root.render(<Tools section="channels" />));
    for (const device of devices) {
      const link = el.querySelector(`a[href="#/d/${device.key}/channels/wx-main"]`);
      expect(link?.closest("li")?.textContent).toContain(device.name);
    }
    const header = el.querySelector("header button") as HTMLButtonElement;
    await act(async () => header.click());
    expect(document.querySelector('form input[name="name"]')).toBeNull();
    const target = document.querySelector<HTMLSelectElement>('select[aria-label="托管设备"]')!;
    await act(async () => {
      target.value = "b";
      target.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const form = document.querySelector<HTMLFormElement>('[role="dialog"] form')!;
    const input = form.querySelector<HTMLInputElement>('input[name="name"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(input, "新微信号");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(devices[0].client.createChannel).not.toHaveBeenCalled();
    expect(devices[1].client.createChannel).toHaveBeenCalledWith(expect.objectContaining({ name: "新微信号", driver: driver.id }));
    expect(location.hash).toBe("#/d/b/channels/wx-main");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    vi.unstubAllGlobals();
  }
});
