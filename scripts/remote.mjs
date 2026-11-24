// Starts the pool and publishes it on your tailnet (private, HTTPS) with Tailscale Serve.
// Usage: npm run remote
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = process.env.PORT ?? '4317';
const ts = process.env.TAILSCALE_BIN ?? 'tailscale';

const status = spawnSync(ts, ['status', '--json'], { encoding: 'utf8' });
if (status.error || status.status !== 0) {
  console.error('Tailscale is not available or not signed in. Install it from https://tailscale.com/download and sign in.');
  process.exit(1);
}
const self = JSON.parse(status.stdout).Self;
const host = String(self?.DNSName ?? '').replace(/\.$/, '');
if (!host) {
  console.error('This machine has no Tailscale name. Enable MagicDNS and HTTPS certificates in the Tailscale admin console.');
  process.exit(1);
}

const serve = spawnSync(ts, ['serve', '--bg', '--https=443', `http://127.0.0.1:${port}`], { stdio: 'inherit' });
if (serve.status !== 0) {
  console.error('tailscale serve failed.');
  console.error('If HTTPS is not enabled for your tailnet, enable it in the Tailscale admin console (DNS → HTTPS Certificates).');
  process.exit(1);
}

const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'src', 'interfaces', 'server.ts')], {
  stdio: 'inherit',
  env: { ...process.env, AGENTS_POOL_ALLOWED_HOSTS: host },
});

let closed = false;
function close(code) {
  if (closed) return;
  closed = true;
  spawnSync(ts, ['serve', '--https=443', 'off'], { stdio: 'ignore' });
  process.exit(code ?? 0);
}
server.on('exit', close);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.kill(sig); });
