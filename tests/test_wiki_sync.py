"""多设备去中心化 Wiki 同步（本地优先账本、冲突副本、软删除墓碑、只读隔离）与 AI 员工创建通知测试。"""

from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient

from core.server import create_app


@contextmanager
def make_node(tmp_path, monkeypatch, folder: str, device_name: str):
    ws = tmp_path / folder / "workspace"
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DEVICE_NAME", device_name)
    monkeypatch.delenv("PCA_DB", raising=False)
    monkeypatch.delenv("PCA_SECRETS", raising=False)
    with TestClient(create_app(), client=("127.0.0.1", 50000)) as client:
        yield client, client.app.state.pca


def ok(resp):
    assert resp.status_code == 200, resp.text
    return resp.json()


def test_wiki_sync_create_update_delete_and_idempotency(tmp_path, monkeypatch):
    with make_node(tmp_path, monkeypatch, "node_a", "MacBook") as (ca, sa), \
         make_node(tmp_path, monkeypatch, "node_b", "VPS") as (cb, sb):
        assert "wiki_sync_v1" in ok(ca.get("/api/env/info"))["capabilities"]

        # 1) MacBook 新增文档
        doc = ok(ca.post("/api/wiki/doc", json={
            "title": "配送安全规范",
            "category": "",
            "body": "雨天慢点骑，安全第一",
            "agent_access": True,
        }))
        path = doc["path"]
        ops_a = ok(ca.get("/api/wiki/sync/ops"))["ops"]
        assert any(o["path"] == path and o["action"] == "create" and o["origin_name"] == "MacBook" for o in ops_a)

        # 2) VPS 应用同步操作，校验落盘、wiki_changes 与 SSE 广播
        cur_b = sb.store.event_cursor()
        res1 = ok(cb.post("/api/wiki/sync/apply", json={"ops": ops_a}))
        assert res1["applied"] == 1 and res1["conflicts"] == 0
        synced_doc = ok(cb.get("/api/wiki/doc", params={"path": path}))
        assert synced_doc["title"] == "配送安全规范"
        assert "安全第一" in synced_doc["body"]
        events_b = [e for e in sb.store.events_since(cur_b) if e["type"] == "wiki"]
        assert events_b and events_b[-1]["action"] == "create" and events_b[-1]["origin_name"] == "MacBook"
        assert events_b[-1]["remote"] is True and events_b[-1]["title"] == "配送安全规范"
        changes_b = sb.store.list_wiki_changes(limit=10)
        assert any(c["path"] == path and c["actor"] == "MacBook" and c["action"] == "create" for c in changes_b)

        # 3) 幂等重放：重复应用同一批 ops 不再重复写也不重复广播
        cur_b2 = sb.store.event_cursor()
        res_dup = ok(cb.post("/api/wiki/sync/apply", json={"ops": ops_a}))
        assert res_dup["applied"] == 0 and res_dup["skipped"] >= 1
        assert [e for e in sb.store.events_since(cur_b2) if e["type"] == "wiki"] == []

        # 4) MacBook 更新文档 → 同步到 VPS
        doc2 = ok(ca.put("/api/wiki/doc", json={
            "path": path,
            "revision": doc["revision"],
            "title": "配送安全规范v2",
            "body": "雨雪天务必减速慢行",
        }))
        ops_a2 = ok(ca.get("/api/wiki/sync/ops"))["ops"]
        res_upd = ok(cb.post("/api/wiki/sync/apply", json={"ops": ops_a2}))
        assert res_upd["applied"] == 1
        assert ok(cb.get("/api/wiki/doc", params={"path": path}))["title"] == "配送安全规范v2"

        # 5) MacBook 删除文档 → 同步到 VPS，VPS 走软删除进 .trash 并广播删除事件
        ok(ca.delete("/api/wiki/doc", params={"path": path, "rev": doc2["revision"]}))
        ops_a3 = ok(ca.get("/api/wiki/sync/ops"))["ops"]
        cur_b3 = sb.store.event_cursor()
        res_del = ok(cb.post("/api/wiki/sync/apply", json={"ops": ops_a3}))
        assert res_del["applied"] == 1
        assert cb.get("/api/wiki/doc", params={"path": path}).status_code == 404
        assert list((sb.ws.root / ".trash").rglob(path))
        del_events = [e for e in sb.store.events_since(cur_b3) if e["type"] == "wiki" and e.get("deleted")]
        assert del_events and del_events[-1]["action"] == "delete" and del_events[-1]["origin_name"] == "MacBook"


