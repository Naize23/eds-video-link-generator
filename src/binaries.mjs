import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegStaticPath from 'ffmpeg-static';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');
export const BIN_DIR = path.join(ROOT_DIR, 'bin');

let cachedStatus = null;
let cachedJsRuntimeSupport = null;

function runProbe(command, args, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      child = spawn(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ ok: false, stdout: '', stderr: err.message, code: -1 });
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore
      }
      finish({ ok: false, stdout, stderr: `${stderr}\nTimed out`, code: -1 });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      finish({ ok: false, stdout, stderr: err.message, code: -1 });
    });
    child.on('close', (code) => {
      finish({ ok: code === 0, stdout, stderr, code });
    });
  });
}

export function resolveYtdlpCandidate() {
  const envPath = process.env.YTDLP_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }
  const localName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const localPath = path.join(BIN_DIR, localName);
  if (fs.existsSync(localPath)) {
    return localPath;
  }
  return process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
}

export function resolveFfmpegCandidate() {
  const envPath = process.env.FFMPEG_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }
  if (typeof ffmpegStaticPath === 'string' && ffmpegStaticPath.length > 0 && fs.existsSync(ffmpegStaticPath)) {
    return ffmpegStaticPath;
  }
  return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

export function clearBinaryCache() {
  cachedStatus = null;
  cachedJsRuntimeSupport = null;
}

export async function getYtdlpInfo({ refresh = false } = {}) {
  if (refresh) {
    clearBinaryCache();
  }
  const candidate = resolveYtdlpCandidate();
  const verProbe = await runProbe(candidate, ['--version']);
  if (!verProbe.ok) {
    return {
      available: false,
      path: candidate,
      version: null,
      supportsJsRuntimes: false,
    };
  }

  let supportsJsRuntimes = cachedJsRuntimeSupport;
  if (supportsJsRuntimes === null) {
    const helpProbe = await runProbe(candidate, ['--help'], 15000);
    supportsJsRuntimes = helpProbe.ok && helpProbe.stdout.includes('--js-runtimes');
    cachedJsRuntimeSupport = supportsJsRuntimes;
  }

  return {
    available: true,
    path: candidate,
    version: verProbe.stdout.trim().split(/\r?\n/)[0] || 'unknown',
    supportsJsRuntimes,
  };
}

export async function getFfmpegInfo() {
  const candidate = resolveFfmpegCandidate();
  const probe = await runProbe(candidate, ['-version']);
  const firstLine = probe.stdout.trim().split(/\r?\n/)[0] || null;
  return {
    available: probe.ok,
    path: candidate,
    version: firstLine,
  };
}

export async function getBinaryStatus({ refresh = false } = {}) {
  if (!refresh && cachedStatus) {
    return cachedStatus;
  }

  const [ytdlp, ffmpeg] = await Promise.all([
    getYtdlpInfo({ refresh }),
    getFfmpegInfo(),
  ]);

  cachedStatus = {
    ytdlp,
    ffmpeg,
    nodeVersion: process.version,
  };

  return cachedStatus;
}
