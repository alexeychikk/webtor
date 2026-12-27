// A swarm the browser alone can't reach, plus the relay that reaches it (started by
// playwright.config.ts; docs/decisions/0006):
//
//   tcp-seeder   seeds a copy of e2e/fixtures/sample.mkv over TCP on 127.0.0.1 only (no DHT, no
//                trackers, no WebRTC); its magnet has just xt=, dn= and x.pe= (no xs=, no ws=)
//   tcp-seeder   the same for e2e/fixtures/avi-xvid-ac3.avi (video only the relay can convert)
//   tcp-seeder   the same for the e2e/fixtures/multi-file directory (a multi-file torrent)
//   tcp-seeder   the same for the e2e/fixtures/resume directory (movie.mkv, 40 s: seek stress)
//   webtor-relay http://127.0.0.1:7882/<RELAY_TOKEN>, no DHT, no default trackers; it converts
//                video when it finds ffmpeg (WEBTOR_RELAY_FFMPEG or PATH, ADR 0007); its VPN is on
//                (VPN_TOKEN, a free UDP port, ADR 0013)
//   webtor-relay http://127.0.0.1:7883/<RELAY_TOKEN>, the same with -no-transcode, no VPN
//   http://127.0.0.1:9100/magnet                   the sample.mkv seeder's magnet
//   http://127.0.0.1:9100/avi-magnet               the avi-xvid-ac3.avi seeder's magnet
//   http://127.0.0.1:9100/multi-file-magnet        the multi-file seeder's magnet
//   http://127.0.0.1:9100/resume-magnet            the resume seeder's magnet
//   http://127.0.0.1:9100/perf-magnet              the perf-1080p.mkv seeder's magnet (404 until
//                                                  scripts/make-perf-fixture.sh made the file)
//   http://127.0.0.1:9100/perf-relay-url           the relay URL through a proxy that adds a page↔relay
//                                                  round trip of PERF_RTT_MS (default 80 ms)
//   http://127.0.0.1:9100/relay-url                the relay URL
//   http://127.0.0.1:9100/no-transcode-relay-url   the -no-transcode relay's URL
//
// Both Go commands are built once (`go build`, cached by Go) and run as direct children, so killing
// this process tree stops them.
import { spawn, execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

export const STACK_PORT = 9100;
export const RELAY_ADDR = '127.0.0.1:7882';
export const NO_TRANSCODE_RELAY_ADDR = '127.0.0.1:7883';
export const RELAY_TOKEN = 'e2e-relay-token';
export const VPN_TOKEN = 'e2e-vpn-token-0123456789abcdef';
const HOST = '127.0.0.1';
const RELAY_DIR = resolve(import.meta.dirname, '../../relay');
const FIXTURES = resolve(import.meta.dirname, '../fixtures');

const work = mkdtempSync(join(tmpdir(), 'webtor-e2e-relay-'));
const children = [];
const cleanup = () => {
  for (const c of children) c.kill('SIGKILL');
  rmSync(work, { recursive: true, force: true });
};
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));

execFileSync(
  'go',
  ['build', '-o', join(work, 'bin') + '/', './cmd/webtor-relay', './cmd/tcp-seeder'],
  {
    cwd: RELAY_DIR,
    stdio: 'inherit',
  },
);

/** Starts a built command and resolves with the first stdout line matching `pattern`. */
function start(name, args, pattern) {
  const child = spawn(join(work, 'bin', name), args, { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  return new Promise((res, rej) => {
    child.on('exit', (code) => rej(new Error(`${name} exited with ${code}`)));
    createInterface({ input: child.stdout }).on('line', (line) => {
      const m = pattern.exec(line);
      if (m) res(m[1]);
    });
  });
}

// Seed from a copy: anacrolix keeps its piece-completion db next to the data, and every file in
// e2e/fixtures is served by the fixture server.
// A directory is copied file by file (its symlinks resolved) and seeded as a multi-file torrent.
const seed = (name, ...args) => {
  const from = join(FIXTURES, name);
  const to = join(work, 'seed', name, name);
  if (statSync(from).isDirectory()) {
    mkdirSync(to, { recursive: true });
    for (const file of readdirSync(from)) copyFileSync(join(from, file), join(to, file));
  } else {
    mkdirSync(join(work, 'seed', name), { recursive: true });
    copyFileSync(from, to);
  }
  return start('tcp-seeder', [...args, to], /^(magnet:\?\S+)/);
};
const relay = (addr, dir, ...extra) =>
  start(
    'webtor-relay',
    [
      '-listen',
      addr,
      '-token',
      RELAY_TOKEN,
      '-data-dir',
      join(work, dir),
      '-peer-port',
      '0',
      '-no-dht',
      '-no-default-trackers',
      ...extra,
    ],
    /^Relay URL:\s+(\S+)/,
  );
const magnet = await seed('sample.mkv');
const aviMagnet = await seed('avi-xvid-ac3.avi');
const multiFileMagnet = await seed('multi-file');
const resumeMagnet = await seed('resume');
const perfMagnet = existsSync(join(FIXTURES, 'perf-1080p.mkv'))
  ? await seed('perf-1080p.mkv', '-piece-length', String(1 << 20))
  : null;
const relayUrl = await relay(RELAY_ADDR, 'relay', '-vpn-token', VPN_TOKEN, '-vpn-port', '0');
const noTranscodeRelayUrl = await relay(
  NO_TRANSCODE_RELAY_ADDR,
  'relay-no-transcode',
  '-no-transcode',
);

/** A TCP proxy to `port` that delays every chunk by `rtt / 2` each way (timers keep the order). */
const delayProxy = (port, rtt) =>
  new Promise((ok) => {
    const server = createTcpServer((down) => {
      const up = connect(port, HOST);
      const pipe = (from, to) => {
        from.on('data', (b) => setTimeout(() => to.write(b), rtt / 2));
        from.on('end', () => setTimeout(() => to.end(), rtt / 2));
        from.on('error', () => to.destroy());
      };
      pipe(down, up);
      pipe(up, down);
    });
    server.listen(0, HOST, () => ok(server.address().port));
  });
const relayPort = Number(RELAY_ADDR.split(':')[1]);
const perfProxyPort = await delayProxy(relayPort, Number(process.env.PERF_RTT_MS ?? 80));
const perfRelayUrl = relayUrl.replace(`:${relayPort}/`, `:${perfProxyPort}/`);

createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const body = {
    '/magnet': magnet,
    '/avi-magnet': aviMagnet,
    '/multi-file-magnet': multiFileMagnet,
    '/resume-magnet': resumeMagnet,
    '/perf-magnet': perfMagnet,
    '/relay-url': relayUrl,
    '/perf-relay-url': perfRelayUrl,
    '/no-transcode-relay-url': noTranscodeRelayUrl,
  }[req.url ?? ''];
  res.writeHead(body ? 200 : 404, { 'Content-Type': 'text/plain' });
  res.end(body ?? 'not found');
}).listen(STACK_PORT, HOST, () => {
  console.log(`relay stack: ${magnet} via ${relayUrl}`);
});
