// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCompanyProposals } from "../../pages/Proposals";
import type { Proposal } from "../types";

const proposal = (id: number, status: Proposal["status"] = "open"): Proposal =>
  ({
    id,
    run_id: 1,
    persona_id: "p",
    persona_version: "v0",
    scope: "company",
    category: "feedback",
    target: "wiki_fact",
    target_ref: null,
    title: "提案" + id,
    rationale: "",
    base_sha: null,
    before_text: null,
    after_text: null,
    payload: {},
    applied_patch: null,
    signature: "sig-" + id,
    sensitive: false,
    source_annotation_ids: [],
    status,
    decided_at: null,
    decision_note: null,
    applied_ref: null,
    reverted_at: null,
    revert_note: null,
    boss_notified: false,
    boss_ack_at: null,
    created_at: id,
  }) as Proposal;

function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((r) => { resolve = r; }), resolve };
}

const proposalProposals = vi.fn();
const client = { proposalProposals };
let onEventHandler: ((e: { type: string }) => void) | undefined;
const conn = {
  identityKey: "dev-1",
  generation: 1,
  events: {
    onEvent: (fn: (e: { type: string }) => void) => { onEventHandler = fn; return () => {}; },
    onReconnect: () => () => {},
  },
};

vi.mock("../index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../index")>()),
  useDeviceConn: () => conn,
  useClient: () => client,
}));

let root: Root;
let latest: ReturnType<typeof useCompanyProposals>;

function Harness() {
  latest = useCompanyProposals("wiki_fact", true);
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  document.body.replaceChildren();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  proposalProposals.mockReset();
  onEventHandler = undefined;
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("follows up with a fresh reload when local update() supersedes an in-flight SSE reload", async () => {
  const a = proposal(1, "open");
  const b = proposal(2, "open");
  const aDone = proposal(1, "accepted");
  const bDone = proposal(2, "accepted");
  const cNew = proposal(3, "open");

  const inflight = deferred<Proposal[]>();
  proposalProposals
    .mockResolvedValueOnce([a, b])       // initial load
    .mockImplementationOnce(() => inflight.promise) // SSE reload carrying B done + C new
    .mockResolvedValueOnce([cNew]);      // follow-up reload triggered after update() superseded inflight

  await act(async () => { root.render(<Harness />); });
  expect(latest.items?.map((x) => x.id)).toEqual([1, 2]);

  // SSE event triggers reload while local POST response for A is still in flight
  await act(async () => {
    onEventHandler?.({ type: "proposal" });
    await vi.advanceTimersByTimeAsync(150);
  });
  expect(proposalProposals).toHaveBeenCalledTimes(2);

  // Local POST response for A arrives and calls update(), superseding the in-flight reload
  await act(async () => {
    latest.update(aDone);
  });
  // Resolve the superseded SSE reload (which had remote B done & C new)
  await act(async () => {
    inflight.resolve([cNew]);
    await Promise.resolve();
  });

  // Follow-up reload must have run so remote B's removal and C's arrival are not lost
  expect(proposalProposals).toHaveBeenCalledTimes(3);
  expect(latest.items?.map((x) => x.id)).toEqual([3]);
  expect(latest.items?.some((x) => x.id === bDone.id)).toBe(false);
});
