#!/usr/bin/env bash
#
# mechanic-config.sh — read or change mobile-mechanic pricing and engine settings
# WITHOUT a deploy. Values live in CarsidoMechanicConfig_{env}; every change is a
# new, validated version (the Lambda refuses a bad price), so bills keep pointing
# at the version they were computed from.
#
#   lib/mechanic-config.sh get  <env> <key>                 print the live value (JSON)
#   lib/mechanic-config.sh get  <env> <key> <version>       print an old version
#   lib/mechanic-config.sh pull <env> <key> <file.json>     save the live value to edit
#   lib/mechanic-config.sh put  <env> <key> <file.json> "<note>"   publish a new version
#   lib/mechanic-config.sh seed <env>                       write defaults for missing keys only
#
# keys: plans (tiers, Starter job cap, per-job fee, Pro/Shop price, launch offer)
#       customerFees (card/booking fees, what Carsido absorbs and when)
#       engine (margins, live-map lead, confirm timeout, ranking order)
#       services (catalog: capability each service needs, verified?, typical minutes)
#       serviceCoverage (where CUSTOMERS see mobile-mechanic service; staff normally use the
#         internal tool /service-coverage, see lib/wire-internal-service-coverage.sh)
#
# `put` is optimistic: it sends the version you pulled, and fails with
# version_conflict if someone else published in between. Pull again and redo.
set -euo pipefail
REGION="${AWS_REGION:-us-west-2}"
FN=CarsidoMechanicEngine
CMD="${1:?get|pull|put|seed}"; ENV="${2:?env: dev|staging|prod}"
case "$ENV" in dev) ALIAS=Dev;; staging) ALIAS=Staging;; prod) ALIAS=Prod;; *) echo "env: dev|staging|prod"; exit 1;; esac
WHO=$(aws sts get-caller-identity --query Arn --output text | awk -F/ '{print $NF}')
OUT=$(mktemp); trap 'rm -f "$OUT" "$OUT.req"' EXIT

invoke() {
  aws lambda invoke --region "$REGION" --function-name "$FN:$ALIAS" \
    --cli-binary-format raw-in-base64-out --payload "file://$OUT.req" "$OUT" >/dev/null
  if python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(1 if isinstance(d,dict) and d.get("error") else 0)' "$OUT"; then
    cat "$OUT"; echo
  else
    echo "REFUSED:" >&2; python3 -m json.tool "$OUT" >&2; exit 1
  fi
}

case "$CMD" in
  get)
    KEY="${3:?key}"; VER="${4:-}"
    python3 -c 'import json,sys; d={"action":"config-get","key":sys.argv[1]}; v=sys.argv[2]; d.update({"version":int(v)} if v else {}); print(json.dumps(d))' "$KEY" "$VER" > "$OUT.req"
    invoke | python3 -m json.tool ;;
  pull)
    KEY="${3:?key}"; FILE="${4:?file.json}"
    python3 -c 'import json,sys; print(json.dumps({"action":"config-get","key":sys.argv[1]}))' "$KEY" > "$OUT.req"
    invoke > "$OUT.full"
    python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); json.dump({"_version":d["version"],"value":d["value"]},open(sys.argv[2],"w"),indent=2)' "$OUT.full" "$FILE"
    rm -f "$OUT.full"; echo "→ $FILE (edit \"value\", keep \"_version\", then put)" ;;
  put)
    KEY="${3:?key}"; FILE="${4:?file.json}"; NOTE="${5:?note: why the change}"
    python3 -c '
import json,sys
f=json.load(open(sys.argv[2]))
print(json.dumps({"action":"config-put","key":sys.argv[1],"value":f["value"],"expectVersion":f.get("_version"),"changedBy":sys.argv[3],"note":sys.argv[4]}))' \
      "$KEY" "$FILE" "$WHO" "$NOTE" > "$OUT.req"
    invoke ;;
  seed)
    python3 -c 'import json,sys; print(json.dumps({"action":"config-seed","changedBy":sys.argv[1]}))' "$WHO" > "$OUT.req"
    invoke ;;
  *) echo "get|pull|put|seed"; exit 1 ;;
esac
