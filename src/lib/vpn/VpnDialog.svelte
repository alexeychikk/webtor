<script lang="ts">
  import CircleAlert from '@lucide/svelte/icons/circle-alert';
  import Download from '@lucide/svelte/icons/download';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import QrCode from '@lucide/svelte/icons/qr-code';
  import X from '@lucide/svelte/icons/x';
  import { relaySettings } from '../torrent/relay-settings.svelte';
  import IconButton from '../ui/IconButton.svelte';
  import { closeOnBackdrop, showPageDialog } from '../ui/page-dialog';
  import { configFileName, deviceState, deviceStateText, vpnBase, type VpnStatus } from './vpn';
  import { fetchVpnConfig, fetchVpnStatus, VpnError } from './vpn-client';
  import { vpnSettings } from './vpn-settings.svelte';

  const WIREGUARD_URL = 'https://www.wireguard.com/install/';
  /** How often the devices' states refresh while the dialog is open. */
  const REFRESH_MS = 5_000;

  let dialog = $state<HTMLDialogElement>();
  let token = $state('');
  let status = $state<VpnStatus | null>(null);
  let busy = $state(false);
  let problem = $state<string | null>(null);
  let selected = $state(1);
  /** The QR code of the selected device's config, as an image URL. */
  let qr = $state<string | null>(null);
  /** Bumped when the dialog opens or closes: answers for an earlier one are dropped. */
  let session = 0;

  const relay = $derived(relaySettings.base);
  const vpn = $derived(relay && vpnSettings.token ? vpnBase(relay, vpnSettings.token) : null);
  const device = $derived(status?.devices.find((d) => d.id === selected));

  $effect(() => {
    if (!dialog) return;
    if (vpnSettings.dialogOpen && !dialog.open) {
      reset();
      void showPageDialog(dialog, () => vpnSettings.dialogOpen);
      if (vpnSettings.token) void unlock(vpnSettings.token);
    } else if (!vpnSettings.dialogOpen && dialog.open) {
      dialog.close();
    }
  });

  $effect(() => (dialog ? closeOnBackdrop(dialog, close) : undefined));

  $effect(() => {
    if (!vpnSettings.dialogOpen || !status || !relay || !vpn) return;
    const mine = session;
    const from = relay;
    const url = vpn;
    const timer = setTimeout(() => {
      // Best effort: turning the VPN on or off drops this request, and the next one works again.
      void fetchVpnStatus(from, url)
        .catch(() => status && { ...status })
        .then((next) => {
          if (mine === session) status = next;
        });
    }, REFRESH_MS);
    return () => clearTimeout(timer);
  });

  function reset() {
    session++;
    token = '';
    status = null;
    problem = null;
    qr = null;
    busy = false;
  }

  function close() {
    vpnSettings.dialogOpen = false;
    reset();
  }

  /** Runs `work` with the spinner on; its `VpnError` becomes the problem shown. */
  async function run(work: (isStale: () => boolean) => Promise<void>) {
    const mine = session;
    const isStale = () => mine !== session;
    busy = true;
    problem = null;
    try {
      await work(isStale);
    } catch (err) {
      if (isStale()) return;
      problem = err instanceof VpnError ? err.message : 'Something went wrong. Try again.';
    } finally {
      if (!isStale()) busy = false;
    }
  }

  /** Asks the relay with `value`; a token it accepts is saved. */
  function unlock(value: string) {
    if (!relay) return;
    const from = relay;
    const url = vpnBase(from, value);
    if (!url) {
      problem = 'That is not a VPN token: it has at least 24 characters (A-Z a-z 0-9 . _ ~ -).';
      return;
    }
    return run(async (isStale) => {
      const next = await fetchVpnStatus(from, url);
      if (isStale()) return;
      vpnSettings.save(value.trim());
      token = '';
      status = next;
    });
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    void unlock(token);
  }

  function forget() {
    vpnSettings.save(null);
    reset();
  }

  function select(id: number) {
    selected = id;
    qr = null;
    problem = null;
  }

  /** Fetches the selected device's config and hands it over, unless another device was picked. */
  function withConfig(use: (config: string, id: number) => void | Promise<void>) {
    if (!relay || !vpn) return;
    const from = relay;
    const url = vpn;
    const id = selected;
    void run(async (isStale) => {
      const config = await fetchVpnConfig(from, url, id);
      if (!isStale() && id === selected) await use(config, id);
    });
  }

  const download = () =>
    withConfig((config, id) => {
      // Not text/plain: iOS would add .txt to the name.
      const href = URL.createObjectURL(new Blob([config], { type: 'application/octet-stream' }));
      const link = document.createElement('a');
      link.href = href;
      link.download = configFileName(id);
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
    });

  const showQr = () =>
    withConfig(async (config, id) => {
      const { renderSVG } = await import('uqr');
      const svg = renderSVG(config, { border: 3 });
      if (id === selected) qr = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    });
</script>

<dialog
  bind:this={dialog}
  class="page-dialog"
  data-testid="vpn-dialog"
  aria-labelledby="vpn-title"
  onclose={close}
