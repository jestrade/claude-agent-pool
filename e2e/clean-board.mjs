// Starts the board from a clean copy of the committed code, for browser checks and README screenshots.
//
// The server keeps its state in `<root>/data`, next to the code. Running a second server from this
// checkout would open the real pool database (and could start queued tasks), so this copies the
// tracked files into a temporary folder with an empty `data/`, links `node_modules`, and starts the
// server there. The working tree's uncommitted changes to tracked files are included, so a check
// sees what you are about to commit.
//
//   node e2e/clean-board.mjs [port]      (playwright.config.ts starts it on 4399)

import { spawn, execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = process.argv[2] ?? '4399';

const copy = mkdtempSync(join(tmpdir(), 'agent-pool-clean-'));
const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
for (const file of files) {
  mkdirSync(dirname(join(copy, file)), { recursive: true });
  try {
    cpSync(join(ROOT, file), join(copy, file));
  } catch {
    // A tracked file deleted in the working tree: leave it out, as a commit would.
  }
}
symlinkSync(join(ROOT, 'node_modules'), join(copy, 'node_modules'), 'dir');

const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(copy, 'src/interfaces/server.ts')], {
  cwd: copy,
  stdio: 'inherit',
  // No macOS notifications from a throwaway board (WhatsApp and Gmail stay off: their settings live in data/).
  env: { ...process.env, PORT, AGENTS_POOL_NOTIFY: '0' },
});

const cleanUp = () => {
  server.kill();
  rmSync(copy, { recursive: true, force: true });
};
process.on('SIGINT', () => { cleanUp(); process.exit(0); });
process.on('SIGTERM', () => { cleanUp(); process.exit(0); });
server.on('exit', (code) => {
  rmSync(copy, { recursive: true, force: true });
  process.exit(code ?? 0);
});
