#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${CLOUDFLARE_API_TOKEN:?}" "${CLOUDFLARE_ACCOUNT_ID:?}"
cfg=dist/demo/wrangler.json
jq -e '.name=="ardelva-demo" and .routes==[{"pattern":"demo.ardelva.com","custom_domain":true}] and .r2_buckets==[{"binding":"FILES","bucket_name":"ardelva-demo-files"}]' "$cfg" >/dev/null
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
cf() {
  curl -sS --max-time 35 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$1" -o "$temp/reply" -w '%{http_code}'
}
check() {
  if [[ $1 != 200 ]]; then jq -c '.errors' "$temp/reply"; exit 1; fi
}
check "$(cf workers/domains)"
jq -e '.success and all(.result[]; .hostname!="demo.ardelva.com" or .service=="ardelva-demo")' "$temp/reply" >/dev/null
status=$(cf workers/scripts/ardelva-demo/settings)
case "$status" in
  200)
    jq -e 'any(.result.bindings[]; .name=="MASTER_KEY" and .type=="secret_text") and any(.result.bindings[]; .name=="AUTH_TOKEN_DIGESTS" and .type=="secret_text")' "$temp/reply" >/dev/null
    ;;
  404) openssl rand -base64 32 > "$temp/master" ;;
  *) check "$status" ;;
esac
jq -e 'length==30 and ([.[]]|unique|length)==30 and all(keys[]; test("^[0-9A-Za-z_-]{43}$"))' demo/verifiers.json >/dev/null
jq -nc --slurpfile hashes demo/verifiers.json --rawfile master "$([[ -f $temp/master ]] && echo "$temp/master" || echo /dev/null)" '
  {AUTH_TOKEN_DIGESTS:($hashes[0]|tojson)} + (if ($master|length)>0 then {MASTER_KEY:($master|rtrimstr("\n"))} else {} end)' > "$temp/secrets.json"
status=$(cf r2/buckets/ardelva-demo-files)
case "$status" in
  200) jq -e '.result.name=="ardelva-demo-files"' "$temp/reply" >/dev/null ;;
  404) node_modules/.bin/wrangler r2 bucket create ardelva-demo-files --config "$cfg" ;;
  *) check "$status" ;;
esac
node_modules/.bin/wrangler deploy --config "$cfg" --secrets-file "$temp/secrets.json" --name ardelva-demo
check "$(cf workers/domains)"
jq -e 'any(.result[]; .hostname=="demo.ardelva.com" and .service=="ardelva-demo")' "$temp/reply"
