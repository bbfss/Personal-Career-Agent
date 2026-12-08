"""Run preselected historical/synthetic cases against a local Ollama. No delivery."""
import argparse
import json
import sys
from pathlib import Path
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from core.single_pass_contrastive import replay_messages
from scripts.prompt_research_replay import evaluate, read_rows


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError("refusing redirect from loopback")


def generate(cases, call):
    out = []
    for row in cases:
        reply = call(replay_messages(row))
        if not isinstance(reply, str) or not reply.strip():
            raise ValueError("model returned no answer")
        out.append({"case_id": row["case_id"], "reply": reply})
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--cases", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path, help="new local file outside the checkout")
    ap.add_argument("--port", type=int, default=19371)
    args = ap.parse_args()
    if not 1 <= args.port <= 65535 or args.out.resolve().is_relative_to(ROOT):
        ap.error("use a valid loopback port and output outside the checkout")
    # The server must be configured local-only, using preinstalled local weights.
    opener = build_opener(NoRedirect(), ProxyHandler({}))
    def call(messages):
        payload = {"model": "qwen3:4b-instruct-2507", "stream": False, "think": False,
                   "format": "json", "messages": messages, "options": {
                       "temperature": 0, "seed": 42, "num_ctx": 4096, "num_predict": 192}}
        req = Request(f"http://127.0.0.1:{args.port}/api/chat",
                      data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"})
        with opener.open(req, timeout=120) as res:
            return json.loads(json.load(res)["message"]["content"]).get("reply")
    cases = read_rows(args.cases)
    evaluate(cases)  # reject missing cases and leaking demo groups before inference
    outputs = generate(cases, call)
    score = evaluate(cases, outputs)
    with args.out.open("x", encoding="utf-8") as f:
        for row in outputs:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
    print(json.dumps(score))


if __name__ == "__main__":
    main()
