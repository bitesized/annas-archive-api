#!/usr/bin/env bash
#
# deploy-lxc.sh — Create an unprivileged Debian 13 LXC on a Proxmox host and
# deploy annas-archive-api into it as a systemd service, or (--update)
# redeploy the current commit into a container it created earlier.
#
# Contains NO secrets. Authentication is via your SSH agent / ~/.ssh/config
# (no passwords in this file, none on the command line). Every tunable is a
# --flag with a sensible default discovered from the target host.
#
# Only committed files are deployed: the bundle is `git archive HEAD`, so
# commit first (a dirty working tree is warned about, not deployed).
#
# Discovered defaults from the target Proxmox host, matching existing CTs:
#   - storage  : local-lvm  (SSD lvmthin) — same pool as the adguard CT
#   - template : newest local:vztmpl/debian-13-standard_* on the host; if none
#                is present, the newest one `pveam available` lists is
#                downloaded to the `local` storage first
#   - node     : Node 24 from NodeSource. Debian 13's own nodejs (20.x) is
#                still vulnerable to CVE-2026-111497 (Brotli decoder RCE).
#   - network  : DHCP on vmbr0 (same as the jellyfin CT)
#   - timezone : Pacific/Auckland, onboot, unprivileged, swap 512 (their convention)
#
# The container gets its own IP via DHCP; the app is reachable at
#   http://<container-ip>:<port>
# App settings live in /etc/annas-archive-api.env inside the container.
#
# Usage:
#   ./deploy/deploy-lxc.sh [options]             create a new CT and deploy HEAD
#   ./deploy/deploy-lxc.sh --update [options]    redeploy HEAD into an existing CT
#
# Options (all optional; defaults in brackets):
#   --update             Redeploy into an existing CT instead of creating one:
#                        replace the app, npm ci, restart the service. The CT is
#                        --vmid, else the one whose hostname is --hostname.
#                        Only --host, --vmid and --hostname apply; the settings
#                        file is left alone (--port/--base-url are only used if
#                        the CT has none yet).
#   --host <alias>       SSH host/alias for the Proxmox node   [proxmox]
#   --vmid <id>          Container VMID                         [auto: first free >=103;
#                                                                --update: match by hostname]
#   --hostname <name>    Container hostname                     [annas-archive-api]
#   --template <volid>   CT template volume id                  [auto: newest debian-13-standard]
#   --storage <pool>     rootfs storage pool                    [local-lvm]
#   --disk <GB>          rootfs size in GB                      [4]
#   --cores <n>          vCPUs                                  [1]
#   --memory <MB>        RAM in MB                              [512]
#   --swap <MB>          swap in MB                             [512]
#   --bridge <name>      network bridge                         [vmbr0]
#   --mac <addr>         pin the container MAC address          [auto: Proxmox-generated]
#                        (keeps a router DHCP reservation valid across redeploys)
#   --port <port>        app listen port                        [8080]
#   --base-url <url>     ANNAS_BASE_URL for the app             [https://annas-archive.gd]
#   --timezone <tz>      container timezone                     [Pacific/Auckland]
#   --tags <tags>        Proxmox tags                           [annas-archive]
#   -h, --help           show this help and exit
#
set -euo pipefail

# ---------------------------------------------------------------------------
# Defaults
# ---------------------------------------------------------------------------
MODE="create"
PVE_HOST="proxmox"
VMID=""
CT_HOSTNAME="annas-archive-api"
TEMPLATE=""   # auto-discovered on the host unless --template is given
ROOTFS_STORAGE="local-lvm"
DISK_GB=4
CORES=1
RAM_MB=512
SWAP_MB=512
BRIDGE="vmbr0"
MAC_ADDR=""
APP_PORT=8080
ANNAS_BASE_URL="https://annas-archive.gd"
TIMEZONE="Pacific/Auckland"
TAGS="annas-archive"

APP_DIR="/opt/annas-archive-api"
SERVICE="annas-archive-api"
ENV_FILE="/etc/annas-archive-api.env"

usage() { awk 'NR>=2 && /^set -euo/{exit} NR>=2{sub(/^# ?/,"");print}' "$0"; exit "${1:-0}"; }

