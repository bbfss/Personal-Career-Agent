// @vitest-environment jsdom
import { act, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DeviceContext, parseHomeRoute, type AgentSummary, type DeviceConn, type Proposal } from "../index";
import { ProposalInbox } from "../../pages/ProposalInbox";

const records = (id:number, title:string, target:Proposal["target"], persona_id:string, extra:Partial<Proposal> = {}) => ({
  id,title,target,persona_id,persona_version:"v1",status:"open",category:target === "example" ? "example" : "feedback",
  payload:target === "wiki_fact" ? {action:"update_doc"} : {},created_at:id,rationale:"",before_text:"原文",after_text:"改写",
  ...extra,
}) as Proposal;
const agent = (id:string) => ({id,name:id === "a" ? "阿青" : "小陈",avatar:"",enabled:true,persona_id:id,active_version:"v1"}) as AgentSummary;
const roster = [agent("a"),agent("b")];
function makeConn(key:string, rows:Proposal[], canOperate=true) {
  const client = {
    proposalProposals: vi.fn(async ({scope,target,status}: {scope:string;target?:string;status?:string}) =>
      rows.filter(p => scope === (["wiki_fact","skill_sop"].includes(p.target) ? "company" : "persona") &&
        (!target || p.target === target) && (!status || p.status === status))),
    acceptProposal: vi.fn(async (id:number) => ({...rows.find(p => p.id === id)!,status:"accepted" as const})),
  };
  return {key,name:key,identityKey:key,generation:1,status:{phase:"online"},canOperate,client,
    platform:"windows",media:{param:()=>null},events:{onEvent:()=>()=>{},onReconnect:()=>()=>{}}} as unknown as DeviceConn & {client:typeof client};
}
let devices:ReturnType<typeof makeConn>[]=[];
function useTestConn(key?:string) {
  const context = useContext(DeviceContext);
  return devices.find(c => c.key === (key || context)) || devices[0];
}
vi.mock("../index",async orig => ({...(await orig<typeof import("../index")>()),
  useDeviceConn:(key?:string) => useTestConn(key),useClient:(key?:string) => useTestConn(key).client,
  useDeviceAgents:()=>({agents:roster}),sourceLabel:(c:DeviceConn)=>c.name,useMergedConvs:()=>({convs:[]}),
}));
let root:Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.stubGlobal("requestAnimationFrame",(f:FrameRequestCallback)=>setTimeout(()=>f(0),0));
  root=createRoot(document.body.appendChild(document.createElement("div")));
  devices=[makeConn("desktop",[
    records(1,"历史问法","example","a"), records(2,"无归属旧项","persona_style",""),
    records(3,"双人核对","wiki_fact","a",{source_persona_ids:["b","a","a"]}),
    records(4,"仅小陈","playbook_rule","b"),
  ]),makeConn("remote",[records(1,"新知识","wiki_fact","a"),records(8,"新流程","skill_sop","a")])];
});
afterEach(async () => {await act(async () => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals();});
function group(title:string) {
  return [...document.querySelectorAll<HTMLButtonElement>("h2 button")].find(b=>b.textContent?.includes(title))!;
}
function review(title:string) {
  return [...document.querySelectorAll<HTMLDetailsElement>("[data-review-row] > details")].find(el=>el.querySelector("summary")?.textContent?.includes(title))!;
}
async function expand(details: HTMLDetailsElement) {
  await act(async () => { details.open=true; details.dispatchEvent(new Event("toggle")); });
}
it("opens the mixed workbench route, groups across sources, and keeps a shared or unassigned change exactly once",async () => {
  expect(parseHomeRoute("reviews")).toEqual({view:"proposals",kind:"reviews"});
  await act(async () => root.render(<ProposalInbox kind="reviews" connections={devices}/>));
  expect([...document.querySelectorAll("h2")].map(x=>x.textContent)).toEqual(expect.arrayContaining([
    expect.stringContaining("阿青3 条待审"),expect.stringContaining("小陈1 条待审"),expect.stringContaining("共同来源1 条待审"),expect.stringContaining("未归属人格1 条待审"),
  ]));
  const section = group("阿青3").closest("section")!;
  expect(section.querySelectorAll("[data-review-row]")).toHaveLength(3);
  expect(document.querySelectorAll("[data-review-row]")).toHaveLength(6);
  expect(review("新知识").textContent).toContain("remote");
  expect(document.querySelectorAll("[data-proposal]")).toHaveLength(0);
  if (group("阿青3").getAttribute("aria-expanded") !== "true") await act(async () => group("阿青3").click());
  await act(async () => group("阿青3").click());
  expect(section.querySelector("[hidden]")).not.toBeNull();
});
it("sends accept to the original source even if another device has proposal ID 1, retaining the other row and reversible history",async () => {
  await act(async () => root.render(<ProposalInbox kind="reviews" connections={devices}/>));
  await expand(review("新知识"));
  const accept = [...review("新知识").querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent==="接受：新知识")!;
  await act(async () => accept.click());
  expect(devices[1].client.acceptProposal).toHaveBeenCalledOnce();
  expect(devices[0].client.acceptProposal).not.toHaveBeenCalled();
  expect(review("历史问法")).toBeTruthy(); expect(review("新知识")).toBeUndefined();
  expect(document.body.textContent).toContain("撤回：新知识");
});
it("keeps filtered deep links focused, reads only their category, and preserves read-only controls",async () => {
  devices=[makeConn("desktop",[records(1,"不可写","example","b")],false)];
  await act(async () => root.render(<ProposalInbox kind="style" focus={{device:"desktop",personaId:"b"}} connections={devices}/>));
  expect(group("小陈").getAttribute("aria-expanded")).toBe("true");
  expect(devices[0].client.proposalProposals.mock.calls.every(([params])=>params.scope==="persona")).toBe(true);
  await expand(review("不可写"));
  expect([...review("不可写").querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent==="接受：不可写")?.disabled).toBe(true);
});

it("preserves an in-progress inline wiki edit when its detail is folded and reopened",async () => {
  await act(async () => root.render(<ProposalInbox kind="reviews" connections={devices}/>));
  const detail=review("新知识");
  await expand(detail);
  const edit = [...detail.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent==="编辑：新知识")!;
  await act(async () => edit.click());
  const form=detail.querySelector("textarea")!;
  expect(form).toBeTruthy();
  await act(async () => {detail.open=false; detail.dispatchEvent(new Event("toggle"));});
  await expand(detail);
  expect(detail.querySelector("textarea")).toBe(form);
});
it("bulk review remains limited to that persona, category and physical source",async () => {
  devices=[makeConn("desktop",[records(3,"另一位的口径","wiki_fact","b"),records(4,"另一端","wiki_fact","a")]),
    makeConn("remote",[records(3,"本次口径","wiki_fact","a"),records(4,"敏感口径","wiki_fact","a",{sensitive:true})])];
  await act(async () => root.render(<ProposalInbox kind="reviews" connections={devices}/>));
  const scope=group("阿青3").closest("section")!;
  const bulk=[...scope.querySelectorAll("details")].find(el=>el.querySelector("summary")?.textContent?.includes("批量审阅"))!;
  const remote=[...bulk.querySelectorAll("span")].find(el=>el.textContent==="remote · 知识库")!.parentElement!;
  await act(async () => remote.querySelector("button")!.click());
  expect(devices[1].client.acceptProposal.mock.calls).toEqual([[3]]);
  expect(devices[0].client.acceptProposal).not.toHaveBeenCalled();
});
