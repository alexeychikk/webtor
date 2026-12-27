/**
 * The VPN token (docs/decisions/0013) in `localStorage['webtor:vpn-token']`, saved once the relay
 * accepted it, and whether the VPN dialog is open. It is a password, like the relay URL.
 */
export const VPN_TOKEN_KEY = 'webtor:vpn-token';

function load(): string | null {
  try {
    return localStorage.getItem(VPN_TOKEN_KEY) || null;
  } catch {
    return null;
  }
}

class VpnSettings {
  token = $state<string | null>(load());
  dialogOpen = $state(false);

  save(token: string | null) {
    this.token = token;
    try {
      if (token) localStorage.setItem(VPN_TOKEN_KEY, token);
      else localStorage.removeItem(VPN_TOKEN_KEY);
    } catch {
      // Storage disabled: the token lasts for this page only.
    }
  }
}

export const vpnSettings = new VpnSettings();