# ---------------------------------------------------------------------------
# Parse CLI args
# ---------------------------------------------------------------------------
CREATE_ONLY=()   # create-time flags given, to warn about under --update
SETTINGS=()      # settings flags given, likewise
while [ $# -gt 0 ]; do
  case "$1" in
    --update)    MODE="update";       shift ;;
    --host)      PVE_HOST="$2";       shift 2 ;;
    --vmid)      VMID="$2";           shift 2 ;;
    --hostname)  CT_HOSTNAME="$2";    shift 2 ;;
    --template)  TEMPLATE="$2";       CREATE_ONLY+=("$1"); shift 2 ;;
    --storage)   ROOTFS_STORAGE="$2"; CREATE_ONLY+=("$1"); shift 2 ;;
    --disk)      DISK_GB="$2";        CREATE_ONLY+=("$1"); shift 2 ;;
    --cores)     CORES="$2";          CREATE_ONLY+=("$1"); shift 2 ;;
    --memory)    RAM_MB="$2";         CREATE_ONLY+=("$1"); shift 2 ;;
    --swap)      SWAP_MB="$2";        CREATE_ONLY+=("$1"); shift 2 ;;
    --bridge)    BRIDGE="$2";         CREATE_ONLY+=("$1"); shift 2 ;;
    --mac)       MAC_ADDR="$2";       CREATE_ONLY+=("$1"); shift 2 ;;
    --port)      APP_PORT="$2";       SETTINGS+=("$1");    shift 2 ;;
    --base-url)  ANNAS_BASE_URL="$2"; SETTINGS+=("$1");    shift 2 ;;
    --timezone)  TIMEZONE="$2";       CREATE_ONLY+=("$1"); shift 2 ;;
    --tags)      TAGS="$2";           CREATE_ONLY+=("$1"); shift 2 ;;
    -h|--help)   usage 0 ;;
    *) echo "Unknown option: $1" >&2; usage 1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

log()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mWARNING:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# Auth comes from ssh-agent / ~/.ssh/config — no passwords anywhere here.
SSH() { ssh -o StrictHostKeyChecking=accept-new "$PVE_HOST" "$@"; }

# One KEY="value" line for a systemd EnvironmentFile. Inside double quotes
# systemd takes \" \\ \$ \` literally, and the same escapes are valid bash, so
# the file can also be sourced by hand. `%` needs no escaping here (it is
# only a specifier inside the unit file itself), which is why settings live
# in an EnvironmentFile and not in Environment= lines.
env_line() {
  local key="$1" val="$2"
  case "$val" in *$'\n'*|*$'\r'*) die "$key must not contain a newline." ;; esac
  val="${val//\\/\\\\}"; val="${val//\"/\\\"}"; val="${val//\$/\\\$}"; val="${val//\`/\\\`}"
  printf '%s="%s"\n' "$key" "$val"
}

# PORT from an EnvironmentFile on stdin (quoted or not).
env_port() { sed -n 's/^PORT="\{0,1\}\([0-9][0-9]*\)"\{0,1\}$/\1/p' | tail -n 1; }

case "$APP_PORT" in ''|*[!0-9]*) die "--port must be a number (got '$APP_PORT')." ;; esac
[ "$APP_PORT" -ge 1 ] && [ "$APP_PORT" -le 65535 ] || die "--port must be 1-65535."