def test_wiki_sync_conflict_preserves_both_versions(tmp_path, monkeypatch):
    with make_node(tmp_path, monkeypatch, "c_a", "MacBook") as (ca, _), \
         make_node(tmp_path, monkeypatch, "c_b", "VPS") as (cb, sb):
        # 初始同步同一文档到两台机
        doc_a = ok(ca.post("/api/wiki/doc", json={"title": "价目表", "category": "", "body": "基础版"}))
        path = doc_a["path"]
        ok(cb.post("/api/wiki/sync/apply", json={"ops": ok(ca.get("/api/wiki/sync/ops"))["ops"]}))
        doc_b = ok(cb.get("/api/wiki/doc", params={"path": path}))

        # 两端离线各自修改同一篇文档
        ok(ca.put("/api/wiki/doc", json={"path": path, "revision": doc_a["revision"], "body": "MacBook 改的报价"}))
        ok(cb.put("/api/wiki/doc", json={"path": path, "revision": doc_b["revision"], "body": "VPS 改的报价"}))

        # MacBook 变更同步到 VPS：不静默覆盖 VPS 本地稿，而是生成冲突副本并标注 conflict=True
        cur_b = sb.store.event_cursor()
        res = ok(cb.post("/api/wiki/sync/apply", json={"ops": ok(ca.get("/api/wiki/sync/ops"))["ops"]}))
        assert res["applied"] == 1 and res["conflicts"] == 1
        assert "VPS 改的报价" in ok(cb.get("/api/wiki/doc", params={"path": path}))["body"]
        conflict_items = [it for it in res["items"] if it["conflict"]]
        assert len(conflict_items) == 1
        cpath = conflict_items[0]["path"]
        conflict_doc = ok(cb.get("/api/wiki/doc", params={"path": cpath}))
        assert "冲突副本" in conflict_doc["title"]
        assert "MacBook 改的报价" in conflict_doc["body"]
        conflict_events = [e for e in sb.store.events_since(cur_b) if e["type"] == "wiki" and e.get("conflict")]
        assert len(conflict_events) == 1


