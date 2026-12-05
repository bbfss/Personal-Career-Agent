// 员工历史导入：导入的对话仅用于整理提议。
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { Check, FileText, Plus, Upload, X } from "lucide-react";
import {
  dayLabel, useClient, useDeviceConn,
  type Agent, type ImportBatch, type ImportBatchDetail, type ImportedMessage,
} from "../core";
import { cx, errText, Modal, Spinner, toast } from "../ui";
import { CountPill, FoldSection, useFold } from "./Proposals";

const ACCEPT = ".csv,.jsonl,.ndjson";
const okFile = (f: File) => /\.(csv|jsonl|ndjson)$/i.test(f.name);
const pad = (n: number) => String(n).padStart(2, "0");
const shortDate = (sec: number) => {
  const t = new Date(sec * 1000);
  const md = `${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
  return t.getFullYear() === new Date().getFullYear() ? md : `${t.getFullYear()}-${md}`;
};

function useImportScope() {
  const conn = useDeviceConn();
  const client = useClient();
  const readOnly = !!conn && conn.status.phase === "online" && !conn.scopes.includes("operate");
  return { conn, client, readOnly };
}

function StatusPill({ b }: { b: ImportBatch }) {
  if (b.running && (b.pending_count > 0 || b.reply_count > b.proposed_count + b.processed_count))
    return <span className="pill pill-blue">提议中</span>;
  if (b.pending_count > 0) return <span className="pill pill-blue">待提议 {b.pending_count}</span>;
  if (b.reply_count === 0) return <span className="pill pill-gray">无回复样本</span>;
  if (b.proposed_count > 0)
    return <span className="pill pill-ok" title={b.processed_count ? `已提议 ${b.proposed_count} · 已筛查 ${b.processed_count}` : undefined}>已提议 {b.proposed_count}</span>;
  return <span className="pill pill-gray">已筛查 {b.processed_count}</span>;
}

// ---------------------------------------------------------------- 主体

export function HistoryImports({ agent }: { agent: Pick<Agent, "id" | "persona_id"> }) {
  const { conn, client, readOnly } = useImportScope();
  const [batches, setBatches] = useState<ImportBatch[]>();
  const [error, setError] = useState("");
  // undefined：默认选中最新批次；null：用户收起
  const [picked, setPicked] = useState<string | null>();
  const [files, setFiles] = useState<File[]>([]);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [detailTick, setDetailTick] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  // 没有批次时展开（露出拖放区），有批次在提议中时展开，其余默认收起：批次详情里的对话流很长
  const busyBatches = batches?.filter((b) => b.running || b.pending_count > 0).length ?? 0;
  const fold = useFold(batches === undefined ? undefined : !batches.length || busyBatches > 0);

  const load = useCallback(() => {
    const gen = conn?.generation;
    return client.imports(agent)
      .then((list) => { if (gen === conn?.generation) { setBatches(list); setError(""); } })
      .catch((e) => { if (gen === conn?.generation) setError(errText(e)); });
  }, [conn, client, agent]);
  useEffect(() => { setBatches(undefined); setPicked(undefined); setError(""); }, [client, agent]);
  useEffect(() => { void load(); }, [load]);

  const selected = picked === null ? undefined : batches?.find((b) => b.id === picked) ?? batches?.[0];
  const selectedRef = useRef(selected?.id);
  selectedRef.current = selected?.id;

  useEffect(() => {
    if (!conn) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let detail = false;
    const schedule = (refreshDetail: boolean) => {
      detail ||= refreshDetail;
      clearTimeout(timer);
      timer = setTimeout(() => {
        void load();
        if (detail) setDetailTick((n) => n + 1);
        detail = false;
      }, 300);
    };
    const offEvent = conn.events.onEvent((e) => {
      if (e.type === "import_batch" && e.persona_id === agent.persona_id) schedule(!e.deleted && e.batch_id === selectedRef.current);
      else if (e.type === "proposal" && e.persona_id === agent.persona_id) schedule(true);
    });
    const offReconnect = conn.events.onReconnect(() => schedule(true));
    return () => { clearTimeout(timer); offEvent(); offReconnect(); };
  }, [conn, agent, load]);

  const addFiles = (list: FileList | File[] | null) => {
    if (readOnly) return;
    const all = [...(list ?? [])];
    if (!all.length) return;
    const good = all.filter(okFile);
    const bad = all.filter((f) => !okFile(f));
    if (bad.length) toast(`已忽略不支持的文件：${bad.map((f) => f.name).join("、")}`, "error");
    if (!good.length) return;
    setFiles((cur) => [...cur, ...good.filter((f) => !cur.some((c) => c.name === f.name && c.size === f.size))]);
    setUploadOpen(true);
  };
  const pick = () => { if (!readOnly) input.current?.click(); };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (!readOnly) addFiles(e.dataTransfer.files);
  };
  const dragProps = readOnly ? {} : {
    // 收起时拖入文件自动展开，露出拖放区
    onDragOver: (e: DragEvent) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); if (!fold.open) fold.set(true); } },
    onDragLeave: (e: DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); },
    onDrop,
  };
  const closeUpload = () => { setUploadOpen(false); setFiles([]); };
  const uploaded = (b: ImportBatch) => {
    closeUpload();
    setBatches((cur) => [b, ...(cur ?? []).filter((x) => x.id !== b.id)]);
    setPicked(b.id);
    fold.set(true);
    toast(`已导入 ${b.conversation_count} 段对话 · ${b.reply_count} 条人工回复`, "ok");
    void load();
  };
  const removed = (id: string) => {
    setBatches((cur) => cur?.filter((x) => x.id !== id));
    setPicked(undefined);
    void load();
  };

  const replies = batches?.reduce((n, b) => n + b.reply_count, 0) ?? 0;
  return <FoldSection fold={fold} title="历史对话导入" {...dragProps}
    summary={error && !batches ? <span className="pill pill-red">加载失败</span>
      : !batches ? <span className="text-faint">加载中…</span>
      : !batches.length ? <CountPill active={false}>未导入</CountPill>
      : <>
        <CountPill active={busyBatches > 0}>{busyBatches > 0 ? `${busyBatches} 个批次提议中` : `${batches.length} 个导入批次`}</CountPill>
        <span className="tabular-nums text-faint">{busyBatches > 0 ? `共 ${batches.length} 个批次` : `${replies} 条人工回复`}</span>
      </>}
    actions={<>
      {!readOnly && <button type="button" className="btn-outline" onClick={pick}><Upload className="h-4 w-4" aria-hidden />上传聊天记录</button>}
      <input ref={input} type="file" multiple accept={ACCEPT} className="hidden" aria-hidden tabIndex={-1}
        onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
    </>}>
    {error && !batches ? <p role="alert" className="flex flex-wrap items-center gap-3 text-[13px] text-danger">{error}<button type="button" className="btn-outline" onClick={() => void load()}>重试</button></p>
      : !batches ? <Spinner />
      : batches.length > 0 ? <>
        <BatchTable batches={batches} selectedId={selected?.id} onPick={(id) => setPicked(id === selected?.id ? null : id)} />
        {selected && <BatchViewer key={selected.id} agent={agent} batch={selected} tick={detailTick} onDeleted={removed} />}
      </>
      : readOnly && <p className="rounded-lg border border-dashed border-line px-3 py-4 text-center text-[13px] text-muted">还没有导入的聊天记录</p>}

    {!readOnly && <button type="button" onClick={pick}
      className={cx("flex w-full flex-col items-center gap-1.5 rounded-lg border border-dashed px-4 py-5 text-center text-[13px] transition-colors duration-150",
        dragging ? "border-primary bg-primary-soft/40 text-primary" : "border-input-line text-muted hover:border-faint/60 hover:bg-hover/60 hover:text-fg")}>
      <Upload className={cx("h-4 w-4", dragging ? "text-primary" : "text-faint")} aria-hidden />
      <span>拖入 CSV 或 JSONL 聊天记录 · 一个文件对应一位客户</span>
      <span className="text-2xs text-faint">手机号、身份证等自动脱敏</span>
    </button>}

    <UploadModal open={uploadOpen} agent={agent} files={files} onFiles={setFiles} onAdd={pick} onClose={closeUpload} onDone={uploaded} />
  </FoldSection>;
}

// ---------------------------------------------------------------- 批次列表

function BatchTable({ batches, selectedId, onPick }: { batches: ImportBatch[]; selectedId?: string; onPick: (id: string) => void }) {
  return <div className="overflow-x-auto rounded-lg border border-line">
    <table className="w-full border-collapse text-[13px]">
      <thead>
        <tr className="border-b border-line bg-sunken/60 text-left text-2xs text-muted">
          <th scope="col" className="px-3 py-2 font-medium">批次</th>
          <th scope="col" className="px-3 py-2 font-medium">员工</th>
          <th scope="col" className="px-3 py-2 text-right font-medium">对话</th>
          <th scope="col" className="px-3 py-2 text-right font-medium">人工回复</th>
          <th scope="col" className="px-3 py-2 font-medium">状态</th>
          <th scope="col" className="px-3 py-2 font-medium"><span className="sr-only">导入日期</span></th>
        </tr>
      </thead>
      <tbody>
        {batches.map((b) => {
          const on = b.id === selectedId;
          return <tr key={b.id} onClick={() => onPick(b.id)}
            className={cx("cursor-pointer border-b border-line transition-colors duration-100 last:border-b-0", on ? "bg-hover" : "hover:bg-hover/60")}>
            <td className="max-w-[260px] px-3 py-2">
              <button type="button" aria-expanded={on} className="block max-w-full truncate text-left font-medium"
                onClick={(e) => { e.stopPropagation(); onPick(b.id); }} title={b.file_names.join("、")}>{b.label}</button>
            </td>
            <td className="whitespace-nowrap px-3 py-2 text-muted">{b.staff_name || "—"}</td>
            <td className="px-3 py-2 text-right tabular-nums">{b.conversation_count}</td>
            <td className="px-3 py-2 text-right tabular-nums">{b.reply_count}</td>
            <td className="px-3 py-2"><StatusPill b={b} /></td>
            <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-faint">{shortDate(b.created_at)}</td>
          </tr>;
        })}
      </tbody>
    </table>
  </div>;
}

// ---------------------------------------------------------------- 只读对话

const DIVIDER_GAP = 5 * 60;
const sameDay = (a: number, b: number) => new Date(a * 1000).toDateString() === new Date(b * 1000).toDateString();

function BatchViewer({ agent, batch, tick, onDeleted }: { agent: Pick<Agent, "id" | "persona_id">; batch: ImportBatch; tick: number; onDeleted: (id: string) => void }) {
  const { conn, client, readOnly } = useImportScope();
  const [data, setData] = useState<ImportBatchDetail>();
  const [error, setError] = useState("");
  const [tab, setTab] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    const gen = conn?.generation;
    client.importDetail(agent, batch.id)
      .then((d) => { if (gen === conn?.generation) { setData(d); setError(""); } })
      .catch((e) => { if (gen === conn?.generation) setError(errText(e)); });
  }, [conn, client, agent, batch.id]);
  useEffect(load, [load, tick]);

  const convs = data?.conversations ?? [];
  const conv = convs.find((c) => c.contact_id === tab) ?? convs[0];

  const remove = async () => {
    setBusy(true);
    try {
      const r = await client.deleteImport(agent, batch.id);
      setConfirm(false);
      toast(r.kept_annotations ? `已删除批次，保留 ${r.kept_annotations} 条已提议样本` : "已删除批次", "ok");
      onDeleted(batch.id);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return <div className="overflow-hidden rounded-lg border border-line">
    <div className="flex items-center gap-2 border-b border-line bg-sunken/60 px-3 py-1.5 text-[13px]">
      <span className="min-w-0 truncate font-medium">{batch.label}</span>
      <span className="shrink-0 text-2xs text-faint">只读 · 不进收件箱</span>
      <span className="flex-1" />
      {!readOnly && <button type="button" className="btn-outline h-7 shrink-0 px-2.5 text-[12.5px] text-danger" onClick={() => setConfirm(true)}>删除批次</button>}
    </div>
    {error && !data ? <p role="alert" className="flex flex-wrap items-center gap-3 p-3 text-[13px] text-danger">{error}<button type="button" className="btn-outline" onClick={load}>重试</button></p>
      : !data ? <div className="p-3"><Spinner /></div>
      : !conv ? <p className="p-3 text-[13px] text-muted">这个批次没有对话</p>
      : <>
        {convs.length > 1 && <div role="tablist" aria-label="客户" className="flex gap-1 overflow-x-auto px-3 pt-2">
          {convs.map((c) => {
            const on = c.contact_id === conv.contact_id;
            return <button key={c.contact_id} type="button" role="tab" aria-selected={on} onClick={() => setTab(c.contact_id)}
              className={cx("h-7 shrink-0 whitespace-nowrap rounded-md px-2.5 text-[12.5px] transition-colors", on ? "bg-hover font-medium text-fg" : "text-muted hover:bg-hover/60 hover:text-fg")}>
              {c.display_name}
            </button>;
          })}
        </div>}
        <MessageStream key={conv.contact_id} messages={conv.messages} label={conv.display_name} />
      </>}
    <Modal open={confirm} onClose={() => !busy && setConfirm(false)} title={`删除「${batch.label}」？`}>
      <p className="text-muted">将删除导入的 {batch.conversation_count} 段对话和尚未提议的样本。已经生成的提议和已提议的样本会保留。</p>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={() => setConfirm(false)} disabled={busy}>取消</button>
        <button type="button" className="btn-danger" disabled={busy} onClick={remove}>{busy && <Spinner />}确认删除</button>
      </div>
    </Modal>
  </div>;
}

function MessageStream({ messages, label }: { messages: ImportedMessage[]; label: string }) {
  const items = useMemo(() => messages.map((m, i) => {
    const prev = messages[i - 1];
    const divider = !prev || m.created_at - prev.created_at >= DIVIDER_GAP || !sameDay(prev.created_at, m.created_at);
    const first = divider || prev.role !== m.role;
    return { m, divider, first };
  }), [messages]);
  return <div role="log" aria-label={`与 ${label} 的历史对话`} className="flex max-h-[420px] flex-col overflow-y-auto px-3 pb-3 pt-1">
    {items.map(({ m, divider, first }) => {
      const sys = m.role === "system" || m.kind === "event";
      const left = m.role === "customer";
      return <div key={m.id} className="flex flex-col">
        {divider && <span className="mb-1 mt-3 self-center text-2xs tabular-nums text-faint">{dayLabel(m.created_at)}</span>}
        {sys ? <span className="my-1 self-center rounded-full bg-hover px-3 py-0.5 text-2xs text-muted">{m.text}</span>
          : <div className={cx("max-w-[78%] whitespace-pre-wrap break-words rounded-xl px-3 py-1.5 text-[13px] leading-relaxed sm:max-w-[68%]",
            left ? "self-start bg-bubble" : "self-end bg-primary-soft", first ? "mt-2" : "mt-0.5")}>
            {m.kind === "file" ? <span className="inline-flex items-center gap-1.5 text-muted"><FileText className="h-3.5 w-3.5" aria-hidden />{m.text || "[文件]"}</span> : m.text}
          </div>}
        {m.learned && m.turn_last && <span className="mt-0.5 inline-flex items-center gap-0.5 self-end text-2xs text-ok"><Check className="h-3 w-3" aria-hidden />已加入学习</span>}
      </div>;
    })}
  </div>;
}

// ---------------------------------------------------------------- 上传

function UploadModal({ open, agent, files, onFiles, onAdd, onClose, onDone }: {
  open: boolean; agent: Pick<Agent, "id" | "persona_id">; files: File[];
  onFiles: (f: File[]) => void; onAdd: () => void; onClose: () => void; onDone: (b: ImportBatch) => void;
}) {
  const { client } = useImportScope();
  const [staff, setStaff] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { if (!open) { setLabel(""); setError(""); } }, [open]);
  const submit = async () => {
    if (busy || !files.length) return;
    setBusy(true);
    setError("");
    try {
      onDone(await client.uploadImports(agent, files, { staff_name: staff, label }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const enter = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); }
  };
  return <Modal open={open} onClose={() => !busy && onClose()} title="上传聊天记录" width={460}>
    <div className="flex flex-col gap-4">
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <span className="text-[13px] font-medium text-muted">文件 <span className="tabular-nums text-faint">{files.length}</span></span>
          <button type="button" className="btn-ghost h-7 px-2 text-[12.5px]" onClick={onAdd} disabled={busy}><Plus className="h-3.5 w-3.5" aria-hidden />添加</button>
        </div>
        {files.length ? <ul className="flex max-h-48 flex-col overflow-y-auto rounded-md border border-line">
          {files.map((f, i) => <li key={`${f.name}-${f.size}-${i}`} className="flex items-center gap-2 border-b border-line px-2.5 py-1.5 text-[13px] last:border-b-0">
            <FileText className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{f.name}</span>
            <button type="button" className="icon-btn h-6 w-6 shrink-0" aria-label={`移除 ${f.name}`} disabled={busy}
              onClick={() => onFiles(files.filter((_, j) => j !== i))}><X className="h-3.5 w-3.5" /></button>
          </li>)}
        </ul> : <p className="rounded-md border border-dashed border-line px-3 py-3 text-center text-[13px] text-muted">未选择文件</p>}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1.5">
          <span className="text-[13px] font-medium text-muted">员工</span>
          <input className="input" autoComplete="off" value={staff} placeholder="例如：小周" disabled={busy} onKeyDown={enter} onChange={(e) => setStaff(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-[13px] font-medium text-muted">批次名</span>
          <input className="input" autoComplete="off" value={label} placeholder="按文件名自动生成" disabled={busy} onKeyDown={enter} onChange={(e) => setLabel(e.target.value)} />
        </label>
      </div>
      {error && <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>取消</button>
        <button type="button" className="btn-primary" onClick={submit} disabled={busy || !files.length}>{busy && <Spinner />}上传</button>
      </div>
    </div>
  </Modal>;
}
