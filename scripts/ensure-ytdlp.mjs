import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT_DIR, 'bin');

function getDownloadSpec() {
  if (process.platform === 'win32') {
    const filename = 'yt-dlp.exe';
    return {
      filename,
      url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
      destPath: path.join(BIN_DIR, filename),
    };
  }
  if (process.platform === 'darwin') {
    const filename = 'yt-dlp';
    return {
      filename,
      url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos',
      destPath: path.join(BIN_DIR, filename),
    };
  }
  const filename = 'yt-dlp';
  const linuxAsset = process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
  return {
    filename,
    url: `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${linuxAsset}`,
    destPath: path.join(BIN_DIR, filename),
  };
}

export async function ensureYtdlp({ force = false, logger = console } = {}) {
  const { filename, url, destPath } = getDownloadSpec();
  const tmpPath = `${destPath}.tmp`;

  if (!force && fs.existsSync(destPath)) {
    const stat = await fsp.stat(destPath);
    if (stat.size > 0) {
      logger.log?.(`yt-dlp binary already present at ${destPath} (${Math.round(stat.size / 1024)} KB)`);
      return { downloaded: false, path: destPath, size: stat.size };
    }
  }

  await fsp.mkdir(BIN_DIR, { recursive: true });
  logger.log?.(`Downloading ${filename} from ${url} ...`);

  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: { 'User-Agent': 'local-video-downloader/1.0' },
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText} while downloading ${url}`);
    }
    if (!res.body) {
      throw new Error('Response body was empty while downloading yt-dlp.');
    }

    const fileStream = fs.createWriteStream(tmpPath);
    await pipeline(Readable.fromWeb(res.body), fileStream);

    const stat = await fsp.stat(tmpPath);
    if (stat.size < 100 * 1024) {
      throw new Error(`Downloaded yt-dlp binary is unexpectedly small (${stat.size} bytes).`);
    }

    await fsp.rename(tmpPath, destPath);
    if (process.platform !== 'win32') {
      await fsp.chmod(destPath, 0o755);
    }

    logger.log?.(`Saved ${filename} to ${destPath} (${(stat.size / (1024 * 1024)).toFixed(2)} MB)`);
    return { downloaded: true, path: destPath, size: stat.size };
  } catch (err) {
    try {
      await fsp.unlink(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const force = process.argv.includes('--force');
  ensureYtdlp({ force })
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error(`Failed to fetch yt-dlp: ${err.message}`);
      process.exit(1);
    });
}
