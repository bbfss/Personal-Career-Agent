"""Replay only the wording boundary from frozen evidence drafts on local Ollama."""
import argparse
import http.client
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from prompt_research_replay import evaluate, index, read_rows, validate

def local_chat(messages, port):
    # No untrusted URLs, HTTP_PROXY, redirects, cloud fallback or remote adapters.
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=240)
    try:
        body = json.dumps({"model": "qwen3:4b-instruct-2507", "messages": messages,
            "stream": False, "think": False, "options": {"temperature": 0, "seed": 42,
            "num_ctx": 4096, "num_predict": 192}}, ensure_ascii=False).encode()
        conn.request("POST", "/api/chat", body, {"Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f"Loopback model returned {response.status}")
        return json.loads(response.read())["message"]
    finally:
        conn.close()

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--cases", required=True, type=Path)
    ap.add_argument("--predictions", required=True, type=Path)
    ap.add_argument("--port", type=int, default=19371)
    ap.add_argument("--strategy", choices=("two_stage", "style_choice"), default="two_stage")
    args = ap.parse_args()
    if ROOT in args.predictions.resolve().parents:
        ap.error("private replies must be written OUTSIDE the checkout")
    cases = read_rows(args.cases)
    validate(index(cases))
    predicted, counts = [], {"model_calls":0, "text_changed":0}
    for case in cases:
        errors = []
        def generate(messages):
            counts["model_calls"] += 1
            try:
                return local_chat(messages, args.port)
            except Exception as e:
                errors.append(type(e).__name__)
                raise
        def observe(outcome):
            key = "boundary_" + outcome
            counts[key] = counts.get(key, 0) + 1
        reply = compose(case, generate, observe, strategy=args.strategy)
        if errors:
            raise RuntimeError(f"local generation failed ({errors[0]}); no scores written")
        counts["text_changed"] += int(reply != case["draft"])
        import unicodedata
        def words(s):
            return "".join(c for c in s if not c.isspace() and not unicodedata.category(c).startswith("P"))
        counts["nonpunctuation_changes"] = counts.get("nonpunctuation_changes", 0) + int(
            words(reply) != words(case["draft"]))
        predicted.append({"case_id":case["case_id"], "reply": reply})
    stats = evaluate(cases, predicted)
    with args.predictions.open("x", encoding="utf-8") as output:
        for row in predicted:
            output.write(json.dumps(row, ensure_ascii=False) + "\n")
    print(json.dumps({**stats, **counts}, ensure_ascii=False))

def compose(case, generate, observe=None, strategy="two_stage"):
    from core.prompt.research_surface import rewrite, style_pairs
    pairs = style_pairs("\n".join(json.dumps(p, ensure_ascii=False) for p in case.get("examples", [])))
    if strategy == "style_choice":
        from core.prompt.research_style_choice import choose as rewrite
    return rewrite([{"text":case["draft"]}], case["customer"], pairs, generate=generate, observe=observe)[0]["text"]

if __name__ == "__main__":
    main()