if [ "$MODE" = "update" ]; then
  [ ${#CREATE_ONLY[@]} -eq 0 ] \
    || warn "ignored with --update (container already exists): ${CREATE_ONLY[*]}"
  [ ${#SETTINGS[@]} -eq 0 ] \
    || warn "${SETTINGS[*]} only apply if the CT has no $ENV_FILE yet; otherwise edit that file."
fi

# ---------------------------------------------------------------------------
# Prompt for the container root password (before any network activity)
# ---------------------------------------------------------------------------
if [ "$MODE" = "create" ]; then
  read -r -s -p "Root password for the container: " CT_ROOT_PASS; printf '\n'
  read -r -s -p "Confirm password: "                CT_ROOT_PASS2; printf '\n'
  [ "$CT_ROOT_PASS" = "$CT_ROOT_PASS2" ] || die "Passwords do not match."
  [ -n "$CT_ROOT_PASS" ]                 || die "Password cannot be empty."
  unset CT_ROOT_PASS2
fi

# ---------------------------------------------------------------------------
# 0. Preflight
# ---------------------------------------------------------------------------
for bin in ssh scp git; do
  command -v "$bin" >/dev/null 2>&1 || die "'$bin' is required but not installed."
done
git -C "$PROJECT_ROOT" rev-parse --verify -q HEAD >/dev/null \
  || die "$PROJECT_ROOT is not a git checkout with a commit (the bundle is built from HEAD)."
git -C "$PROJECT_ROOT" cat-file -e HEAD:server.mjs 2>/dev/null \
  || die "server.mjs is not committed at HEAD in $PROJECT_ROOT."
if [ -n "$(git -C "$PROJECT_ROOT" status --porcelain)" ]; then
  warn "working tree has uncommitted or untracked changes; only HEAD ($(git -C "$PROJECT_ROOT" rev-parse --short HEAD)) will be deployed."
fi

log "Checking SSH access to '$PVE_HOST' (via ssh-agent / ssh config)…"
SSH true 2>/dev/null || die "Cannot SSH to '$PVE_HOST'. Ensure your key is loaded (ssh-add -l) and the host alias resolves."

if [ "$MODE" = "create" ]; then
  # -------------------------------------------------------------------------
  # 1. Pick a free VMID
  # -------------------------------------------------------------------------
  if [ -z "$VMID" ]; then
    VMID="$(SSH 'for id in $(seq 103 250); do if ! pct status $id >/dev/null 2>&1 && ! qm status $id >/dev/null 2>&1; then echo $id; break; fi; done')"
    [ -n "$VMID" ] || die "Could not find a free VMID in 103-250."
  fi
  SSH "pct status $VMID >/dev/null 2>&1 || qm status $VMID >/dev/null 2>&1" \
    && die "VMID $VMID is already taken. To redeploy into it, use --update." || true
  log "Using VMID $VMID."

  # -------------------------------------------------------------------------
  # 1b. Pick the CT template (newest Debian 13 point release)
  # -------------------------------------------------------------------------
  if [ -z "$TEMPLATE" ]; then
    TEMPLATE="$(SSH 'pveam list local 2>/dev/null | awk "{print \$1}" | grep "^local:vztmpl/debian-13-standard_" | sort -V | tail -n 1')" || true
    if [ -z "$TEMPLATE" ]; then
      log "No debian-13-standard template on 'local'; looking for the newest available…"
      TEMPLATE_NAME="$(SSH 'pveam update >/dev/null 2>&1 || true; pveam available --section system | awk "{print \$2}" | grep "^debian-13-standard_" | sort -V | tail -n 1')" || true
      [ -n "$TEMPLATE_NAME" ] || die "No debian-13-standard template available from pveam. Pass --template explicitly."
      log "Downloading $TEMPLATE_NAME…"
      SSH "pveam download local '$TEMPLATE_NAME'" >/dev/null
      TEMPLATE="local:vztmpl/$TEMPLATE_NAME"
    fi
  fi
  log "Using template $TEMPLATE."

  # -------------------------------------------------------------------------
  # 2. Create the container (DHCP, unprivileged — matches existing CTs)
  # -------------------------------------------------------------------------
  NET0="name=eth0,bridge=${BRIDGE},ip=dhcp,type=veth"
  if [ -n "$MAC_ADDR" ]; then
    NET0="name=eth0,bridge=${BRIDGE},hwaddr=${MAC_ADDR},ip=dhcp,type=veth"
    log "Pinning MAC address: $MAC_ADDR"
  fi

  log "Creating container $VMID ($CT_HOSTNAME) on ${ROOTFS_STORAGE} ..."
  SSH "pct create $VMID '$TEMPLATE' \
        --hostname '$CT_HOSTNAME' \
        --cores $CORES --memory $RAM_MB --swap $SWAP_MB \
        --rootfs ${ROOTFS_STORAGE}:${DISK_GB} \
        --net0 '$NET0' \
        --ostype debian --unprivileged 1 --features nesting=1 \
        --onboot 1 --timezone '$TIMEZONE' --tags '$TAGS' \
        --description 'annas-archive-api (deployed via deploy-lxc.sh)'"

  log "Starting container…"
  SSH "pct start $VMID"

  log "Setting root password…"
  printf 'root:%s\n' "$CT_ROOT_PASS" | ssh -o StrictHostKeyChecking=accept-new "$PVE_HOST" "pct exec $VMID -- chpasswd"
else
  # -------------------------------------------------------------------------
  # 1. Find the existing container (same lookup as undeploy-lxc.sh)
  # -------------------------------------------------------------------------
  if [ -z "$VMID" ]; then
    log "Locating container by hostname '$CT_HOSTNAME'…"
    MATCHES="$(SSH "for f in /etc/pve/lxc/*.conf; do id=\$(basename \"\$f\" .conf); if grep -qxF 'hostname: $CT_HOSTNAME' \"\$f\"; then echo \$id; fi; done")"
    COUNT="$(printf '%s\n' "$MATCHES" | grep -c . || true)"
    [ "$COUNT" = "0" ] && die "No container found with hostname '$CT_HOSTNAME'. Pass --vmid, or drop --update to create one."
    [ "$COUNT" -gt 1 ] && die "Multiple containers match '$CT_HOSTNAME': $(printf '%s' "$MATCHES" | tr '\n' ' '). Pass --vmid explicitly."
    VMID="$(printf '%s' "$MATCHES" | tr -d '[:space:]')"
  fi
  SSH "test -f /etc/pve/lxc/$VMID.conf" || die "No LXC config for VMID $VMID on '$PVE_HOST'."
  CT_HOSTNAME="$(SSH "grep '^hostname:' /etc/pve/lxc/$VMID.conf | awk '{print \$2}'")" || true
  log "Updating VMID $VMID (${CT_HOSTNAME:-?})."

  if [ "$(SSH "pct status $VMID | awk '{print \$2}'")" != "running" ]; then
    log "Container is not running; starting it…"
    SSH "pct start $VMID"
  fi
fi

# ---------------------------------------------------------------------------
# 3. Wait for a DHCP lease and capture the container IP
# ---------------------------------------------------------------------------
log "Waiting for DHCP lease…"
CT_IP="$(SSH "for i in \$(seq 1 30); do ip=\$(pct exec $VMID -- ip -4 -o addr show dev eth0 2>/dev/null | awk '{print \$4}' | cut -d/ -f1 | head -1); if [ -n \"\$ip\" ]; then echo \"\$ip\"; exit 0; fi; sleep 2; done; exit 1")" \
  || die "Container did not get an IP via DHCP."
log "Container IP: $CT_IP"

# ---------------------------------------------------------------------------
# 4. Bundle the committed project (HEAD only) and push it in
# ---------------------------------------------------------------------------
# Built with `git archive`, so untracked files in the checkout (.env, editor
# and agent settings, stray tarballs) can never end up on the server.
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
DEPLOY_REV="$(git -C "$PROJECT_ROOT" rev-parse --short HEAD)"
log "Packaging HEAD ($DEPLOY_REV)…"
git -C "$PROJECT_ROOT" archive --format=tar.gz -o "$TMP/annas-app.tar.gz" HEAD

# App settings, built here so no value has to survive ssh/pct shell quoting.
# Installed only if the container has no settings file yet.
{
  echo "# annas-archive-api settings (written by deploy-lxc.sh)."
  echo "# Edit, then: systemctl restart $SERVICE"
  env_line PORT "$APP_PORT"
  env_line ANNAS_BASE_URL "$ANNAS_BASE_URL"
  env_line NODE_ENV production
} > "$TMP/annas-app.env"

cat > "$TMP/provision.sh" <<'PROVISION'
#!/bin/bash
# Runs inside the container as root. MODE=create installs Node first;
# MODE=update only replaces the app. Both rewrite the unit and restart.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
: "${MODE:?}" "${APP_DIR:?}" "${SERVICE:?}" "${ENV_FILE:?}"
UNIT_FILE="/etc/systemd/system/${SERVICE}.service"

if [ "$MODE" = "create" ]; then
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg >/dev/null

  # Node 24 from NodeSource (bundles npm). Debian's nodejs is unpatched for
  # CVE-2026-111497, so refuse to continue on anything older than 24.22.1.
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update -qq
  apt-get install -y -qq nodejs >/dev/null
fi
echo "node: $(node --version), npm: $(npm --version)"
node -e 'const [a,b,c]=process.versions.node.split(".").map(Number); process.exit(a>24||(a===24&&(b>22||(b===22&&c>=1)))?0:1)' \
  || { echo "node $(node --version) is older than 24.22.1 (CVE-2026-111497); run: apt-get update && apt-get install nodejs" >&2; exit 1; }

# Settings: never overwrite an existing file. A container deployed before
# the EnvironmentFile existed has its settings as Environment= lines in the
# old unit; carry those over rather than resetting them to defaults.
if [ ! -f "$ENV_FILE" ]; then
  if grep -q '^Environment=' "$UNIT_FILE" 2>/dev/null; then
    echo "Migrating Environment= lines from $UNIT_FILE to $ENV_FILE"
    {
      echo "# annas-archive-api settings (migrated from the old unit by deploy-lxc.sh)."
      echo "# Edit, then: systemctl restart $SERVICE"
      sed -n 's/^Environment=\([A-Za-z_][A-Za-z0-9_]*\)=\(.*\)$/\1 \2/p' "$UNIT_FILE" \
        | while read -r key val; do
            val="${val//\\/\\\\}"; val="${val//\"/\\\"}"; val="${val//\$/\\\$}"; val="${val//\`/\\\`}"
            printf '%s="%s"\n' "$key" "$val"
          done
    } > "$ENV_FILE.tmp"
    install -m 0640 -o root -g root "$ENV_FILE.tmp" "$ENV_FILE"
    rm -f "$ENV_FILE.tmp"
  else
    install -m 0640 -o root -g root /tmp/annas-app.env "$ENV_FILE"
  fi
fi

# Build the new release next to the live one, then swap directories, so a
# failed npm ci leaves the running app untouched and no file from the old
# release survives into the new one. The app is root-owned and read-only to
# the service, which runs as an unprivileged dynamic user.
STAGE="${APP_DIR}.new"
PREV="${APP_DIR}.prev"
rm -rf "$STAGE" "$PREV"
mkdir -p "$STAGE"
tar xzf /tmp/annas-app.tar.gz -C "$STAGE" --no-same-owner
(
  cd "$STAGE"
  if [ -f package-lock.json ]; then
    npm ci --omit=dev --no-audit --no-fund
  else
    npm install --omit=dev --no-audit --no-fund
  fi
)
chown -R root:root "$STAGE"
chmod -R u=rwX,go=rX "$STAGE"

[ -d "$APP_DIR" ] && mv "$APP_DIR" "$PREV"
mv "$STAGE" "$APP_DIR"

# Binding below 1024 needs CAP_NET_BIND_SERVICE; grant only that, only then.
PORT_VAL="$(sed -n 's/^PORT="\{0,1\}\([0-9][0-9]*\)"\{0,1\}$/\1/p' "$ENV_FILE" | tail -n 1)"
CAPS="CapabilityBoundingSet="
if [ -n "$PORT_VAL" ] && [ "$PORT_VAL" -lt 1024 ]; then
  CAPS="CapabilityBoundingSet=CAP_NET_BIND_SERVICE
AmbientCapabilities=CAP_NET_BIND_SERVICE"
fi

cat > "$UNIT_FILE" <<UNIT
[Unit]
Description=annas-archive-api
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=/usr/bin/node server.mjs
Restart=on-failure
RestartSec=3

# Sandboxing: the app only reads ${APP_DIR} and listens on a port.
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
${CAPS}

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable "${SERVICE}.service"
systemctl restart "${SERVICE}.service"

# Catch a unit that starts and immediately dies (bad config, sandboxing
# refused by the container) instead of reporting success.
sleep 3
if ! systemctl is-active --quiet "${SERVICE}.service"; then
  echo "${SERVICE} failed to start:" >&2
  journalctl -u "${SERVICE}.service" -n 40 --no-pager >&2 || true
  [ -d "$PREV" ] && echo "The previous release is kept at $PREV." >&2
  exit 1
fi
rm -rf "$PREV"
PROVISION

log "Copying files to the host…"
scp -q -o StrictHostKeyChecking=accept-new "$TMP/annas-app.tar.gz" "$TMP/annas-app.env" "$TMP/provision.sh" "$PVE_HOST:/tmp/"

log "Pushing files into the container…"
SSH "for f in annas-app.tar.gz annas-app.env provision.sh; do pct push $VMID /tmp/\$f /tmp/\$f || exit 1; done"

# ---------------------------------------------------------------------------
# 5. Provision inside the container (Node + app + systemd service)
# ---------------------------------------------------------------------------
if [ "$MODE" = "create" ]; then
  log "Provisioning inside the container (this pulls Node + npm deps)…"
else
  log "Replacing the app inside the container (npm ci + restart)…"
fi
SSH "pct exec $VMID -- env \
      MODE='$MODE' APP_DIR='$APP_DIR' SERVICE='$SERVICE' ENV_FILE='$ENV_FILE' \
      bash /tmp/provision.sh"

SSH "rm -f /tmp/annas-app.tar.gz /tmp/annas-app.env /tmp/provision.sh" || true
SSH "pct exec $VMID -- rm -f /tmp/annas-app.tar.gz /tmp/annas-app.env /tmp/provision.sh" || true

# The settings file is authoritative for the port (it may predate this run).
LIVE_PORT="$(SSH "pct exec $VMID -- cat $ENV_FILE" 2>/dev/null | env_port)" || true
APP_PORT="${LIVE_PORT:-$APP_PORT}"

# ---------------------------------------------------------------------------
# 6. Smoke test
# ---------------------------------------------------------------------------
# Run from the Proxmox host, so it also exercises the container's network.
# /api/health answers 200 with {"ok":true,...} whenever the process is up.
HEALTH_URL="http://$CT_IP:$APP_PORT/api/health"
log "Smoke-testing $HEALTH_URL …"
HEALTH_BODY="$(SSH "curl -fsS -m 8 --retry 5 --retry-connrefused --retry-delay 2 '$HEALTH_URL'" 2>/dev/null)" || HEALTH_BODY=""
if printf '%s' "$HEALTH_BODY" | tr -d '\r\n' | grep -Eq '^[[:space:]]*\{.*"ok"[[:space:]]*:[[:space:]]*true'; then
  STATUS="healthy"
elif [ -n "$HEALTH_BODY" ]; then
  STATUS="UNEXPECTED response from /api/health: $(printf '%s' "$HEALTH_BODY" | head -c 200)"
else
  STATUS="NOT responding (check: ssh $PVE_HOST \"pct exec $VMID -- journalctl -u $SERVICE -n 50\")"
fi

if [ "$MODE" = "create" ]; then
  cat <<SUMMARY

------------------------------------------------------------
 Deploy complete
------------------------------------------------------------
 VMID          : $VMID  ($CT_HOSTNAME)
 revision      : $DEPLOY_REV
 rootfs pool   : $ROOTFS_STORAGE  (${DISK_GB} GB)
 resources     : ${CORES} vCPU / ${RAM_MB} MB RAM / ${SWAP_MB} MB swap
 network       : DHCP on ${BRIDGE}
 container IP  : $CT_IP
 app URL       : http://$CT_IP:$APP_PORT
 health check  : $STATUS
------------------------------------------------------------
 Settings: ssh $PVE_HOST "pct exec $VMID -- cat $ENV_FILE"
 Manage:   ssh $PVE_HOST "pct exec $VMID -- systemctl status $SERVICE"
 Console:  ssh $PVE_HOST "pct enter $VMID"
 Redeploy: ./deploy/deploy-lxc.sh --update --vmid $VMID
------------------------------------------------------------
SUMMARY
else
  cat <<SUMMARY

------------------------------------------------------------
 Update complete
------------------------------------------------------------
 VMID          : $VMID  (${CT_HOSTNAME:-?})
 revision      : $DEPLOY_REV
 container IP  : $CT_IP
 app URL       : http://$CT_IP:$APP_PORT
 health check  : $STATUS
------------------------------------------------------------
 Manage: ssh $PVE_HOST "pct exec $VMID -- systemctl status $SERVICE"
------------------------------------------------------------
SUMMARY
fi
