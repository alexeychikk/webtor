/**
 * The relay's optional VPN (docs/decisions/0013): a WireGuard server inside webtor-relay, unrelated
 * to torrents. Pure helpers; the fetch glue is `vpn-client.ts`. Its API sits next to the relay's
 * under its own secret, `scheme://host[:port]/<VPN token>/v1/vpn`: the relay token doesn't open it.
 */
import type { RelayFailure, RelayInfo } from '../torrent/relay';

/** The relay refuses shorter tokens (`MinTokenLength`, relay/internal/vpn/keys.go). */
const MIN_TOKEN_LENGTH = 24;

/** The VPN's base URL on the relay `relayBase`, or `null` when `token` can't be a VPN token. */
export function vpnBase(relayBase: string, token: string): string | null {
  const t = token.trim();
  if (t.length < MIN_TOKEN_LENGTH || !/^[\w.~-]+$/.test(t)) return null;
  return `${new URL(relayBase).origin}/${t}/v1/vpn`;
}

export interface VpnDevice {
  id: number;
  /** Unix seconds; 0 = not since the relay started. */
  lastHandshake: number;
}

export interface VpnStatus {
  /** The relay's clock, Unix seconds. */
  now: number;
  devices: VpnDevice[];
}

/** Validates `GET …/v1/vpn`; `null` when the body isn't the relay's. */
export function parseVpnStatus(json: unknown): VpnStatus | null {
  if (typeof json !== 'object' || json === null) return null;
  const { now, devices } = json as Record<string, unknown>;
  if (typeof now !== 'number' || !Array.isArray(devices) || devices.length === 0) return null;
  const parsed: VpnDevice[] = [];
  for (const d of devices as unknown[]) {
    const { id, lastHandshake } = (d ?? {}) as Record<string, unknown>;
    if (typeof id !== 'number' || typeof lastHandshake !== 'number') return null;
    parsed.push({ id, lastHandshake });
  }
  return { now, devices: parsed };
}

/** Validates `GET …/v1/vpn/devices/<n>` and returns the WireGuard config file. */
export function parseVpnConfig(json: unknown): string | null {
  const config = (json as { config?: unknown } | null)?.config;
  return typeof config === 'string' && config.startsWith('[Interface]') ? config : null;
}

/** WireGuard renews its handshake every 2 min and drops the session after 3. */
const CONNECTED_S = 180;

export type DeviceState = 'connected' | 'seen' | 'never';

export function deviceState(device: VpnDevice, now: number): DeviceState {
  if (device.lastHandshake <= 0) return 'never';
  return now - device.lastHandshake <= CONNECTED_S ? 'connected' : 'seen';
}

/** "Connected", "Last connected 5 min ago", or not since the relay started. */
export function deviceStateText(device: VpnDevice, now: number): string {
  const state = deviceState(device, now);
  if (state === 'connected') return 'Connected';
  if (state === 'never') return 'Not connected since the relay started';
  const minutes = Math.floor((now - device.lastHandshake) / 60);
  if (minutes < 60) return `Last connected ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48
    ? `Last connected ${hours} h ago`
    : `Last connected ${Math.floor(hours / 24)} days ago`;
}

/** WireGuard names the tunnel after the file: at most 15 characters of `[a-zA-Z0-9_=+.-]`. */
export const configFileName = (device: number) => `webtor-${device}.conf`;

/**
 * Why the VPN's API didn't answer. A wrong token is a plain 404 without CORS headers, which `fetch`
 * reports like an unreachable relay, so `info` (the relay's own `/v1/info`, or `null` when that
 * failed too) tells them apart.
 */
export function vpnProblem(failure: RelayFailure, info: RelayInfo | null): string {
  if (!info) return 'The relay does not answer. Check it in the relay settings.';
  if (info.api < 5) {
    return `This relay (webtor-relay ${info.version}) is too old for the VPN. Update it first.`;
  }
  if (!info.vpn) {
    return 'The VPN is off on this relay. Set WEBTOR_RELAY_VPN_TOKEN on it and restart it.';
  }
  if (failure.kind === 'timeout') return 'The relay did not answer in time.';
  if (failure.kind === 'network' || (failure.kind === 'http' && failure.status === 404)) {
    return 'Wrong VPN token. It is the relay’s WEBTOR_RELAY_VPN_TOKEN, not the token in the relay URL.';
  }
  return 'The relay did not answer as expected.';
}
