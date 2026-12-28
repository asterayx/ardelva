#!/usr/bin/env bash
# Routine releases update only the existing Demo. Never provision or rotate credentials here.
set -euo pipefail
: "${CLOUDFLARE_API_TOKEN:?}" "${CLOUDFLARE_ACCOUNT_ID:?}"
[[ "$GITHUB_REF" == refs/heads/demo && "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
cfg=dist/demo/wrangler.json
jq -e --arg revision "$GITHUB_SHA" '
  .name=="ardelva-demo" and .vars.DEMO_SSO=="on" and .vars.DEMO_REVISION==$revision and
  .routes==[{"pattern":"demo.ardelva.com","custom_domain":true}] and
  .r2_buckets==[{"binding":"FILES","bucket_name":"ardelva-demo-files"}] and
  (.durable_objects.bindings | map(.class_name)==["UserAgent","Directory","Org","Sandbox","OrgHub","ImRoom"] and all(.[]; .script_name==null)) and
  (.containers | length==1 and .[0].class_name=="Sandbox" and .[0].name=="ardelva-demo-sandbox")
' "$cfg" >/dev/null
cf() {
  curl -fsS --max-time 35 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
    "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$1"
}
check_domain() {
  cf workers/domains | jq -e '.success and
    any(.result[]; .hostname=="demo.ardelva.com" and .service=="ardelva-demo") and
    all(.result[]; .service!="ardelva-demo" or .hostname=="demo.ardelva.com")' >/dev/null
}
check_domain
cf workers/scripts/ardelva-demo/settings | jq -e '
  [.result.bindings[] | select(.type=="secret_text") | .name] as $secrets |
  (["MASTER_KEY","AUTH_TOKEN_DIGESTS","OIDC_CLIENT_SECRET"] - $secrets) == []
' >/dev/null
cf r2/buckets/ardelva-demo-files | jq -e '.result.name=="ardelva-demo-files"' >/dev/null
if [[ "${GITHUB_ACTIONS:-}" == true && "$(git log -1 --format=%s)" == *'[mrag-check]'* ]]; then
  node demo/probe-release.mjs
elif [[ "${GITHUB_ACTIONS:-}" == true && "$(git log -1 --format=%s)" == *'[mrag-live]'* ]]; then
  node demo/probe-release.mjs --live-tiers
elif [[ "${GITHUB_ACTIONS:-}" == true && "$(git log -1 --format=%s)" == *'[mrag-scale]'* ]]; then
  # Never take over an existing unrelated script. The test Worker has no
  # public routes and no bindings to the Demo data plane.
  exists=$(cf workers/scripts | jq -er 'if .success then [.result[]|select(.id=="ardelva-demo-mrag")]|length else error("scripts unavailable") end')
  if [[ "$exists" != 0 ]]; then
    cf workers/scripts/ardelva-demo-mrag/settings | jq -e '.success and
      any(.result.bindings[]; .name=="PURPOSE" and .text=="mrag-demo-synthetic-v1") and
      all(.result.bindings[]; .type=="plain_text" or .type=="durable_object_namespace")' >/dev/null
  fi
  MRAG_VERIFIED_SERVICE=ardelva-demo-mrag node demo/scale-release.mjs
else
  node_modules/.bin/wrangler deploy --config "$cfg" --name ardelva-demo --message "demo $GITHUB_SHA"
fi
check_domain
