#!/usr/bin/env python3
"""terms-config.py — read / bump the REQUIRED terms versions (CarsidoTermsAcceptance, DEV first).

The newest config row decides what customers and mechanics must accept. A save always writes a NEW
row (version N+1, conditional put, never an edit), records who/when/why, and validates the value.
Bumping a document's version makes everyone whose newest acceptance is older see the terms screen
again at their next sign-in or app load (the lambda caches config for up to 30 s).

  python3 lib/terms-config.py get                      [--env dev]
  python3 lib/terms-config.py history                  [--env dev]
  python3 lib/terms-config.py seed   --by staff:<name>              # writes v1 if the table has none
  python3 lib/terms-config.py set-version customer customer-terms 2027-02-draft --by staff:<name> --note "why"
  python3 lib/terms-config.py put value.json --by staff:<name> --note "why"

Uses the caller's own AWS credentials (default profile, us-west-2). staging/prod are refused until
the feature is promoted on purpose.
"""
import argparse, datetime, json, re, sys
import boto3
from boto3.dynamodb.conditions import Key

SUBJECT = "config#terms"
DOC_RE = re.compile(r"^[a-z][a-z0-9-]{2,40}$")
VER_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$")

# The seed: DRAFT mobile-service terms for counsel review (Dec 24 2026). Text lives on the sites.
SEED = {
    "customer": [{
        "documentType": "customer-terms",
        "version": "2027-01-draft",
        "title": "Carsido Terms of Service: mobile mechanic service (DRAFT for counsel review)",
        "url": "https://dev.carsido.com/terms/service",
        "draft": True,
        "summary": [
            "Carsido now connects you with independent mobile mechanics. The mechanic's business does the work and charges you; Carsido runs the platform and takes a fee.",
            "Your card is saved when you book and charged automatically after the work is done, for the accepted quote plus any extra work you approve, plus tax.",
            "Cancelling or not being there within 24 hours of the start costs 50% of the estimate (at least $25). Three late cancels, late reschedules or no-shows in 90 days pause booking.",
            "You can see your mechanic's location from 20 minutes before the start until they arrive. Your exact address goes only to the mechanic you booked.",
            "The safety check is not a safety clearance, Carsido does not send emergency help, and your intake summary is what you reported, not a diagnosis.",
        ],
    }],
    "mechanic": [{
        "documentType": "mechanic-terms",
        "version": "2027-01-draft",
        "title": "Carsido Mechanic Terms: mobile service jobs (DRAFT for counsel review)",
        "url": "https://dev.d3dfqtkbs78aev.amplifyapp.com/mechanics/terms/mechanic",
        "draft": True,
        "summary": [
            "You run your own business. Customers pay your business through your Stripe account; Carsido takes a platform fee from each charge.",
            "You are responsible for the licences, registrations, permits and taxes your work needs, including sales tax on parts where it applies.",
            "To take jobs you keep location sharing on: customers see your position from 20 minutes before a job until you arrive.",
            "Late cancels, late reschedules and no-shows within 24 hours count against you; three in 90 days pause your jobs.",
            "Customer details are for the booked job only. Ratings, rewards and activation terms apply as published.",
        ],
    }],
}


def validate(value):
    errs = []
    if not isinstance(value, dict):
        return ["value must be an object"]
    for side in ("customer", "mechanic"):
        docs = value.get(side)
        if not isinstance(docs, list) or not docs:
            errs.append(f"{side} must be a non-empty list"); continue
        seen = set()
        for i, d in enumerate(docs):
            at = f"{side}[{i}]"
            if not DOC_RE.match(str(d.get("documentType", ""))): errs.append(f"{at}.documentType invalid")
            if d.get("documentType") in seen: errs.append(f"{at}.documentType duplicated")
            seen.add(d.get("documentType"))
            if not VER_RE.match(str(d.get("version", ""))): errs.append(f"{at}.version invalid")
            if not str(d.get("url", "")).startswith("https://"): errs.append(f"{at}.url must be https")
            s = d.get("summary", [])
            if not isinstance(s, list) or any(not isinstance(x, str) or len(x) > 400 for x in s): errs.append(f"{at}.summary invalid")
    return errs


def table(env):
    if env != "dev":
        sys.exit("only --env dev until the terms acceptance feature is promoted on purpose")
    return boto3.resource("dynamodb", region_name="us-west-2").Table(f"CarsidoTermsAcceptance_{env}")


def latest(t):
    r = t.query(KeyConditionExpression=Key("subject").eq(SUBJECT) & Key("sk").begins_with("v#"), ScanIndexForward=False, Limit=1)
    return (r.get("Items") or [None])[0]


def save(t, value, by, note, expect):
    errs = validate(value)
    if errs:
        sys.exit("invalid config: " + "; ".join(errs))
    if not re.match(r"^staff:[\w.@+-]{2,80}$", by or ""):
        sys.exit("--by must look like staff:<name>")
    cur = latest(t)
    cur_v = int(cur["version"]) if cur else 0
    if expect is not None and expect != cur_v:
        sys.exit(f"stale: newest version is {cur_v}, you expected {expect}")
    v = cur_v + 1
    item = {"subject": SUBJECT, "sk": f"v#{v:010d}", "version": v, "value": value,
            "changedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "changedBy": by, "note": (note or "")[:300]}
    t.put_item(Item=item, ConditionExpression="attribute_not_exists(subject) AND attribute_not_exists(sk)")
    print(json.dumps({"saved": v, "changedBy": by, "note": item["note"]}))
    return v


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["get", "history", "seed", "set-version", "put"])
    ap.add_argument("args", nargs="*")
    ap.add_argument("--env", default="dev")
    ap.add_argument("--by")
    ap.add_argument("--note", default="")
    ap.add_argument("--expect", type=int)
    a = ap.parse_args()
    t = table(a.env)
    if a.cmd == "get":
        print(json.dumps(latest(t), indent=2, default=str)); return
    if a.cmd == "history":
        r = t.query(KeyConditionExpression=Key("subject").eq(SUBJECT) & Key("sk").begins_with("v#"), ScanIndexForward=False, Limit=20)
        for it in r.get("Items", []):
            vers = {s: [f"{d['documentType']}@{d['version']}" for d in it["value"].get(s, [])] for s in ("customer", "mechanic")}
            print(it["version"], it["changedAt"], it["changedBy"], json.dumps(vers), it.get("note", ""))
        return
    if a.cmd == "seed":
        if latest(t):
            print("config already exists; not seeding"); return
        save(t, SEED, a.by, a.note or "seed: mobile service terms DRAFT 2027-01-draft", 0); return
    if a.cmd == "set-version":
        if len(a.args) != 3: sys.exit("set-version <customer|mechanic> <documentType> <version>")
        side, doc, ver = a.args
        cur = latest(t)
        if not cur: sys.exit("no config yet: run seed first")
        value = json.loads(json.dumps(cur["value"], default=str))
        hit = [d for d in value.get(side, []) if d.get("documentType") == doc]
        if not hit: sys.exit(f"no {doc} on the {side} side")
        hit[0]["version"] = ver
        save(t, value, a.by, a.note, int(cur["version"])); return
    if a.cmd == "put":
        if len(a.args) != 1: sys.exit("put <value.json>")
        cur = latest(t)
        save(t, json.load(open(a.args[0])), a.by, a.note, int(cur["version"]) if cur else 0)


if __name__ == "__main__":
    main()
