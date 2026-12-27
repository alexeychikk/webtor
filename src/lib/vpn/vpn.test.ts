import { describe, expect, it } from 'vitest';
import type { RelayInfo } from '../torrent/relay';
import {
  configFileName,
  deviceState,
  deviceStateText,
  parseVpnConfig,
  parseVpnStatus,
  vpnBase,
  vpnProblem,
} from './vpn';

const TOKEN = 'vpn-token-0123456789abcdef';

describe('vpnBase', () => {
  it('puts the VPN token in place of the relay token', () => {
    expect(vpnBase('https://relay.example.com/relay-token', ` ${TOKEN}\n`)).toBe(
      `https://relay.example.com/${TOKEN}/v1/vpn`,
    );
    expect(vpnBase('http://127.0.0.1:7881/relay-token', TOKEN)).toBe(
      `http://127.0.0.1:7881/${TOKEN}/v1/vpn`,
    );
  });

  it('refuses what cannot be a token', () => {
    for (const bad of ['', 'short', `${TOKEN}/x`, `${TOKEN}?x`, `${TOKEN} x`]) {
      expect(vpnBase('https://relay.example.com/relay-token', bad)).toBeNull();
    }
  });
});

describe('VPN responses', () => {
  it('reads the status', () => {
    const device = { id: 1, lastHandshake: 5 };
    expect(
      parseVpnStatus({ endpoint: 'h:1', now: 9, devices: [{ ...device, received: 1, sent: 2 }] }),
    ).toEqual({ now: 9, devices: [device] });
    for (const bad of [null, 'x', {}, { now: 1, devices: [] }, { now: 1, devices: [null] }]) {
      expect(parseVpnStatus(bad)).toBeNull();
    }
  });

  it('reads a config', () => {
    expect(parseVpnConfig({ id: 1, config: '[Interface]\nx' })).toBe('[Interface]\nx');
    for (const bad of [null, {}, { config: 1 }, { config: '<html>' }]) {
      expect(parseVpnConfig(bad)).toBeNull();
    }
  });
});

it('describes a device by its last handshake', () => {
  const now = 1_000_000;
  const text = (ago: number) => deviceStateText({ id: 1, lastHandshake: now - ago }, now);
  expect(text(0)).toBe('Connected');
  expect(text(180)).toBe('Connected');
  expect(text(181)).toBe('Last connected 3 min ago');
  expect(text(2 * 3600)).toBe('Last connected 2 h ago');
  expect(text(3 * 86400)).toBe('Last connected 3 days ago');
  expect(deviceState({ id: 1, lastHandshake: 0 }, now)).toBe('never');
});

it('names config files as WireGuard accepts them', () => {
  expect(configFileName(5).replace('.conf', '')).toMatch(/^[a-zA-Z0-9_=+.-]{1,15}$/);
});

it('says why the VPN does not answer', () => {
  const info = (over: Partial<RelayInfo>): RelayInfo => ({
    name: 'webtor-relay',
    version: '0.5.0',
    api: 5,
    vpn: true,
    transcode: { available: false, ffmpeg: '', maxHeight: 0, preset: '' },
    ...over,
  });
  const network = { kind: 'network' } as const;
  expect(vpnProblem(network, null)).toMatch(/does not answer/);
  expect(vpnProblem(network, info({ api: 4, version: '0.4.2', vpn: false }))).toMatch(
    /0\.4\.2.*too old/,
  );
  expect(vpnProblem(network, info({ vpn: false }))).toMatch(/VPN is off/);
  expect(vpnProblem(network, info({}))).toMatch(/Wrong VPN token/);
  expect(vpnProblem({ kind: 'http', status: 404 }, info({}))).toMatch(/Wrong VPN token/);
  expect(vpnProblem({ kind: 'timeout' }, info({}))).toMatch(/in time/);
  expect(vpnProblem({ kind: 'http', status: 500 }, info({}))).toMatch(/not answer as expected/);
});
