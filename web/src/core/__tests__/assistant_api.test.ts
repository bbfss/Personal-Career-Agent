import { expect, it } from "vitest";
import { createApiClient } from "../api";
import { createHarness, reply } from "./harness";

it("pages, sends and clears the device assistant thread", async () => {
  const h = createHarness();
  h.start();
  try {
    h.add("local");
    const client = createApiClient({ device: "local", base: () => "http://local" });
    const routes = h.devices.get("local")!.routes;
    const path = "/api/assistant/messages";
    const body = { text: "查客户", context: { page: "contacts", id: "c1" }, request_id: "r1" };
    const user = { id: 1, role: "user", text: body.text, refs: [], steps: [], created_at: 1 };
    const assistant = { ...user, id: 2, role: "assistant", text: "已找到" };
    const page = { items: [user, assistant], has_more: false };
    routes["GET " + path] = () => reply(page);
    routes["POST " + path] = () => reply({ user, assistant });
    routes["DELETE " + path] = () => new Response(null, { status: 204 });
    expect(await client.assistantMessages({ limit: 2, before: 3 })).toEqual(page);
    expect(Object.fromEntries(new URLSearchParams(h.calls[0].search))).toEqual({ limit: "2", before: "3" });
    expect(await client.sendAssistant(body)).toEqual({ user, assistant });
    expect(h.calls[1].body).toEqual(body);
    expect(await client.clearAssistant()).toBeUndefined();
    routes["POST " + path] = () => reply({ detail: "请先配置模型服务", code: "ASSISTANT_NO_MODEL" }, 409);
    await expect(client.sendAssistant(body)).rejects.toMatchObject({ status: 409, code: "ASSISTANT_NO_MODEL" });
  } finally {
    h.stop();
  }
});
