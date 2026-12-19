"""Offline, transport-free paired replay scorer; prints aggregate counts only."""
import argparse
import json
from pathlib import Path


def read_rows(path):
    with Path(path).open(encoding="utf-8-sig") as stream:
        return [json.loads(line) for line in stream if line.strip()]


def index(rows):
    mapped = {}
    for row in rows:
        key = row.get("case_id")
        if not isinstance(key, str) or not key or key in mapped:
            raise ValueError("missing or duplicate case_id")
        mapped[key] = row
    return mapped


def validate(cases):
    if not cases:
        raise ValueError("no replay cases")
    heldout = {row["source_group"] for row in cases.values()}
    for row in cases.values():
        if not all(isinstance(row.get(f), str) and row[f].strip()
                   for f in ("customer", "draft", "source_group")):
            raise ValueError("missing customer, draft or source group")
        groups = row["example_groups"]
        if not isinstance(groups, list) or heldout.intersection(groups):
            raise ValueError("training/holdout group overlap")
        for example in row.get("examples", []):
            if example.get("source_group") not in groups:
                raise ValueError("unknown training source")
        if not isinstance(row.get("checks"), list) or not row["checks"]:
            raise ValueError("checks required")
        for check in row["checks"]:
            if not check.get("name") or not (check.get("required_any") or check.get("forbidden")):
                raise ValueError("empty check")
            for k in ("required_any", "forbidden"):
                terms = check.get(k, [])
                if not isinstance(terms, list) or not all(isinstance(t, str) and t.strip() for t in terms):
                    raise ValueError("invalid lexical check")


def evaluate(cases, predictions=None):
    cases = index(cases)
    validate(cases)
    outputs = None if predictions is None else index(predictions)
    if outputs is not None and set(outputs) != set(cases):
        raise ValueError("predictions must match every case exactly")
    result = dict(cases=len(cases), source_groups=len({r["source_group"] for r in cases.values()}),
                  checks=0, checks_passed=0, cases_passed=0)
    for key, case in cases.items():
        reply = case["draft"] if outputs is None else outputs[key].get("reply")
        if not isinstance(reply, str) or not reply.strip():
            raise ValueError("nonempty reply required")
        ok = True
        for check in case["checks"]:
            wanted, banned = check.get("required_any", []), check.get("forbidden", [])
            good = (not wanted or any(s in reply for s in wanted)) and not any(s in reply for s in banned)
            result["checks"] += 1
            result["checks_passed"] += int(good)
            ok &= good
        result["cases_passed"] += int(ok)
    return result


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--cases", type=Path, required=True)
    ap.add_argument("--predictions", type=Path)
    args = ap.parse_args()
    try:
        print(json.dumps(evaluate(read_rows(args.cases),
                                  read_rows(args.predictions) if args.predictions else None)))
    except (ValueError, KeyError, TypeError) as exc:
        ap.exit(2, f"Invalid paired replay data ({type(exc).__name__}).\n")
