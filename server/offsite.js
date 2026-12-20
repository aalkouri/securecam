// Moves a finished alert archive to cloud storage (Google Drive) with rclone.
// It only succeeds once the copy there has the same checksum, so the caller can
// then delete the local ZIP. Safe to repeat: a copy that is already complete is
// recognised and not sent again.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { config } from './config.js';

const RCLONE = process.env.RCLONE_PATH || 'rclone';
const TIMEOUT_MS = 2 * 60 * 60 * 1000;

export const offsiteEnabled = Boolean(config.archiveRemote);

function runRclone(args) {
  // The server is shared: one transfer at a time, at the lowest priority.
  const full = [...args, '--transfers', '1', '--checkers', '1'];
  const [cmd, cmdArgs] = process.platform === 'win32'
    ? [RCLONE, full]
    : ['nice', ['-n', '19', RCLONE, ...full]];
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    proc.stdout.on('data', (d) => { out = (out + d).slice(-10_000); });
    proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const timer = setTimeout(() => proc.kill('SIGKILL'), TIMEOUT_MS);
    proc.on('error', (e) => { clearTimeout(timer); reject(new Error(`could not start rclone: ${e.message}`)); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(out);
      reject(new Error(err.trim().split('\n').pop() || `rclone exited with code ${code}`));
    });
  });
}

async function md5(file) {
  const hash = crypto.createHash('md5');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function remoteMd5(remote, run) {
  try {
    return /^([0-9a-f]{32})\s/im.exec(await run(['md5sum', remote]))?.[1].toLowerCase() || null;
  } catch {
    return null; // not there yet
  }
}

async function sendVerified(file, remote, run) {
  const local = await md5(file);
  if (await remoteMd5(remote, run) !== local) {
    await run(['copyto', file, remote]);
    if (await remoteMd5(remote, run) !== local) throw new Error(`the copy at ${remote} does not match`);
  }
  return local;
}

// <remote>/2026/12/2026-12-19.zip, with a .json beside it listing the clips.
export async function moveOffsite({ zipPath, date, clips }, { remote = config.archiveRemote, run = runRclone } = {}) {
  const [year, month] = date.split('-');
  const base = `${remote.replace(/\/+$/, '')}/${year}/${month}/${date}`;
  const checksum = await sendVerified(zipPath, `${base}.zip`, run);
  const manifest = `${zipPath}.manifest.json`;
  fs.writeFileSync(manifest, JSON.stringify({
    date, zip: `${date}.zip`, bytes: fs.statSync(zipPath).size, md5: checksum, clips,
  }, null, 2));
  try {
    await sendVerified(manifest, `${base}.json`, run);
  } finally {
    fs.rmSync(manifest, { force: true });
  }
}