def test_wiki_sync_security_and_agent_create_event(tmp_path, monkeypatch):
    with make_node(tmp_path, monkeypatch, "sec", "上海主站") as (client, state):
        # 1) 只读访客不得访问 /api/wiki/sync/*
        code = ok(client.post("/api/auth/pairings", json={"scopes": ["read"]}))["code"]
        token = ok(client.post("/api/auth/pair", json={"code": code, "client_label": "只读访客"}))["token"]
        headers = {"Authorization": f"Bearer {token}"}
        assert client.get("/api/wiki/sync/ops", headers=headers).status_code == 403
        assert client.post("/api/wiki/sync/apply", json={"ops": []}, headers=headers).status_code == 403

        # 2) 路径穿越被拒绝；仅内部文档同步时不把标题放进公开 SSE
        bad = ok(client.post("/api/wiki/sync/apply", json={"ops": [{
            "op_id": "op-bad-1",
            "origin_device": "peer-x",
            "origin_name": "Peer",
            "origin_seq": 1,
            "action": "create",
            "path": "../secrets.md",
            "title": "坏路径",
            "content": "hack",
            "content_sha": "1234",
            "parent_op_id": "",
        }]}))
        assert bad["applied"] == 0 and bad["rejected"] == 1

        cur = state.store.event_cursor()
        priv = ok(client.post("/api/wiki/sync/apply", json={"ops": [{
            "op_id": "op-priv-1",
            "origin_device": "peer-x",
            "origin_name": "MacBook",
            "origin_seq": 2,
            "action": "create",
            "path": "secret-note.md",
            "title": "绝密底价",
            "content": "---\ntitle: 绝密底价\nagent_access: false\n---\n仅内部可见",
            "content_sha": "",
            "parent_op_id": "",
        }]}))
        assert priv["applied"] == 1
        priv_ev = [e for e in state.store.events_since(cur) if e["type"] == "wiki"][-1]
        assert "title" not in priv_ev

        # 3) 创建 AI 员工发出带设备名与员工名的 SSE 通知事件
        cur_a = state.store.event_cursor()
        created = ok(client.post("/api/agents", json={"name": "售后专员", "description": "处理售后"}))
        agent_events = [e for e in state.store.events_since(cur_a) if e["type"] == "agent"]
        assert len(agent_events) == 1
        assert agent_events[0]["action"] == "create"
        assert agent_events[0]["name"] == "售后专员"
        assert agent_events[0]["actor"] == "上海主站"
        assert agent_events[0]["agent_id"] == created["id"]


