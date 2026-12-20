import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DANGEROUS_EXTENSIONS,
  SAFE_MEDIA_EXTENSIONS,
  UserInputError,
  buildFormatArgs,
  detectUnusualExtensionError,
  friendlyYtdlpError,
  spawnDownload,
  validateUrl,
} from './ytdlp.mjs';

const MIME_BY_EXT = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.flv': 'video/x-flv',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
};

function isPathInsideDir(targetPath, parentDir) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedParent, resolvedTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function runAttempt({ url, preset, formatId, tempDir, allowUnsafeExt, forceRemux, signal }) {
  const stderrLines = [];
  let onPrintPath = null;
  let aborted = Boolean(signal?.aborted);

  if (aborted) {
    return { code: -1, finalFilePath: null, stderrLines, aborted: true, spawnError: null };
  }

  let spawnResult;
  try {
    spawnResult = await spawnDownload({
      url,
      preset,
      customFormatId: formatId,
      downloadDir: tempDir,
      allowUnsafeExt,
      forceRemux,
      onFinalFile: (filepath) => {
        onPrintPath = filepath;
      },
      onLog: (line, streamName) => {
        if (streamName === 'stderr' || line.startsWith('ERROR:')) {
          stderrLines.push(line);
          if (stderrLines.length > 40) stderrLines.shift();
        }
      },
    });
  } catch (err) {
    return { code: -1, finalFilePath: null, stderrLines, aborted: Boolean(signal?.aborted), spawnError: err };
  }

  const { child, cancel, readFinalFile, cleanupManifest } = spawnResult;

  const onAbort = () => {
    aborted = true;
    cancel();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  if (signal?.aborted) {
    onAbort();
  }

  try {
    const outcome = await new Promise((resolve) => {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      child.on('error', (err) => {
        done({ code: -1, stderrLines, aborted, spawnError: err });
      });

      child.on('close', (code) => {
        done({ code: code ?? -1, stderrLines, aborted, spawnError: null });
      });
    });

    const manifestPath = await readFinalFile();
    return {
      ...outcome,
      finalFilePath: manifestPath || onPrintPath,
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await cleanupManifest();
  }
}

export async function downloadToTempFile({ url, preset = 'best_mp4', formatId = null, signal = null }) {
  const safeUrl = validateUrl(url);
  buildFormatArgs(preset, formatId);

  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'linkgrab-stream-'));
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const first = await runAttempt({
      url: safeUrl,
      preset,
      formatId,
      tempDir,
      allowUnsafeExt: false,
      forceRemux: false,
      signal,
    });

    if (first.aborted || signal?.aborted) {
      throw new UserInputError('Download cancelled.', 499);
    }
    if (first.spawnError) {
      throw first.spawnError;
    }

    let finalResult = first;
    let fallbackUnusualExt = null;

    if (first.code !== 0) {
      const unusualExt = detectUnusualExtensionError(first.stderrLines.join('\n'));
      if (unusualExt && !DANGEROUS_EXTENSIONS.has(unusualExt)) {
        fallbackUnusualExt = unusualExt;
        finalResult = await runAttempt({
          url: safeUrl,
          preset,
          formatId,
          tempDir,
          allowUnsafeExt: true,
          forceRemux: true,
          signal,
        });

        if (finalResult.aborted || signal?.aborted) {
          throw new UserInputError('Download cancelled.', 499);
        }
        if (finalResult.spawnError) {
          throw finalResult.spawnError;
        }
      }
    }

    if (finalResult.code !== 0) {
      const message = friendlyYtdlpError(
        finalResult.stderrLines.join('\n'),
        `Download exited with code ${finalResult.code}.`,
        { unusualExt: fallbackUnusualExt }
      );
      throw new UserInputError(message, 422);
    }

    const resolvedPath = finalResult.finalFilePath ? path.resolve(finalResult.finalFilePath) : null;
    if (!resolvedPath || !isPathInsideDir(resolvedPath, tempDir)) {
      throw new UserInputError(
        fallbackUnusualExt
          ? friendlyYtdlpError('', 'Download finished but output was invalid.', { unusualExt: fallbackUnusualExt })
          : 'Download finished but the output file could not be located.',
        422
      );
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    if (!SAFE_MEDIA_EXTENSIONS.has(ext) || path.basename(resolvedPath).startsWith('.')) {
      throw new UserInputError(
        friendlyYtdlpError('', 'Output file was not a safe media format.', {
          unusualExt: fallbackUnusualExt,
        }),
        422
      );
    }

    const stat = await fsp.stat(resolvedPath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new UserInputError('Downloaded media file was empty.', 422);
    }

    const fileName = path.basename(resolvedPath);
    const mimeType = MIME_BY_EXT[ext] || 'application/octet-stream';

    return {
      filePath: resolvedPath,
      fileName,
      fileSize: stat.size,
      mimeType,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
