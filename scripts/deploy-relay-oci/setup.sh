#!/bin/bash
# webtor-relay-setup: runs as root on every boot of the Oracle Cloud VM (webtor-relay-setup.service),
# before webtor-relay and Caddy. scripts/deploy-relay-oci.sh embeds it in the instance's cloud-init.
# Idempotent: opens the firewall ports, caps the journal, works out the host name, writes the Caddyfile and the relay's
# public URL, sets video conversion for this VM's size, and installs the latest webtor-relay release
# (checked against SHA256SUMS).
# Reads /etc/webtor-relay/deploy.conf: RELAY_REPO (owner/name), RELAY_HOST (empty = <ip>.sslip.io),
# RELAY_VPN_PORT (UDP port of the relay's VPN, empty = no VPN).
set -euo pipefail

CONF_DIR=/etc/webtor-relay
BIN=/usr/local/bin/webtor-relay
RELAY_USER=webtor-relay
RELAY_REPO=alexeychikk/webtor
RELAY_HOST=
RELAY_VPN_PORT=
# shellcheck source=/dev/null
. "$CONF_DIR/deploy.conf"

log() { printf 'webtor-relay-setup: %s\n' "$*"; }

# Oracle's Ubuntu images REJECT everything but SSH in iptables, independent of the security list.
open_ports() {
  local spec proto port
  for spec in tcp:80 tcp:443 tcp:42069 udp:42069 ${RELAY_VPN_PORT:+"udp:$RELAY_VPN_PORT"}; do
    proto=${spec%%:*} port=${spec##*:}
    if ! iptables -C INPUT -p "$proto" --dport "$port" -m conntrack --ctstate NEW -j ACCEPT 2>/dev/null; then
      iptables -I INPUT 1 -p "$proto" --dport "$port" -m conntrack --ctstate NEW -j ACCEPT
      log "opened $port/$proto"
    fi
  done
  if command -v netfilter-persistent >/dev/null; then
    netfilter-persistent save >/dev/null 2>&1 || log "warning: netfilter-persistent save failed"
  fi
}

# The VM only knows its private address; the public one is NATed by Oracle's internet gateway.
public_ip() {
  local try url ip
  for try in 1 2 3 4 5 6; do
    for url in https://checkip.amazonaws.com https://api.ipify.org https://ifconfig.me/ip; do
      ip=$(curl -fsS --max-time 10 "$url" 2>/dev/null | tr -d '[:space:]') || continue
      if [[ $ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
        printf '%s\n' "$ip"
        return 0
      fi
    done
    sleep $((try * 5))
  done
  return 1
}

ensure_user() {
  if ! id "$RELAY_USER" >/dev/null 2>&1; then
    useradd --system --home-dir /var/lib/webtor-relay --no-create-home --shell /usr/sbin/nologin "$RELAY_USER"
  fi
}

write_proxy_config() {
  local host=$1 caddyfile=/etc/caddy/Caddyfile tmp
  # Not quoted: systemd EnvironmentFile syntax, the value has no spaces.
  printf 'WEBTOR_RELAY_PUBLIC_URL=https://%s\n' "$host" >"$CONF_DIR/public.env.new"
  mv "$CONF_DIR/public.env.new" "$CONF_DIR/public.env"

  mkdir -p /etc/caddy
  tmp=$(mktemp /etc/caddy/Caddyfile.XXXXXX)
  cat >"$tmp" <<CADDY
# Written by webtor-relay-setup on every boot; edit /etc/webtor-relay/deploy.conf instead.
$host {
	reverse_proxy 127.0.0.1:7881 {
		# Stream web seed responses as they come.
		flush_interval -1
	}
}
CADDY
  chmod 0644 "$tmp"
  if cmp -s "$tmp" "$caddyfile"; then
    rm -f "$tmp"
  else
    mv "$tmp" "$caddyfile"
    log "Caddyfile now serves $host"
    # --no-block: this unit is ordered before caddy.service, waiting here would deadlock at boot.
    systemctl --no-block try-reload-or-restart caddy.service || true
  fi
}

# The journal (the relay's and Caddy's output) stays under 50 MB whatever the uptime; the relay
# keeps its details in memory (/v1/diagnostics) and writes no files.
cap_journal() {
  local dir=/etc/systemd/journald.conf.d conf tmp
  conf=$dir/webtor-relay.conf
  mkdir -p "$dir"
  tmp=$(mktemp "$dir/.webtor-relay.XXXXXX")
  printf '%s\n' '# Written by webtor-relay-setup on every boot.' '[Journal]' 'SystemMaxUse=50M' \
    'SystemMaxFileSize=10M' 'RuntimeMaxUse=20M' 'MaxRetentionSec=14day' >"$tmp"
  chmod 0644 "$tmp"
  if cmp -s "$tmp" "$conf"; then
    rm -f "$tmp"
  else
    mv "$tmp" "$conf"
    log "journal capped at 50 MB"
    systemctl --no-block restart systemd-journald.service || true
  fi
}

# Video conversion (ffmpeg, ADR 0007 §3) for what this VM can do in realtime. Off below 2 GB of
# memory: the E2.1.Micro fallback (1 GB, 1/8 OCPU baseline; it shows 2 vCPUs, so the CPU count can't
# tell it apart from a real 2-CPU VM). Below 4 CPUs libx264 runs a faster preset: A1.Flex shows one
# vCPU per OCPU (the default 2 OCPUs = 2 vCPUs, 12 GB), the paid E4/E5.Flex fallback two (1 OCPU =
# 2 vCPUs, 4 GB). A1 with 4 OCPUs gets the default preset. The Micro also gets no upload to peers
# (its 50 Mbit/s is for the browser). Written on every boot, so a resized VM gets the setting that
# fits it.
write_transcode_config() {
  local cpus mem_mb setting
  cpus=$(nproc)
  mem_mb=$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)
  if ((mem_mb < 2048)); then
    # E2.1.Micro: 50 Mbit/s (~6 MB/s) for everything, so none of it goes to uploading to peers.
    setting=$'WEBTOR_RELAY_NO_TRANSCODE=1\nWEBTOR_RELAY_NO_UPLOAD=1'
    log "video conversion off: ${mem_mb} MB of memory is too little"
    log "uploading to peers off: this shape's network is capped at 50 Mbit/s (~6 MB/s)"
  elif ((cpus < 4)); then
    setting=WEBTOR_RELAY_TRANSCODE_PRESET=superfast
    log "video conversion with libx264 preset superfast ($cpus CPUs)"
  else
    setting=
    log "video conversion with the default preset ($cpus CPUs)"
  fi
  printf '%s\n' "$setting" >"$CONF_DIR/transcode.env.new"
  mv "$CONF_DIR/transcode.env.new" "$CONF_DIR/transcode.env"
}

install_latest() {
  local arch asset base tmp want have
  arch=$(dpkg --print-architecture) # arm64 (A1.Flex) or amd64 (E2.1.Micro, E4/E5.Flex)
  asset=webtor-relay-linux-$arch
  base=https://github.com/$RELAY_REPO/releases/latest/download
  tmp=$WORK
  if ! curl -fsSL --retry 5 --retry-all-errors --max-time 60 -o "$tmp/SHA256SUMS" "$base/SHA256SUMS"; then
    if [[ -x $BIN ]]; then
      log "warning: can't reach $base, keeping the installed $("$BIN" -version)"
      return 0
    fi
    log "error: can't download $base/SHA256SUMS"
    return 1
  fi
  want=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1 }' "$tmp/SHA256SUMS")
  if [[ ! $want =~ ^[0-9a-f]{64}$ ]]; then
    log "error: no checksum for $asset in the latest release's SHA256SUMS"
    return 1
  fi
  have=$(sha256sum "$BIN" 2>/dev/null | cut -d' ' -f1 || true)
  if [[ $want == "$have" ]]; then
    log "up to date: $("$BIN" -version)"
    return 0
  fi
  curl -fsSL --retry 5 --retry-all-errors --max-time 300 -o "$tmp/$asset" "$base/$asset"
  (cd "$tmp" && printf '%s  %s\n' "$want" "$asset" | sha256sum --check --quiet --strict -)
  install -m 0755 "$tmp/$asset" "$BIN"
  log "installed $("$BIN" -version)"
  # No-op at boot (the relay starts after this unit); restarts a running relay on a manual run.
  systemctl --no-block try-restart webtor-relay.service || true
}

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
open_ports
cap_journal
ensure_user
host=$RELAY_HOST
if [[ -z $host ]]; then
  ip=$(public_ip) || {
    log "error: can't find this VM's public IP address"
    exit 1
  }
  host=${ip//./-}.sslip.io
fi
write_proxy_config "$host"
write_transcode_config
install_latest
log "relay host: $host"