def test_wiki_sync_shared_tables_row_merge_and_tombstones(tmp_path, monkeypatch):
    with make_node(tmp_path, monkeypatch, "tbl_a", "MacBook") as (ca, sa), \
         make_node(tmp_path, monkeypatch, "tbl_b", "VPS") as (cb, sb):
        # 1) MacBook 建共享表并写入初始行 r0，同步到 VPS
        t0 = ok(ca.post("/api/wiki/tables", json={
            "id": "orders",
            "title": "订单台账",
            "agent_access": True,
            "fields": [
                {"name": "customer", "label": "客户", "type": "string", "required": True, "ai_access": "write"},
                {"name": "status", "label": "状态", "type": "enum", "options": ["待确认", "已确认", "已完成"], "default": "待确认", "ai_access": "write"},
                {"name": "note", "label": "备注", "type": "string", "ai_access": "write"},
            ],
        }))
        r0 = ok(ca.post("/api/wiki/tables/orders/rows", json={"values": {"customer": "初始单", "note": "原备注"}}))["row"]
        r_del = ok(ca.post("/api/wiki/tables/orders/rows", json={"values": {"customer": "待删单"}}))["row"]

        ops_init = ok(ca.get("/api/wiki/sync/ops"))["ops"]
        cur_b = sb.store.event_cursor()
        res_init = ok(cb.post("/api/wiki/sync/apply", json={"ops": ops_init}))
        assert res_init["applied"] >= 1 and res_init["conflicts"] == 0
        synced = ok(cb.get("/api/wiki/tables/orders"))
        assert synced["title"] == "订单台账" and len(synced["rows"]) == 2
        ev_b = [e for e in sb.store.events_since(cur_b) if e["type"] == "wiki" and e.get("table_id") == "orders"]
        assert ev_b and ev_b[0]["remote"] is True and ev_b[0]["title"] == "订单台账"

        # 2) 两端离线并发修改同一张表：
        #    - MacBook 连发 2 个操作（新增 Row A1、新增 Row A2 + 改 r0.status + 删除 r_del）
        #    - VPS 新增 Row B + 改 r0.note
        r_a1 = ok(ca.post("/api/wiki/tables/orders/rows", json={"values": {"customer": "A新增1"}}))["row"]
        r_a2 = ok(ca.post("/api/wiki/tables/orders/rows", json={"values": {"customer": "A新增2"}}))["row"]
        ok(ca.patch(f"/api/wiki/tables/orders/rows/{r0['id']}", json={"values": {"status": "已确认"}}))
        ok(ca.delete(f"/api/wiki/tables/orders/rows/{r_del['id']}"))

        r_b = ok(cb.post("/api/wiki/tables/orders/rows", json={"values": {"customer": "B新增"}}))["row"]
        ok(cb.patch(f"/api/wiki/tables/orders/rows/{r0['id']}", json={"values": {"note": "B新备注"}}))

        # 3) 双向同步（先 A -> B，再 B -> A）：
        #    验证不产生 .conflict 副本、多 op 批处理不覆盖 B 新增行、同一行不同字段合并保留、删行墓碑不复活
        ops_a = ok(ca.get("/api/wiki/sync/ops"))["ops"]
        ops_b = ok(cb.get("/api/wiki/sync/ops"))["ops"]
        res_ab = ok(cb.post("/api/wiki/sync/apply", json={"ops": ops_a}))
        assert res_ab["conflicts"] == 0 and res_ab["rejected"] == 0
        res_ba = ok(ca.post("/api/wiki/sync/apply", json={"ops": ops_b}))
        assert res_ba["conflicts"] == 0 and res_ba["rejected"] == 0

        final_a = ok(ca.get("/api/wiki/tables/orders"))
        final_b = ok(cb.get("/api/wiki/tables/orders"))
        ids_a = {r["id"] for r in final_a["rows"]}
        ids_b = {r["id"] for r in final_b["rows"]}
        expected_ids = {r0["id"], r_a1["id"], r_a2["id"], r_b["id"]}
        assert ids_a == expected_ids
        assert ids_b == expected_ids
        assert r_del["id"] not in ids_a and r_del["id"] not in ids_b

        r0_a = next(r for r in final_a["rows"] if r["id"] == r0["id"])
        r0_b = next(r for r in final_b["rows"] if r["id"] == r0["id"])
        assert r0_a["values"] == {"customer": "初始单", "status": "已确认", "note": "B新备注"}
        assert r0_b["values"] == r0_a["values"]

        # 4) 恶意/损坏表同步载荷被严格拦截
        bad_tbl = ok(cb.post("/api/wiki/sync/apply", json={"ops": [
            {
                "op_id": "op-bad-tbl-1",
                "origin_device": "peer-evil",
                "origin_name": "Evil",
                "origin_seq": 1,
                "action": "create",
                "path": "_tables/../escape.json",
                "title": "坏表",
                "content": "{}",
                "content_sha": "",
                "parent_op_id": "",
            },
            {
                "op_id": "op-bad-tbl-2",
                "origin_device": "peer-evil",
                "origin_name": "Evil",
                "origin_seq": 2,
                "action": "create",
                "path": "_tables/broken.json",
                "title": "坏JSON",
                "content": "{not json",
                "content_sha": "",
                "parent_op_id": "",
            },
        ]}))
        assert bad_tbl["applied"] == 0 and bad_tbl["rejected"] == 2

        # 5) 软删除表同步：MacBook 删除表后同步到 VPS，VPS 移入 .trash 并广播删除事件
        rev_a = ok(ca.get("/api/wiki/tables/orders"))["revision"]
        ok(ca.delete("/api/wiki/tables/orders", params={"rev": rev_a}))
        ops_a_del = ok(ca.get("/api/wiki/sync/ops"))["ops"]
        # 先让 B 对齐 A 最新表状态再收到删除，或直接同步删除（注意 A 在 step3 已收到 ops_b，最新 op 链对齐）
        cur_del = sb.store.event_cursor()
        res_del = ok(cb.post("/api/wiki/sync/apply", json={"ops": ops_a_del}))
        assert res_del["applied"] == 1
        assert cb.get("/api/wiki/tables/orders").status_code == 404
        assert list((sb.ws.root / ".trash").rglob("orders.json"))
        del_evs = [e for e in sb.store.events_since(cur_del) if e["type"] == "wiki" and e.get("table_id") == "orders" and e.get("deleted")]
        assert len(del_evs) == 1

