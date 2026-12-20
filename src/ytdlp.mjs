import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { getBinaryStatus } from './binaries.mjs';

const VALID_FORMAT_ID = /^[a-zA-Z0-9._+-]+$/;
const DRM_PATTERN = /\b(drm|widevine|fairplay|playready|encrypted stream|this video is drm protected)\b/i;
const UNUSUAL_EXT_PATTERN = /The extracted extension \('([^']+)'\) is unusual and will be skipped for safety reasons/i;

export const DANGEROUS_EXTENSIONS = new Set([
  'exe', 'msi', 'bat', 'cmd', 'ps1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh',
  'scr', 'com', 'dll', 'sys', 'pif', 'hta', 'lnk', 'jar', 'sh', 'cpl', 'msc', 'reg',
]);

export const SAFE_MEDIA_EXTENSIONS = new Set([
  '.mp4', '.m4v', '.mkv', '.webm', '.mov', '.flv', '.avi', '.ts',
  '.mp3', '.m4a', '.aac', '.ogg', '.opus', '.wav', '.flac',
]);

export function detectUnusualExtensionError(stderrText) {
  const match = (stderrText || '').match(UNUSUAL_EXT_PATTERN);
  return match ? match[1].toLowerCase() : null;
}

export class UserInputError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'UserInputError';
    this.statusCode = statusCode;
  }
}

export function validateUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw new UserInputError('Please provide a valid URL string.', 400);
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new UserInputError('Please enter a video URL.', 400);
  }
  if (trimmed.length > 2048) {
    throw new UserInputError('URL is too long.', 400);
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new UserInputError('Invalid URL format. Include http:// or https://.', 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UserInputError('Only http:// and https:// links are supported.', 400);
  }

  return parsed.toString();
}

