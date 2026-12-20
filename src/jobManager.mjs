import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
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

const MAX_CONCURRENT = 2;
const HISTORY_LIMIT = 100;

function isPathInsideDir(targetPath, parentDir) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedParent, resolvedTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export class JobManager {
  constructor({ downloadDir, dataDir }) {
    this.downloadDir = path.resolve(downloadDir);
    this.dataDir = path.resolve(dataDir);
    this.historyFile = path.join(this.dataDir, 'history.json');
    this.jobs = [];
    this.activeControllers = new Map();
    this.sseClients = new Set();
    this.writeChain = Promise.resolve();
    this.initialized = false;
  }

  async init() {
    if (this.initialized) return;
    await fsp.mkdir(this.downloadDir, { recursive: true });
    await fsp.mkdir(this.dataDir, { recursive: true });

    if (fs.existsSync(this.historyFile)) {
      try {
        const raw = await fsp.readFile(this.historyFile, 'utf8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.jobs = parsed.map((job) => {
            const copy = { ...job };
            if (['queued', 'downloading', 'processing'].includes(copy.status)) {
              copy.status = 'failed';
              copy.error = 'Interrupted by server restart';
              copy.speed = null;
              copy.eta = null;
              copy.updatedAt = new Date().toISOString();
            }
            if (copy.status === 'completed') {
              copy.fileExists = Boolean(
                copy.filePath &&
                  isPathInsideDir(copy.filePath, this.downloadDir) &&
                  fs.existsSync(copy.filePath)
              );
            }
            return copy;
          });
        }
      } catch {
        this.jobs = [];
      }
      await this.persist();
    }

    this.initialized = true;
  }

  persist() {
    const payload = JSON.stringify(this.jobs.slice(0, HISTORY_LIMIT), null, 2);
    this.writeChain = this.writeChain
      .then(async () => {
        const tmpFile = `${this.historyFile}.tmp`;
        await fsp.writeFile(tmpFile, payload, 'utf8');
        await fsp.rename(tmpFile, this.historyFile);
      })
      .catch(() => {
        // Ignore persistence errors so runtime keeps working
      });
    return this.writeChain;
  }

  serializeJob(job) {
    return {
      id: job.id,
      url: job.url,
      title: job.title,
      thumbnail: job.thumbnail,
      extractor: job.extractor,
      preset: job.preset,
      formatId: job.formatId,
      status: job.status,
      percent: job.percent,
      speed: job.speed,
      eta: job.eta,
      totalBytes: job.totalBytes,
      fileName: job.fileName,
      fileSize: job.fileSize,
      fileExists: Boolean(job.fileExists),
      error: job.error,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      completedAt: job.completedAt,
    };
  }

  listJobs() {
    return this.jobs.map((j) => this.serializeJob(j));
  }

  getActiveCount() {
    return this.activeControllers.size;
  }

  addSseClient(res) {
    this.sseClients.add(res);
    this.sendSse(res, 'snapshot', this.listJobs());
  }

  removeSseClient(res) {
    this.sseClients.delete(res);
  }

  sendSse(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      this.sseClients.delete(res);
    }
  }

  broadcast(event, data) {
    for (const client of this.sseClients) {
      this.sendSse(client, event, data);
    }
  }

  updateJob(job, patch, { persist = false } = {}) {
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    this.broadcast('job_update', this.serializeJob(job));
    if (persist) {
      this.persist();
    }
  }

  createJob({ url, title, thumbnail, extractor, preset = 'best_mp4', formatId = null }) {
    const safeUrl = validateUrl(url);
    buildFormatArgs(preset, formatId);

    const now = new Date().toISOString();
    const job = {
      id: crypto.randomUUID(),
      url: safeUrl,
      title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 200) : safeUrl,
      thumbnail: typeof thumbnail === 'string' && thumbnail.trim() ? thumbnail.trim() : null,
      extractor: typeof extractor === 'string' && extractor.trim() ? extractor.trim() : null,
      preset: formatId ? 'custom' : preset,
      formatId: formatId ? String(formatId).trim() : null,
      status: 'queued',
      percent: 0,
      speed: null,
      eta: null,
      totalBytes: null,
      filePath: null,
      fileName: null,
      fileSize: null,
      fileExists: false,
      error: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };

    this.jobs.unshift(job);
    if (this.jobs.length > HISTORY_LIMIT) {
      this.jobs.length = HISTORY_LIMIT;
    }

    this.broadcast('job_update', this.serializeJob(job));
    this.persist();
    this.processQueue();

    return this.serializeJob(job);
  }

  processQueue() {
    while (this.activeControllers.size < MAX_CONCURRENT) {
      const nextJob = [...this.jobs].reverse().find((j) => j.status === 'queued');
      if (!nextJob) break;
      this.startJob(nextJob);
    }
  }

  async moveIntoDownloads(srcPath) {
    const baseName = path.basename(srcPath);
    const ext = path.extname(baseName);
    const stem = baseName.slice(0, baseName.length - ext.length);
    let destPath = path.join(this.downloadDir, baseName);
    if (fs.existsSync(destPath)) {
      destPath = path.join(this.downloadDir, `${stem}-${Date.now()}${ext}`);
    }
    try {
      await fsp.rename(srcPath, destPath);
    } catch (err) {
      if (err && err.code === 'EXDEV') {
        await fsp.copyFile(srcPath, destPath);
        await fsp.unlink(srcPath);
      } else {
        throw err;
      }
    }
    return destPath;
  }

  async cleanupStagingDir(stagingDir) {
    if (!stagingDir) return;
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    const stagingRoot = path.join(this.downloadDir, '.staging');
    try {
      const entries = await fsp.readdir(stagingRoot);
      if (entries.length === 0) {
        await fsp.rmdir(stagingRoot);
      }
    } catch {
      // Ignore if missing or non-empty
    }
  }

  async runAttempt(job, controller, { targetDir, allowUnsafeExt, forceRemux }) {
    const stderrLines = [];
    let finalFilePath = null;
    let lastProgressBroadcast = 0;

    let spawnResult;
    try {
      spawnResult = await spawnDownload({
        url: job.url,
        preset: job.preset === 'custom' ? 'best_mp4' : job.preset,
        customFormatId: job.formatId,
        downloadDir: targetDir,
        allowUnsafeExt,
        forceRemux,
        onProgress: (p) => {
          if (controller.cancelled) return;
          const now = Date.now();
          job.percent = p.percent !== null ? p.percent : job.percent;
          job.speed = p.speed;
          job.eta = p.eta;
          job.totalBytes = p.totalBytes || job.totalBytes;
          job.updatedAt = new Date().toISOString();
          if (now - lastProgressBroadcast >= 180 || p.percent === 100) {
            lastProgressBroadcast = now;
            this.broadcast('job_update', this.serializeJob(job));
          }
        },
        onPhase: (phase) => {
          if (controller.cancelled) return;
          this.updateJob(job, { status: phase, speed: null, eta: null });
        },
        onFinalFile: (filepath) => {
          finalFilePath = filepath;
        },
        onLog: (line, streamName) => {
          if (streamName === 'stderr' || line.startsWith('ERROR:')) {
            stderrLines.push(line);
            if (stderrLines.length > 40) stderrLines.shift();
          }
        },
      });
    } catch (err) {
      return {
        code: -1,
        finalFilePath: null,
        stderrLines,
        cancelled: controller.cancelled,
        spawnError: err,
      };
    }

    const { child, cancel, readFinalFile, cleanupManifest } = spawnResult;
    controller.cancelFn = cancel;

    if (controller.cancelled) {
      cancel();
      await cleanupManifest();
      return {
        code: -1,
        finalFilePath: null,
        stderrLines,
        cancelled: true,
        spawnError: null,
      };
    }

    try {
      const outcome = await new Promise((resolve) => {
        let settled = false;
        const done = (result) => {
          if (settled) return;
          settled = true;
          resolve(result);
        };

        child.on('error', (err) => {
          done({
            code: -1,
            stderrLines,
            cancelled: controller.cancelled,
            spawnError: err,
          });
        });

        child.on('close', (code) => {
          done({
            code: code ?? -1,
            stderrLines,
            cancelled: controller.cancelled,
            spawnError: null,
          });
        });
      });

      const manifestFilePath = await readFinalFile();
      return {
        ...outcome,
        finalFilePath: manifestFilePath || finalFilePath,
      };
    } finally {
      await cleanupManifest();
    }
  }

  async startJob(job) {
    const controller = { cancelled: false, cancelFn: null };
    this.activeControllers.set(job.id, controller);

    this.updateJob(
      job,
      { status: 'downloading', percent: 0, speed: null, eta: null, error: null },
      { persist: true }
    );

    let stagingDir = path.join(this.downloadDir, '.staging', job.id);

    try {
      await fsp.mkdir(stagingDir, { recursive: true });

      const first = await this.runAttempt(job, controller, {
        targetDir: stagingDir,
        allowUnsafeExt: false,
        forceRemux: false,
      });

      if (this.activeControllers.get(job.id) !== controller) {
        return;
      }

      if (first.cancelled || controller.cancelled) {
        this.activeControllers.delete(job.id);
        this.updateJob(job, { status: 'cancelled', speed: null, eta: null }, { persist: true });
        this.processQueue();
        return;
      }

      if (first.spawnError) {
        this.activeControllers.delete(job.id);
        this.updateJob(
          job,
          { status: 'failed', error: first.spawnError.message, speed: null, eta: null },
          { persist: true }
        );
        this.processQueue();
        return;
      }

      let finalResult = first;
      const expectedDir = stagingDir;
      let fallbackUnusualExt = null;

      if (first.code !== 0) {
        const firstStderr = first.stderrLines.join('\n');
        const unusualExt = detectUnusualExtensionError(firstStderr);

        if (unusualExt && !DANGEROUS_EXTENSIONS.has(unusualExt) && !controller.cancelled) {
          fallbackUnusualExt = unusualExt;

          this.updateJob(
            job,
            { status: 'downloading', percent: 0, speed: null, eta: null, error: null },
            { persist: false }
          );

          finalResult = await this.runAttempt(job, controller, {
            targetDir: stagingDir,
            allowUnsafeExt: true,
            forceRemux: true,
          });

          if (this.activeControllers.get(job.id) !== controller) {
            return;
          }

          if (finalResult.cancelled || controller.cancelled) {
            this.activeControllers.delete(job.id);
            this.updateJob(job, { status: 'cancelled', speed: null, eta: null }, { persist: true });
            this.processQueue();
            return;
          }

          if (finalResult.spawnError) {
            this.activeControllers.delete(job.id);
            this.updateJob(
              job,
              { status: 'failed', error: finalResult.spawnError.message, speed: null, eta: null },
              { persist: true }
            );
            this.processQueue();
            return;
          }
        }
      }

      this.activeControllers.delete(job.id);

      if (finalResult.code !== 0) {
        const message = friendlyYtdlpError(
          finalResult.stderrLines.join('\n'),
          `Download exited with code ${finalResult.code}.`,
          { unusualExt: fallbackUnusualExt }
        );
        this.updateJob(
          job,
          { status: 'failed', error: message, speed: null, eta: null },
          { persist: true }
        );
        this.processQueue();
        return;
      }

      let resolvedPath = finalResult.finalFilePath ? path.resolve(finalResult.finalFilePath) : null;
      let fileSize = null;
      let fileExists = false;

      if (resolvedPath && isPathInsideDir(resolvedPath, expectedDir)) {
        try {
          const stat = await fsp.stat(resolvedPath);
          fileSize = stat.size;
          fileExists = stat.isFile() && stat.size > 0;
        } catch {
          fileExists = false;
        }
      }

      if (!fileExists) {
        this.updateJob(
          job,
          {
            status: 'failed',
            error: fallbackUnusualExt
              ? friendlyYtdlpError('', 'Download finished but output was invalid.', { unusualExt: fallbackUnusualExt })
              : 'Download finished but the output file could not be located.',
            speed: null,
            eta: null,
          },
          { persist: true }
        );
        this.processQueue();
        return;
      }

      if (stagingDir) {
        const ext = path.extname(resolvedPath).toLowerCase();
        if (!SAFE_MEDIA_EXTENSIONS.has(ext)) {
          this.updateJob(
            job,
            {
              status: 'failed',
              error: friendlyYtdlpError('', 'Output file was not a safe media format.', {
                unusualExt: fallbackUnusualExt,
              }),
              speed: null,
              eta: null,
            },
            { persist: true }
          );
          this.processQueue();
          return;
        }
        resolvedPath = await this.moveIntoDownloads(resolvedPath);
      }

      const now = new Date().toISOString();
      this.updateJob(
        job,
        {
          status: 'completed',
          percent: 100,
          speed: null,
          eta: null,
          filePath: resolvedPath,
          fileName: path.basename(resolvedPath),
          fileSize,
          fileExists: true,
          completedAt: now,
          error: null,
        },
        { persist: true }
      );
      this.processQueue();
    } catch (err) {
      if (this.activeControllers.get(job.id) === controller) {
        this.activeControllers.delete(job.id);
      }
      if (controller.cancelled) {
        this.updateJob(job, { status: 'cancelled', speed: null, eta: null }, { persist: true });
      } else {
        this.updateJob(
          job,
          { status: 'failed', error: err.message, speed: null, eta: null },
          { persist: true }
        );
      }
      this.processQueue();
    } finally {
      await this.cleanupStagingDir(stagingDir);
    }
  }

  cancelJob(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) {
      throw new UserInputError('Download job not found.', 404);
    }

    if (job.status === 'queued') {
      this.updateJob(job, { status: 'cancelled', speed: null, eta: null }, { persist: true });
      return this.serializeJob(job);
    }

    const controller = this.activeControllers.get(jobId);
    if (controller) {
      controller.cancelled = true;
      controller.cancelFn?.();
      this.updateJob(job, { status: 'cancelled', speed: null, eta: null }, { persist: true });
      return this.serializeJob(job);
    }

    return this.serializeJob(job);
  }

  getDownloadFile(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) {
      throw new UserInputError('Download job not found.', 404);
    }
    if (job.status !== 'completed' || !job.filePath) {
      throw new UserInputError('This download is not ready yet.', 409);
    }
    const resolved = path.resolve(job.filePath);
    if (!isPathInsideDir(resolved, this.downloadDir) || path.basename(resolved).startsWith('.')) {
      throw new UserInputError('Invalid file path.', 403);
    }
    if (!fs.existsSync(resolved)) {
      job.fileExists = false;
      this.broadcast('job_update', this.serializeJob(job));
      this.persist();
      throw new UserInputError('File no longer exists on disk.', 404);
    }

    return {
      filePath: resolved,
      fileName: job.fileName || path.basename(resolved),
    };
  }

  async removeJob(jobId, { deleteFile = false } = {}) {
    const idx = this.jobs.findIndex((j) => j.id === jobId);
    if (idx === -1) {
      throw new UserInputError('Download job not found.', 404);
    }

    const job = this.jobs[idx];
    if (this.activeControllers.has(jobId)) {
      const controller = this.activeControllers.get(jobId);
      controller.cancelled = true;
      controller.cancelFn?.();
      this.activeControllers.delete(jobId);
    }

    if (deleteFile && job.filePath && isPathInsideDir(job.filePath, this.downloadDir)) {
      try {
        await fsp.unlink(path.resolve(job.filePath));
      } catch {
        // Ignore if already removed
      }
    }

    this.jobs.splice(idx, 1);
    this.broadcast('job_removed', { id: jobId });
    await this.persist();
    this.processQueue();
    return { removed: true, id: jobId };
  }

  shutdown() {
    for (const controller of this.activeControllers.values()) {
      controller.cancelled = true;
      controller.cancelFn?.();
    }
    this.activeControllers.clear();
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // Ignore
      }
    }
    this.sseClients.clear();
  }
}
