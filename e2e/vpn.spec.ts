import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { relayStack } from './support/fixtures';

// The relay's VPN (docs/decisions/0013): its own token unlocks the WireGuard configs. The tunnel
// itself is tested in Go (relay/internal/vpn). Only the first relay of the stack has a VPN.

const VPN_TOKEN = 'e2e-vpn-token-0123456789abcdef'; // relay-stack.mjs

const open = async (page: Page, relayUrl: string) => {
  await page.goto(`./#relay=${encodeURIComponent(relayUrl)}`);
  await page.getByTestId('vpn-button').click();
  await expect(page.getByTestId('vpn-dialog')).toBeVisible();
};
const unlock = async (page: Page, token: string) => {
  await page.getByTestId('vpn-token').fill(token);
  await page.getByRole('button', { name: 'Unlock' }).click();
};

test('no VPN button without a relay', async ({ page }) => {
  await page.goto('./');
  await expect(page.getByTestId('relay-button')).toBeVisible();
  await expect(page.getByTestId('vpn-button')).toHaveCount(0);
});

test('the VPN token unlocks a config per device, as a file and a QR code', async ({ page }) => {
  const { relayUrl } = await relayStack();
  await open(page, relayUrl);
  const problem = page.getByTestId('vpn-problem');
  await unlock(page, new URL(relayUrl).pathname.slice(1));
  await expect(problem).toContainText('not a VPN token');
  await unlock(page, 'wrong-vpn-token-0123456789abcdef');
  await expect(problem).toContainText('Wrong VPN token');
  expect(await page.evaluate(() => localStorage.getItem('webtor:vpn-token'))).toBeNull();

  await unlock(page, VPN_TOKEN);
  const devices = page.getByTestId('vpn-device');
  await expect(devices).toHaveCount(5);
  await devices.nth(1).click();
  await expect(page.getByTestId('vpn-state')).toContainText('Device 2: Not connected');

  const downloading = page.waitForEvent('download');
  await page.getByTestId('vpn-download').click();
  const file = await downloading;
  expect(file.suggestedFilename()).toBe('webtor-2.conf');
  const config = readFileSync(await file.path(), 'utf8');
  expect(config).toMatch(/^\[Interface\]\nPrivateKey = \S{44}\nAddress = 10\.86\.0\.3\/32/);
  expect(config).toMatch(/Endpoint = 127\.0\.0\.1:\d+/);

  await page.getByTestId('vpn-qr').click();
  const image = page.getByTestId('vpn-qr-image');
  await expect(image).toBeVisible();
  expect(await image.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(100);
  await devices.nth(0).click();
  await expect(image).toHaveCount(0);

  // The token is remembered, and can be forgotten.
  await page.reload();
  await page.getByTestId('vpn-button').click();
  await expect(devices).toHaveCount(5);
  await page.getByTestId('vpn-forget').click();
  await expect(page.getByTestId('vpn-token')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('webtor:vpn-token'))).toBeNull();
});

test('says when the relay has no VPN', async ({ page }) => {
  const { noTranscodeRelayUrl } = await relayStack();
  await open(page, noTranscodeRelayUrl);
  await unlock(page, VPN_TOKEN);
  await expect(page.getByTestId('vpn-problem')).toContainText('The VPN is off on this relay');
});