>
  <div class="dialog-header">
    <h2 id="vpn-title">VPN</h2>
    <IconButton icon={X} label="Close" onclick={close} />
  </div>
  <p>
    Browse from your relay’s address: with the VPN on, every site and app on the device goes through
    the relay. It has nothing to do with torrents and needs its own token.
  </p>

  {#if !status}
    <form onsubmit={submit}>
      <label for="vpn-token">VPN token</label>
      <div class="row">
        <input
          id="vpn-token"
          data-testid="vpn-token"
          type="password"
          autocomplete="off"
          spellcheck="false"
          bind:value={token}
          oninput={() => (problem = null)}
          aria-invalid={problem ? 'true' : undefined}
          aria-describedby="vpn-problem"
        />
        <button type="submit" class="btn btn-primary" disabled={busy || !token.trim()}
          >Unlock</button
        >
      </div>
      <p class="hint">
        The relay’s <code>WEBTOR_RELAY_VPN_TOKEN</code> (<code>RELAY_VPN_TOKEN</code> of the Oracle Cloud
        deploy).
      </p>
    </form>
  {:else}
    <h3 id="vpn-devices">Device</h3>
    <p>Use a different one on each computer or phone: two can’t share a number.</p>
    <div class="devices" role="group" aria-labelledby="vpn-devices">
      {#each status.devices as d (d.id)}
        <button
          type="button"
          class="btn device"
          data-testid="vpn-device"
          data-state={deviceState(d, status.now)}
          aria-pressed={d.id === selected}
          onclick={() => select(d.id)}
        >
          {d.id}{#if deviceState(d, status.now) === 'connected'}<span class="dot"></span><span
              class="sr-only">connected</span
            >{/if}
        </button>
      {/each}
    </div>
    {#if device}
      <p class="state" data-testid="vpn-state" data-state={deviceState(device, status.now)}>
        Device {device.id}: {deviceStateText(device, status.now)}
      </p>
    {/if}

    <h3>Set it up</h3>
    <ol>
      <li>
        Install <a href={WIREGUARD_URL} target="_blank" rel="noopener noreferrer">WireGuard</a> on the
        device.
      </li>
      <li>
        On a computer, download the config and choose “Import tunnel(s) from file”. On a phone, add
        a tunnel with “Scan from QR code”.
      </li>
      <li>Activate the tunnel in WireGuard to browse through the relay; deactivate it to stop.</li>
    </ol>
    <div class="row">
      <button
        type="button"
        class="btn btn-primary"
        data-testid="vpn-download"
        disabled={busy}
        onclick={download}
      >
        <Download size={18} aria-hidden="true" />Download config
      </button>
      <button type="button" class="btn" data-testid="vpn-qr" disabled={busy} onclick={showQr}>
        <QrCode size={18} aria-hidden="true" />Show QR code
      </button>
    </div>
    {#if qr}
      <img class="qr" data-testid="vpn-qr-image" src={qr} alt="WireGuard config QR code" />
    {/if}
  {/if}

  <p class="problem" id="vpn-problem" data-testid="vpn-problem" aria-live="polite">
    {#if busy}<span class="busy"
        ><span class="icon spin"><LoaderCircle size={18} /></span>Asking the relay…</span
      >{:else if problem}<span class="icon"><CircleAlert size={18} /></span>{problem}{/if}
  </p>

  {#if status}
    <p class="privacy">
      <strong>Keep the config private:</strong> it holds a key, and whoever has it browses as you. Sites
      see the relay’s address instead of yours, the relay’s provider sees which sites you visit, and some
      sites block addresses of cloud servers.
    </p>
    <button type="button" class="btn btn-danger" data-testid="vpn-forget" onclick={forget}
      >Forget the token on this browser</button
    >
  {/if}
</dialog>

<style>
  ol {
    padding-left: var(--space-5);
  }
  li {
    margin-bottom: var(--space-1);
  }
  label {
    display: block;
    margin: var(--space-4) 0 var(--space-2);
    font-weight: var(--weight-medium);
  }
  .row,
  .devices {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
  input {
    flex: 1;
    min-width: 0;
    min-height: var(--hit);
    padding: 0 var(--space-3);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: var(--surface-1);
    color: var(--text);
  }
  input[aria-invalid='true'] {
    border-color: var(--danger);
  }
  .hint {
    margin-top: var(--space-2);
  }
  .device {
    position: relative;
    min-width: var(--hit);
  }
  .device[aria-pressed='true'] {
    border-color: var(--accent-fg);
    background: var(--accent-soft);
    color: var(--text);
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--success);
  }
  .state {
    margin-top: var(--space-2);
  }
  .state[data-state='connected'] {
    color: var(--success);
  }
  .qr {
    display: block;
    width: min(100%, 18rem);
    margin: var(--space-4) auto 0;
    border-radius: var(--radius-md);
  }
  .problem {
    display: flex;
    gap: var(--space-2);
    align-items: flex-start;
    margin: var(--space-3) 0 0;
    color: var(--danger);
  }
  .problem:empty {
    display: none;
  }
  .busy {
    display: flex;
    gap: var(--space-2);
    color: var(--text-muted);
  }
  .icon {
    display: inline-grid;
    flex: none;
    padding-top: 3px;
  }
  .spin {
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  .privacy {
    margin: var(--space-5) 0;
    padding: var(--space-3) var(--space-4);
    border-radius: var(--radius-md);
    background: var(--warning-soft);
  }
</style>