export function friendlyYtdlpError(
  stderrText,
  fallbackMessage = 'Failed to process this link.',
  { unusualExt = null } = {}
) {
  const text = (stderrText || '').trim();

  if (unusualExt) {
    return `This link's embedded '.${unusualExt}' URL is not a direct video stream (it may be an HTML player page). Try opening the video player directly or copying the .mp4 / .m3u8 media URL from DevTools (F12 → Network → Media).`;
  }

  if (!text) return fallbackMessage;

  const detectedExt = detectUnusualExtensionError(text);
  if (detectedExt) {
    return `yt-dlp skipped an unusual file extension ('.${detectedExt}') for safety reasons because it could not confirm this URL is a safe media stream.`;
  }

  if (/Invalid data found when processing input/i.test(text)) {
    return `This link's embedded media URL is not a direct video stream (it may be an HTML player page). Try opening the video player directly or copying the .mp4 / .m3u8 media URL from DevTools (F12 → Network → Media).`;
  }

  if (DRM_PATTERN.test(text)) {
    return 'This stream appears to be DRM-protected (e.g., Widevine/FairPlay). Only public, non-DRM links are supported.';
  }
  if (/Private video|Sign in to confirm|login required|cookies/i.test(text)) {
    return 'This video requires sign-in or is private. Only publicly accessible links are supported without cookies.';
  }
  if (/Unsupported URL/i.test(text)) {
    return 'This URL is not supported by yt-dlp or does not point directly to a downloadable video.';
  }
  if (/Video unavailable|404|Not Found/i.test(text)) {
    return 'Video is unavailable or was not found at that link.';
  }
  if (/HTTP Error 403|Forbidden/i.test(text)) {
    return 'Access was denied (HTTP 403) by the remote server.';
  }
  if (/HTTP Error 429|Too Many Requests/i.test(text)) {
    return 'The remote site is rate-limiting requests (HTTP 429). Please try again later.';
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const errorLine = [...lines].reverse().find((l) => l.startsWith('ERROR:')) || lines[lines.length - 1];
  return errorLine ? errorLine.replace(/^ERROR:\s*/i, '').slice(0, 320) : fallbackMessage;
}

function buildPresets(rawFormats = []) {
  let maxHeight = 0;
  for (const f of rawFormats) {
    const hasVideo = f.vcodec && f.vcodec !== 'none';
    const h = Number(f.height) || 0;
    if (hasVideo && h > maxHeight) {
      maxHeight = h;
    }
  }

  const presets = [
    {
      id: 'best_mp4',
      label: 'Best MP4',
      description: maxHeight > 0 ? `Best video + audio (up to ${maxHeight}p)` : 'Best available video + audio (MP4)',
      kind: 'video',
    },
  ];

  if (maxHeight > 0) {
    for (const target of [1080, 720, 480]) {
      if (maxHeight >= target) {
        presets.push({
          id: `${target}p`,
          label: `${target}p MP4`,
          description: `Up to ${target}p video + audio (MP4)`,
          kind: 'video',
        });
      }
    }
  }

  presets.push(
    {
      id: 'audio_mp3',
      label: 'Audio MP3',
      description: 'Extract audio track as high-quality MP3',
      kind: 'audio',
    },
    {
      id: 'audio_m4a',
      label: 'Audio M4A',
      description: 'Extract audio track as M4A',
      kind: 'audio',
    }
  );

  return presets;
}

function normalizeFormats(rawFormats = []) {
  const cleaned = [];
  for (const f of rawFormats) {
    if (!f || !f.format_id) continue;
    const isVideo = Boolean(f.vcodec && f.vcodec !== 'none');
    const isAudio = Boolean(f.acodec && f.acodec !== 'none');
    if (!isVideo && !isAudio && !f.ext) continue;

    const resolution =
      f.resolution ||
      (f.height ? `${f.width || '?'}x${f.height}` : isAudio ? 'audio only' : 'unknown');

    cleaned.push({
      id: String(f.format_id),
      ext: f.ext || 'unknown',
      resolution,
      height: Number(f.height) || null,
      fps: Number(f.fps) || null,
      vcodec: f.vcodec || 'none',
      acodec: f.acodec || 'none',
      filesize: Number(f.filesize || f.filesize_approx) || null,
      formatNote: f.format_note || '',
    });
  }

  cleaned.sort((a, b) => {
    const ha = a.height || 0;
    const hb = b.height || 0;
    if (hb !== ha) return hb - ha;
    return (b.filesize || 0) - (a.filesize || 0);
  });

  return cleaned.slice(0, 80);
}

export async function inspectUrl(rawUrl) {
  const url = validateUrl(rawUrl);
  const status = await getBinaryStatus();
  if (!status.ytdlp.available) {
    throw new UserInputError(
      'yt-dlp binary is missing. Run "npm run setup" or click "Update yt-dlp" first.',
      503
    );
  }

  const args = ['--dump-single-json', '--no-warnings', '--no-playlist'];
  if (status.ytdlp.supportsJsRuntimes) {
    args.push('--js-runtimes', 'node');
  }
  args.push('--', url);

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const child = spawn(status.ytdlp.path, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      killProcessTree(child);
      finishError(new UserInputError('Inspecting this link timed out after 45 seconds.', 504));
    }, 45000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      finishError(new Error(`Failed to launch yt-dlp: ${err.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      clearTimeout(timer);

      if (code !== 0) {
        const message = friendlyYtdlpError(stderr, 'Could not retrieve video information for this link.');
        settled = true;
        reject(new UserInputError(message, 422));
        return;
      }

      try {
        const jsonText = stdout.trim();
        const data = JSON.parse(jsonText);
        const entry = Array.isArray(data.entries) && data.entries.length > 0 ? data.entries[0] : data;
        const rawFormats = Array.isArray(entry.formats) ? entry.formats : [];

        settled = true;
        resolve({
          url,
          title: entry.title || entry.id || 'Untitled Video',
          uploader: entry.uploader || entry.channel || entry.extractor_key || null,
          duration: Number.isFinite(Number(entry.duration)) ? Number(entry.duration) : null,
          thumbnail: entry.thumbnail || null,
          extractor: entry.extractor_key || entry.extractor || 'Generic',
          webpageUrl: entry.webpage_url || url,
          presets: buildPresets(rawFormats),
          formats: normalizeFormats(rawFormats),
        });
      } catch (err) {
        settled = true;
        reject(new UserInputError(`Failed to parse metadata from yt-dlp: ${err.message}`, 502));
      }
    });
  });
}

export function buildFormatArgs(
  preset = 'best_mp4',
  customFormatId = null,
  { forceRemux = false, ffmpegAvailable = true } = {}
) {
  if (customFormatId) {
    const trimmedId = String(customFormatId).trim();
    if (!VALID_FORMAT_ID.test(trimmedId)) {
      throw new UserInputError('Invalid custom format ID.', 400);
    }
    const args = ['-f', trimmedId];
    if (forceRemux) {
      args.push('--remux-video', 'mp4');
    }
    return args;
  }

  let args;
  switch (preset) {
    case 'best_mp4':
      args = ['-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b[ext=webm]/bv*+ba/b', '--merge-output-format', 'mp4'];
      break;
    case '1080p':
      args = ['-f', 'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080][ext=mp4]/b[height<=1080][ext=webm]/b[height<=1080]/b', '--merge-output-format', 'mp4'];
      break;
    case '720p':
      args = ['-f', 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720][ext=mp4]/b[height<=720][ext=webm]/b[height<=720]/b', '--merge-output-format', 'mp4'];
      break;
    case '480p':
      args = ['-f', 'bv*[height<=480][ext=mp4]+ba[ext=m4a]/bv*[height<=480]+ba/b[height<=480][ext=mp4]/b[height<=480][ext=webm]/b[height<=480]/b', '--merge-output-format', 'mp4'];
      break;
    case 'audio_mp3':
      return ['-x', '--audio-format', 'mp3', '--audio-quality', '0'];
    case 'audio_m4a':
      return ['-x', '--audio-format', 'm4a', '--audio-quality', '0'];
    default:
      throw new UserInputError(`Unknown quality preset: ${preset}`, 400);
  }

  if (forceRemux || ffmpegAvailable) {
    args.push('--remux-video', 'mp4');
  }
  return args;
}

export function killProcessTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.unref?.();
    } catch {
      try {
        child.kill();
      } catch {
        // Ignore
      }
    }
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore
    }
  }
}

function cleanProgressField(val) {
  if (!val) return null;
  const trimmed = String(val).trim();
  if (!trimmed || trimmed === 'NA' || trimmed === 'N/A' || trimmed === 'Unknown') return null;
  return trimmed;
}

export async function spawnDownload({
  url,
  preset = 'best_mp4',
  customFormatId = null,
  downloadDir,
  allowUnsafeExt = false,
  forceRemux = false,
  onProgress,
  onPhase,
  onFinalFile,
  onLog,
}) {
  const safeUrl = validateUrl(url);
  const status = await getBinaryStatus();
  if (!status.ytdlp.available) {
    throw new UserInputError('yt-dlp binary is missing. Run "npm run setup" first.', 503);
  }

  const formatArgs = buildFormatArgs(preset, customFormatId, {
    forceRemux,
    ffmpegAvailable: status.ffmpeg.available,
  });
  const outputTemplate = path.join(downloadDir, '%(title).80B [%(id).24B].%(ext)s');
  const manifestPath = path.join(os.tmpdir(), `linkgrab-final-${crypto.randomUUID()}.txt`);

  const args = [];
  if (status.ffmpeg.available) {
    args.push('--ffmpeg-location', status.ffmpeg.path);
  }
  if (status.ytdlp.supportsJsRuntimes) {
    args.push('--js-runtimes', 'node');
  }
  if (allowUnsafeExt) {
    args.push('--compat-options', 'allow-unsafe-ext');
  }

  args.push(
    '--no-playlist',
    '--windows-filenames',
    '--newline',
    '--progress',
    '--progress-template',
    'download:__PROGRESS__|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress._total_bytes_str)s|%(progress._total_bytes_estimate_str)s',
    '--print-to-file',
    'after_move:%(filepath)s',
    manifestPath,
    ...formatArgs,
    '-o',
    outputTemplate,
    '--',
    safeUrl
  );

  const child = spawn(status.ytdlp.path, args, {
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const handleLine = (line, streamName) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    if (trimmed.startsWith('__PROGRESS__|')) {
      const parts = trimmed.split('|');
      const percentStr = cleanProgressField(parts[1]);
      const percent = percentStr ? parseFloat(percentStr.replace('%', '')) : null;
      const speed = cleanProgressField(parts[2]);
      const eta = cleanProgressField(parts[3]);
      const totalBytes = cleanProgressField(parts[4]) || cleanProgressField(parts[5]);

      onProgress?.({
        percent: Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : null,
        speed,
        eta,
        totalBytes,
      });
      return;
    }

    if (trimmed.startsWith('__FINAL_FILE__:')) {
      const filepath = trimmed.slice('__FINAL_FILE__:'.length).trim();
      if (filepath) {
        onFinalFile?.(filepath);
      }
      return;
    }

    if (/^\[(Merger|ExtractAudio|Fixup|VideoRemuxer|VideoConvertor)/i.test(trimmed)) {
      onPhase?.('processing');
    }

    onLog?.(trimmed, streamName);
  };

  const stdoutRl = readline.createInterface({ input: child.stdout });
  const stderrRl = readline.createInterface({ input: child.stderr });

  stdoutRl.on('line', (line) => handleLine(line, 'stdout'));
  stderrRl.on('line', (line) => handleLine(line, 'stderr'));

  child.on('close', () => {
    stdoutRl.close();
    stderrRl.close();
  });

  const readFinalFile = async () => {
    try {
      const content = await fsp.readFile(manifestPath, 'utf8');
      const lines = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      return lines.length > 0 ? lines[lines.length - 1] : null;
    } catch {
      return null;
    }
  };

  const cleanupManifest = async () => {
    await fsp.unlink(manifestPath).catch(() => {});
  };

  return {
    child,
    manifestPath,
    readFinalFile,
    cleanupManifest,
    cancel: () => killProcessTree(child),
  };
}
