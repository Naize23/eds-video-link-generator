import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { ensureYtdlp } from '../scripts/ensure-ytdlp.mjs';
import { ROOT_DIR, clearBinaryCache, getBinaryStatus } from './binaries.mjs';
import { JobManager } from './jobManager.mjs';
import { downloadToTempFile } from './streamDownload.mjs';
import { UserInputError, inspectUrl } from './ytdlp.mjs';

const __filename = fileURLToPath(import.meta.url);
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

function detectCloudMode() {
  return process.env.CLOUD_MODE === '1' || process.env.VERCEL === '1';
}

function buildContentDisposition(fileName) {
  const asciiFallback = fileName
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\;]/g, '_')
    .trim() || 'video.mp4';
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export async function createApp({
  downloadDir,
  dataDir,
  cloudMode = detectCloudMode(),
} = {}) {
  const isCloudMode = Boolean(cloudMode);
  const resolvedDownloadDir = path.resolve(
    downloadDir ||
      process.env.DOWNLOAD_DIR ||
      (isCloudMode ? path.join(os.tmpdir(), 'linkgrab-downloads') : path.join(ROOT_DIR, 'downloads'))
  );
  const resolvedDataDir = path.resolve(
    dataDir ||
      process.env.DATA_DIR ||
      (isCloudMode ? path.join(os.tmpdir(), 'linkgrab-data') : path.join(ROOT_DIR, 'data'))
  );

  const jobManager = new JobManager({
    downloadDir: resolvedDownloadDir,
    dataDir: resolvedDataDir,
  });
  await jobManager.init();

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(PUBLIC_DIR));

  app.get('/api/health', async (_req, res) => {
    try {
      const binaries = await getBinaryStatus();
      res.json({
        ok: true,
        mode: isCloudMode ? 'cloud' : 'local',
        ...binaries,
        downloadDir: isCloudMode ? null : resolvedDownloadDir,
        activeCount: jobManager.getActiveCount(),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/inspect', async (req, res, next) => {
    try {
      const info = await inspectUrl(req.body?.url);
      res.json(info);
    } catch (err) {
      next(err);
    }
  });

  const handleDownloadStream = async (req, res, next) => {
    const params = req.method === 'GET' ? req.query : req.body || {};
    const { url, preset = 'best_mp4', formatId = null } = params;

    const ac = new AbortController();
    const onResClose = () => {
      if (!res.writableEnded) {
        ac.abort();
      }
    };
    res.on('close', onResClose);

    let result = null;
    try {
      result = await downloadToTempFile({
        url,
        preset: preset || 'best_mp4',
        formatId: formatId || null,
        signal: ac.signal,
      });

      if (ac.signal.aborted || res.destroyed) {
        await result.cleanup();
        return;
      }

      res.setHeader('Content-Type', result.mimeType);
      res.setHeader('Content-Disposition', buildContentDisposition(result.fileName));
      res.setHeader('Content-Length', String(result.fileSize));
      res.setHeader('X-File-Name', encodeURIComponent(result.fileName));
      res.setHeader('X-File-Size', String(result.fileSize));
      res.setHeader('Cache-Control', 'no-store');

      const readStream = fs.createReadStream(result.filePath);
      const cleanupOnce = () => {
        result?.cleanup().catch(() => {});
      };

      readStream.on('error', (err) => {
        cleanupOnce();
        if (!res.headersSent) {
          next(err);
        } else {
          res.destroy(err);
        }
      });
      res.once('finish', cleanupOnce);
      res.once('close', cleanupOnce);

      readStream.pipe(res);
    } catch (err) {
      await result?.cleanup().catch(() => {});
      if (ac.signal.aborted && res.destroyed) {
        return;
      }
      if (!res.headersSent) {
        next(err);
      }
    } finally {
      res.off('close', onResClose);
    }
  };

  app.post('/api/download-stream', handleDownloadStream);
  app.get('/api/download-stream', handleDownloadStream);

  app.get('/api/downloads', (_req, res) => {
    res.json({ jobs: jobManager.listJobs() });
  });

  app.post('/api/downloads', (req, res, next) => {
    try {
      const { url, title, thumbnail, extractor, preset, formatId } = req.body || {};
      const job = jobManager.createJob({
        url,
        title,
        thumbnail,
        extractor,
        preset: preset || 'best_mp4',
        formatId: formatId || null,
      });
      res.status(201).json({ job });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/downloads/:id/cancel', (req, res, next) => {
    try {
      const job = jobManager.cancelJob(req.params.id);
      res.json({ job });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/downloads/:id/file', (req, res, next) => {
    try {
      const { filePath, fileName } = jobManager.getDownloadFile(req.params.id);
      res.download(filePath, fileName, { dotfiles: 'allow' }, (err) => {
        if (err && !res.headersSent) {
          next(err);
        }
      });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/downloads/:id', async (req, res, next) => {
    try {
      const deleteFile = req.query.deleteFile === 'true';
      const result = await jobManager.removeJob(req.params.id, { deleteFile });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    jobManager.addSseClient(res);

    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clearInterval(heartbeat);
        jobManager.removeSseClient(res);
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      jobManager.removeSseClient(res);
    });
  });

  app.post('/api/open-folder', (_req, res) => {
    if (isCloudMode) {
      res.status(400).json({ ok: false, error: 'Not available in cloud mode.' });
      return;
    }
    try {
      if (!fs.existsSync(resolvedDownloadDir)) {
        fs.mkdirSync(resolvedDownloadDir, { recursive: true });
      }
      if (process.platform === 'win32') {
        const proc = spawn('explorer.exe', [resolvedDownloadDir], {
          shell: false,
          detached: true,
          stdio: 'ignore',
        });
        proc.unref?.();
      } else if (process.platform === 'darwin') {
        const proc = spawn('open', [resolvedDownloadDir], {
          shell: false,
          detached: true,
          stdio: 'ignore',
        });
        proc.unref?.();
      } else {
        const proc = spawn('xdg-open', [resolvedDownloadDir], {
          shell: false,
          detached: true,
          stdio: 'ignore',
        });
        proc.unref?.();
      }
      res.json({ ok: true, downloadDir: resolvedDownloadDir });
    } catch (err) {
      res.status(500).json({ ok: false, error: `Could not open folder: ${err.message}` });
    }
  });

  app.post('/api/update-ytdlp', async (_req, res) => {
    if (isCloudMode) {
      res.status(400).json({ ok: false, error: 'Not available in cloud mode.' });
      return;
    }
    try {
      await ensureYtdlp({ force: true, logger: { log: () => {} } });
      clearBinaryCache();
      const status = await getBinaryStatus({ refresh: true });
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(500).json({ ok: false, error: `Failed to update yt-dlp: ${err.message}` });
    }
  });

  app.use((err, _req, res, _next) => {
    const statusCode = err instanceof UserInputError ? err.statusCode : 500;
    const message = err?.message || 'Internal server error';
    res.status(statusCode).json({ error: message });
  });

  return { app, jobManager, downloadDir: resolvedDownloadDir, isCloudMode };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const isCloud = detectCloudMode();
  const HOST = process.env.HOST || (isCloud ? '0.0.0.0' : '127.0.0.1');
  const PORT = Number(process.env.PORT) || (isCloud ? 80 : 3456);

  createApp({ cloudMode: isCloud })
    .then(({ app, jobManager, downloadDir, isCloudMode }) => {
      const server = app.listen(PORT, HOST, () => {
        console.log(
          `Ed's Video Link Generator (${isCloudMode ? 'cloud' : 'local'} mode) listening at http://${HOST}:${PORT}`
        );
        if (!isCloudMode) {
          console.log(`Downloads folder: ${downloadDir}`);
        }
      });

      const handleShutdown = () => {
        jobManager.shutdown();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 2000).unref();
      };

      process.on('SIGINT', handleShutdown);
      process.on('SIGTERM', handleShutdown);
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}
