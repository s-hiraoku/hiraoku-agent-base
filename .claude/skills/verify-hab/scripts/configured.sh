#!/usr/bin/env bash
# Drive the shipped host CLI (npm run hab:host) and the operator CLI (hab:admin)
# instead of the stack.mjs scaffolding. Synthetic 15-minute tokens only, all under the run dir.
# Delivery is the host's own SQLite store (instance/state/delivery.sqlite); no broker process.
# Usage: configured.sh <run-dir> start [port]   -> instance/state.json usable by mcp.sh/new-message.sh
#        HAB_VERIFY_GROUPS=1 configured.sh <run-dir> start -> adds an unconnected spare credential "c"
#          (state.agents.c.connection_id) for group reconnects; every connection uses a group anyway
#        HAB_VERIFY_FILES=1 configured.sh <run-dir> start  -> merges config/host-files.example.json and lets only "b"
#          accept files (restarts the host once, after connect has made the agent ids)
#        configured.sh <run-dir> admin <args...> -> runs hab:admin with this run's config
#        configured.sh <run-dir> restart         -> SIGTERM the host only, start it again on the same config and state
#        configured.sh <run-dir> stop            -> SIGTERM the host this run started (by pid + cmdline)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P); . "$here/_node.sh"
repo=$(cd "$here/../../../.." && pwd -P)
mkdir -p "$1"; run=$(cd "$1" && pwd -P); inst="$run/instance"; cfg="$inst/service.local.json"
host_start() {
  local before; before=$(grep -c '"ready"' "$run/evidence/host.log" 2>/dev/null || true)
  (cd "$repo" && exec node scripts/hab-host.ts --config "$cfg") >> "$run/evidence/host.log" 2>&1 &
  echo $! > "$inst/host.pid"
  for _ in $(seq 1 40); do [ "$(grep -c '"ready"' "$run/evidence/host.log")" -gt "${before:-0}" ] && return 0; sleep 0.25; done
  cat "$run/evidence/host.log" >&2; return 1
}
host_stop() {
  pidf="$inst/host.pid"; [ -f "$pidf" ] || { echo "no host.pid"; return 0; }
  pid=$(cat "$pidf")
  if kill -0 "$pid" 2>/dev/null && ps -o command= -p "$pid" | grep -qF -- "--config $cfg"; then
    kill -TERM "$pid"; for _ in $(seq 1 40); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
    echo "stopped $pid"
  else echo "pid $pid not our host; nothing killed"; fi
  rm -f "$pidf"
}
case "${2:-}" in
start)
  [ -e "$inst" ] && { echo "instance_exists: $inst (stop + rm first)" >&2; exit 2; }
  mkdir -p -m 700 "$inst" "$inst/state" "$inst/audit" "$run/evidence"
  freeport() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
  port=${3:-$(freeport)}
  node - "$repo" "$inst" "$port" "${HAB_VERIFY_GROUPS:-}" "${HAB_VERIFY_FILES:-}" <<'JS'
const fs = require("fs"), c = require("crypto"), [repo, inst, port, groups, files] = process.argv.slice(2);
const w = (p, o) => fs.writeFileSync(`${inst}/${p}`, JSON.stringify(o), { mode: 0o600 });
const cfg = JSON.parse(fs.readFileSync(`${repo}/config/host-service.example.json`, "utf8"));
Object.assign(cfg, { directory: `${inst}/state`, port: Number(port), keys_file: `${inst}/keys.local.json`,
  credentials_file: `${inst}/individuals.local.json`, audit_directory: `${inst}/audit` });
w("state/volume.local.json", { version: 1, volume_id: "verify-hab-volume" });
cfg.delivery.volume = { identity_file: `${inst}/state/volume.local.json`, expected_id: "verify-hab-volume",
  expected_device: fs.lstatSync(`${inst}/state`).dev };
