/** Fetch glue for the relay's VPN API (docs/decisions/0013); decisions are in `vpn.ts`. */
import { relayEndpoints } from '../torrent/relay';
import { fetchRelayInfo, fetchRelayJson, RelayRequestError } from '../torrent/relay-client';
import { parseVpnConfig, parseVpnStatus, vpnProblem, type VpnStatus } from './vpn';

/** Its message is for the user. */
export class VpnError extends Error {}

async function get<T>(
  relayBase: string,
  url: string,
  parse: (json: unknown) => T | null,
): Promise<T> {
  try {
    const parsed = parse(await fetchRelayJson(url));
    if (parsed === null) throw new RelayRequestError({ kind: 'bad-response' });
    return parsed;
  } catch (err) {
    const failure =
      err instanceof RelayRequestError ? err.failure : ({ kind: 'bad-response' } as const);
    const info = await fetchRelayInfo(relayEndpoints(relayBase, '').info).catch(() => null);
    throw new VpnError(vpnProblem(failure, info));
  }
}

/** Every device's state. Rejects with `VpnError`. */
export const fetchVpnStatus = (relayBase: string, vpn: string): Promise<VpnStatus> =>
  get(relayBase, vpn, parseVpnStatus);

/** The WireGuard config file of one device; it holds a private key. Rejects with `VpnError`. */
export const fetchVpnConfig = (relayBase: string, vpn: string, device: number): Promise<string> =>
  get(relayBase, `${vpn}/devices/${device}`, parseVpnConfig);
