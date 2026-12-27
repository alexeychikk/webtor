# 0013 — An optional VPN in the relay (userspace WireGuard)

Date: 2026-12-27 · Status: accepted

## Context

The owner wants to browse some sites from the relay's address, as an extra that has nothing to do with
torrents, behind a second token, and if possible from inside the web app, in an iframe. The relay
runs without root (systemd `NoNewPrivileges`, distroless non-root image) and ships as one static
binary for Linux, macOS and Windows.

**A plain iframe can't do it.** A page can't choose which route an iframe's traffic takes, and most
sites forbid framing (`X-Frame-Options`, CSP `frame-ancestors`).

## Options

| Option                                                     | Verdict                                                                                                                                                                                                                                            |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **WireGuard server in the relay, setup dialog in the app** | **Chosen.** Every site and app works, on computers and phones, with the official clients. Runs outside the page; all of the device's traffic takes it while it is on.                                                                              |
| Page-rewriting proxy in an iframe (Ultraviolet, Scramjet)  | Rejected. Logins, captchas, DRM and complex apps often break, proxied sites need an origin of their own to stay away from the app's storage, and both libraries ship the AGPL-3.0 (Ultraviolet's package.json says MIT, its LICENSE file doesn't). |
| Chromium on the relay, its screen streamed into the app    | Rejected. Needs gigabytes of memory (the E2.1.Micro has 1 GB) and a browser installed next to the relay; laggy, no DRM.                                                                                                                            |
| HTTPS forward proxy                                        | Rejected for now. The only one that can route chosen sites only, but it needs a browser extension or proxy settings and a TLS port of its own, and phones barely support it.                                                                       |

## Decision

`relay/internal/vpn`: wireguard-go with gVisor's TCP/IP stack as its "TUN device" (`stackTun`). The
stack accepts packets for any address; TCP and UDP forwarders open ordinary sockets from the relay
(`forward.go`). No root, no kernel module, no NAT rules, same binary everywhere.

- **Off without `-vpn-token`** (`WEBTOR_RELAY_VPN_TOKEN`), which must differ from the relay token. Its
  API is `/{VPN token}/v1/vpn` (device states) and `/{VPN token}/v1/vpn/devices/{n}` (config file).
  The relay token doesn't open it, and the VPN token opens nothing else. `/v1/info` (api 5) says only
  `vpn: true|false`, so the app can tell "off" from "wrong token".
- **Every key derives from the token** (HKDF-SHA256, `keyPair`): nothing to store or back up, and
  configs survive a new VM. The price: anyone with the token has every key, and a recorded handshake
  lets an attacker test guesses offline, so tokens under 24 characters are refused (the Oracle deploy
  asks for 32). Changing the token replaces every config.
- **Five devices**, fixed. WireGuard ties a key to one place at a time, so two devices can't share one.
- **Public addresses only** (`allowed`): never the relay's loopback, its private network or the
  cloud's metadata service (169.254.169.254), which hands out credentials. The relay's own public
  address is tried on loopback first for ports 80 and 443: clouds often don't route a VM's public
  address back to itself, and the app streams from there while the VPN is on.
- **MTU 1280** on both ends, so no path needs MTU discovery. DNS in the configs is `-vpn-dns`
  (1.1.1.1), reached through the tunnel.
- Bounds: 2048 TCP and 1024 UDP flows, UDP idle after 2 min (DNS 15 s), TCP keep-alive.

**The app** shows a VPN button next to the relay's once a relay is set (`src/lib/vpn/`). The dialog asks
for the token, keeps it in `localStorage['webtor:vpn-token']` once the relay accepted it, and gives
each device its config as a file or a QR code (drawn in the page with `uqr`, MIT). Configs are fetched
on demand and never stored.

**Oracle Cloud:** the optional secret `RELAY_VPN_TOKEN` opens 51820/udp in the security list and the
VM's firewall. Both the token and the port are cloud-init settings, which apply only to a new VM, so
`--upgrade` now also replaces a VM of the same speed whose settings changed: the reserved IP, and so
the relay URL, stays.

## Consequences

- The VPN carries TCP and UDP. `ping` through it always succeeds: the relay's stack answers it.
- IPv6 sites need IPv6 on the relay; without it, connections fall back to IPv4.
- Sites see a cloud server's address, and some block those. Oracle's 10 TB a month of free outbound
  data and the VM's bandwidth are shared with streaming.
- UDP must reach the relay. Networks that block it block the VPN; there is no TCP fallback.
- About 4 MB more in the relay binary.