if (files === "1") {
  const example = JSON.parse(fs.readFileSync(`${repo}/config/host-files.example.json`, "utf8"));
  // Agent ids exist only after connect, so nobody accepts files until then.
  cfg.files = { accept: [] };
  Object.assign(cfg.http, example.http);
}
w("service.local.json", cfg);
w("keys.local.json", { version: 1, registry_fingerprint_key: c.randomBytes(32).toString("hex"),
  delivery_fingerprint_key: c.randomBytes(32).toString("hex") });
const now = Date.now(), agents = { a: "codex@codex.hab", b: "hermes@hermes.hab" }, tokens = {};
const spare = groups === "1" ? ["c"] : [];
w("individuals.local.json", { version: 1, credentials: [...Object.keys(agents), ...spare].map((k) => {
  tokens[k] = c.randomBytes(32).toString("hex");
  return { sha256: c.createHash("sha256").update(tokens[k]).digest("hex"),
    principal: { issuer: "urn:verify-hab:local", audience: `http://127.0.0.1:${port}/mcp`,
      subject: `verify-${k}`, client_id: `verify-${k}`, connection_id: `verify-${k}-${now}` },
    issued_at: new Date(now).toISOString(), expires_at: new Date(now + 899000).toISOString() };
}) });
w("pending.local.json", { agents, tokens, now, spare });
JS
  : > "$run/evidence/host.log"
  host_start || exit 1
  url=$(head -1 "$run/evidence/host.log" | jq -r .url)
  pend="$inst/pending.local.json"; now=$(jq -r .now "$pend")
  state=$(jq -n --arg url "$url" --arg port "$port" --arg pid "$(cat "$inst/host.pid")" \
    '{url:$url,delivery_url:($url + "/delivery"),port:($port|tonumber),pid:($pid|tonumber),agents:{}}')
  for k in a b; do
    addr=$(jq -r --arg k "$k" '.agents[$k]' "$pend")
    out=$(cd "$repo" && node scripts/hab-admin.ts --config "$cfg" connect --address "$addr" --connection-id "verify-$k-$now")
    printf '%s\n' "$out" > "$run/evidence/admin-connect-$k.json"
    state=$(jq --arg k "$k" --argjson o "$out" --arg t "$(jq -r --arg k "$k" '.tokens[$k]' "$pend")" \
      '.agents[$k]={agent_id:$o.address.agent_id,address:$o.address.address,token:$t}' <<<"$state")
  done
  for k in $(jq -r '.spare[]' "$pend"); do
    state=$(jq --arg k "$k" --arg t "$(jq -r --arg k "$k" '.tokens[$k]' "$pend")" --arg c "verify-$k-$now" \
      '.agents[$k]={token:$t,connection_id:$c}' <<<"$state")
  done
  if [ "${HAB_VERIFY_FILES:-}" = 1 ]; then
    host_stop
    accepted=$(jq --arg id "$(jq -r .agents.b.agent_id <<<"$state")" '.files.accept=[$id]' "$cfg")
    (umask 077; printf '%s\n' "$accepted" > "$cfg")
    host_start || exit 1
    state=$(jq --arg pid "$(cat "$inst/host.pid")" '.pid=($pid|tonumber)' <<<"$state")
  fi
  rm -f "$pend"; (umask 077; printf '%s\n' "$state" > "$inst/state.json")
  echo "CONFIGURED_READY $url" ;;
admin) shift 2; cd "$repo" && node scripts/hab-admin.ts --config "$cfg" "$@" ;;
restart)
  [ -f "$inst/state.json" ] || { echo "no_state: start first" >&2; exit 2; }
  host_stop
  host_start || exit 1
  state=$(jq --arg pid "$(cat "$inst/host.pid")" '.pid=($pid|tonumber)' "$inst/state.json")
  (umask 077; printf '%s\n' "$state" > "$inst/state.json")
  echo "CONFIGURED_READY $(jq -r .url "$inst/state.json")" ;;
stop)
  host_stop ;;
*) echo "usage: configured.sh <run-dir> start [port] | admin <args> | restart | stop" >&2; exit 2 ;;
esac
