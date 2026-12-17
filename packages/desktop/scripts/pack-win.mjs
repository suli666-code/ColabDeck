import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const releaseDir = path.resolve(desktopRoot, '..', '..', 'release');
const builderBin = path.resolve(
  desktopRoot,
  'node_modules',
  'electron-builder',
  'cli.js',
);

const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colabdeck-pack-'));

try {
  const result = spawnSync(
    process.execPath,
    [
      builderBin,
      '--win',
      '--config',
      'electron-builder.json',
      `--config.directories.output=${tmpOutDir}`,
    ],
    {
      cwd: desktopRoot,
      stdio: 'inherit',
      env: {
        ...process.env,
        CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      },
    },
  );

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }

  fs.mkdirSync(releaseDir, { recursive: true });
  for (const entry of fs.readdirSync(tmpOutDir, { withFileTypes: true })) {
    if (entry.isFile() && !entry.name.includes('.__uninstaller.')) {
      fs.copyFileSync(path.join(tmpOutDir, entry.name), path.join(releaseDir, entry.name));
    }
  }

  const srcUnpacked = path.join(tmpOutDir, 'win-unpacked');
  const dstUnpacked = path.join(releaseDir, 'win-unpacked');
  if (fs.existsSync(srcUnpacked)) {
    try {
      fs.rmSync(dstUnpacked, { recursive: true, force: true });
      fs.cpSync(srcUnpacked, dstUnpacked, { recursive: true, force: true });
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        console.warn(
          `[ColabDeck] Notice: skipped updating win-unpacked because a file is locked (${code}); NSIS installer in ${releaseDir} was updated cleanly.`,
        );
      } else {
        throw err;
      }
    }
  }
} finally {
  try {
    fs.rmSync(tmpOutDir, { recursive: true, force: true });
  } catch {
    // Ignore transient temp dir cleanup lock
  }
}
