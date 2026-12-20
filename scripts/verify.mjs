import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import ffmpegStaticPath from 'ffmpeg-static';
import { createApp } from '../src/server.mjs';

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegStaticPath, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (c) => {
      stderr += c.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-400)}`));
    });
  });
}

async function waitForServerListen(server) {
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

async function main() {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'linkgrab-verify-'));
  const fixtureDir = path.join(tmpRoot, 'fixture');
  const downloadDir = path.join(tmpRoot, '.dot-parent', 'downloads');
  const dataDir = path.join(tmpRoot, 'data');
  const testVideoPath = path.join(fixtureDir, 'test-video.mp4');

  await fsp.mkdir(fixtureDir, { recursive: true });
  await fsp.mkdir(downloadDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  let mediaServer = null;
  let appServer = null;
  let appJobManager = null;

  try {
    console.log('0. Generating synthetic 2-second test video with ffmpeg-static...');
    assert.ok(typeof ffmpegStaticPath === 'string' && fs.existsSync(ffmpegStaticPath), 'ffmpeg-static binary missing');
    await runFfmpeg([
      '-y',
      '-f', 'lavfi',
      '-i', 'testsrc=duration=2:size=320x240:rate=15',
      '-f', 'lavfi',
      '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-shortest',
      testVideoPath,
    ]);
    const sourceBytes = await fsp.readFile(testVideoPath);
    assert.ok(sourceBytes.length > 1000, 'Synthetic MP4 too small');
    console.log(`   Created ${testVideoPath} (${sourceBytes.length} bytes)`);

    const fakePlayerBytes = Buffer.from('<!doctype html><html><body>Not a video</body></html>');
    const validEmbedHtml = Buffer.from(
      '<!doctype html><html><head><title>Embedded Player Video</title></head><body><video src="/stream.player"></video></body></html>'
    );
    const fakeEmbedHtml = Buffer.from(
      '<!doctype html><html><head><title>Fake Player Page</title></head><body><video src="/fake.player"></video></body></html>'
    );

    mediaServer = http.createServer((req, res) => {
      if (req.url === '/test-video.mp4') {
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': sourceBytes.length,
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        res.end(sourceBytes);
        return;
      }
      if (req.url === '/embed-valid.html') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': validEmbedHtml.length,
        });
        res.end(req.method === 'HEAD' ? undefined : validEmbedHtml);
        return;
      }
      if (req.url === '/stream.player') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': sourceBytes.length,
        });
        res.end(req.method === 'HEAD' ? undefined : sourceBytes);
        return;
      }
      if (req.url === '/embed-fake.html') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': fakeEmbedHtml.length,
        });
        res.end(req.method === 'HEAD' ? undefined : fakeEmbedHtml);
        return;
      }
      if (req.url === '/fake.player') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': fakePlayerBytes.length,
        });
        res.end(req.method === 'HEAD' ? undefined : fakePlayerBytes);
        return;
      }
      if (req.url && req.url.startsWith('/proxy?')) {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': sourceBytes.length,
        });
        res.end(req.method === 'HEAD' ? undefined : sourceBytes);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    mediaServer.listen(0, '127.0.0.1');
    const mediaBaseUrl = await waitForServerListen(mediaServer);
    const testVideoUrl = `${mediaBaseUrl}/test-video.mp4`;

    const { app, jobManager } = await createApp({ downloadDir, dataDir });
    appJobManager = jobManager;
    appServer = app.listen(0, '127.0.0.1');
    const appBaseUrl = await waitForServerListen(appServer);

    console.log('1. Checking GET /api/health...');
    const healthRes = await fetch(`${appBaseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.ytdlp?.available, true, 'yt-dlp should be available');
    assert.equal(health.ffmpeg?.available, true, 'ffmpeg should be available');
    console.log(`   OK (yt-dlp ${health.ytdlp.version}, ffmpeg available)`);

    console.log('2. Checking GET / serves HTML UI...');
    const uiRes = await fetch(`${appBaseUrl}/`);
    assert.equal(uiRes.status, 200);
    const html = await uiRes.text();
    assert.match(html, /Ed's Video Link Generator/);
    assert.match(html, /id="url-input"/);
    console.log('   OK');

    console.log('3. Checking POST /api/inspect rejects invalid URLs...');
    for (const badUrl of ['file:///etc/passwd', 'not-a-url', '']) {
      const badRes = await fetch(`${appBaseUrl}/api/inspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: badUrl }),
      });
      assert.equal(badRes.status, 400, `Expected 400 for "${badUrl}", got ${badRes.status}`);
    }
    console.log('   OK');

    console.log('4. Checking POST /api/inspect on local test video...');
    const inspectRes = await fetch(`${appBaseUrl}/api/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: testVideoUrl }),
    });
    assert.equal(inspectRes.status, 200, `Inspect failed with ${inspectRes.status}: ${await inspectRes.clone().text()}`);
    const info = await inspectRes.json();
    assert.ok(info.title, 'Inspect response missing title');
    assert.ok(Array.isArray(info.presets) && info.presets.length >= 3, 'Inspect response missing presets');
    console.log(`   OK (title="${info.title}", presets=${info.presets.map((p) => p.id).join(', ')})`);

    console.log('5. Checking end-to-end download via POST /api/downloads...');
    const dlRes = await fetch(`${appBaseUrl}/api/downloads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: testVideoUrl,
        title: info.title,
        extractor: info.extractor,
        preset: 'best_mp4',
      }),
    });
    assert.equal(dlRes.status, 201);
    const { job } = await dlRes.json();
    assert.ok(job?.id, 'Download job missing id');

    const deadline = Date.now() + 45000;
    let finalJob = job;
    while (Date.now() < deadline) {
      const listRes = await fetch(`${appBaseUrl}/api/downloads`);
      const listData = await listRes.json();
      const found = listData.jobs.find((j) => j.id === job.id);
      if (found) {
        finalJob = found;
        if (found.status === 'completed' || found.status === 'failed' || found.status === 'cancelled') {
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    assert.equal(finalJob.status, 'completed', `Job did not complete: ${JSON.stringify(finalJob)}`);
    assert.equal(finalJob.fileExists, true);
    assert.ok(finalJob.fileSize > 0);
    assert.equal(finalJob.fileSize, sourceBytes.length, 'Downloaded file size should match source fixture');

    const fileRes = await fetch(`${appBaseUrl}/api/downloads/${encodeURIComponent(job.id)}/file`);
    assert.equal(fileRes.status, 200);
    const downloadedBuf = Buffer.from(await fileRes.arrayBuffer());
    assert.equal(downloadedBuf.equals(sourceBytes), true, 'Downloaded bytes should match source MP4 bytes');
    console.log(`   OK (downloaded ${downloadedBuf.length} bytes, exact match)`);

    const waitForJob = async (jobId, timeoutMs = 45000) => {
      const endAt = Date.now() + timeoutMs;
      while (Date.now() < endAt) {
        const r = await fetch(`${appBaseUrl}/api/downloads`);
        const d = await r.json();
        const found = d.jobs.find((j) => j.id === jobId);
        if (found && ['completed', 'failed', 'cancelled'].includes(found.status)) {
          return found;
        }
        await new Promise((res) => setTimeout(res, 300));
      }
      throw new Error(`Timed out waiting for job ${jobId}`);
    };

    console.log('6. Checking HTML5 <video src="/stream.player"> serving real MP4 bytes...');
    const validEmbedDlRes = await fetch(`${appBaseUrl}/api/downloads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `${mediaBaseUrl}/embed-valid.html`,
        title: 'Embedded Player Video',
        preset: 'best_mp4',
      }),
    });
    assert.equal(validEmbedDlRes.status, 201);
    const { job: validEmbedJob } = await validEmbedDlRes.json();
    const validEmbedFinal = await waitForJob(validEmbedJob.id);
    assert.equal(
      validEmbedFinal.status,
      'completed',
      `Valid .player embed failed: ${JSON.stringify(validEmbedFinal)}`
    );
    assert.equal(validEmbedFinal.fileExists, true);
    assert.ok(
      validEmbedFinal.fileName.toLowerCase().endsWith('.mp4'),
      `Expected .mp4 output, got ${validEmbedFinal.fileName}`
    );
    assert.ok(validEmbedFinal.fileSize > 0);
    const filesAfterCheck6 = await fsp.readdir(downloadDir);
    assert.equal(
      filesAfterCheck6.some((f) => f.toLowerCase().endsWith('.player')),
      false,
      `No .player file should exist in downloads dir: ${filesAfterCheck6.join(', ')}`
    );
    console.log(`   OK (remuxed safely to "${validEmbedFinal.fileName}", ${validEmbedFinal.fileSize} bytes)`);

    console.log('7. Checking HTML5 <video src="/fake.player"> serving HTML text...');
    const fakeEmbedDlRes = await fetch(`${appBaseUrl}/api/downloads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `${mediaBaseUrl}/embed-fake.html`,
        title: 'Fake Player Page',
        preset: 'best_mp4',
      }),
    });
    assert.equal(fakeEmbedDlRes.status, 201);
    const { job: fakeEmbedJob } = await fakeEmbedDlRes.json();
    const fakeEmbedFinal = await waitForJob(fakeEmbedJob.id);
    assert.equal(
      fakeEmbedFinal.status,
      'failed',
      `Expected fake .player embed to fail, got: ${JSON.stringify(fakeEmbedFinal)}`
    );
    assert.ok(
      fakeEmbedFinal.error && !fakeEmbedFinal.error.includes('github.com/yt-dlp'),
      `Expected friendly error message without github issue link, got: ${fakeEmbedFinal.error}`
    );
    const filesAfterCheck7 = await fsp.readdir(downloadDir);
    assert.equal(
      filesAfterCheck7.some((f) => f.toLowerCase().endsWith('.player')),
      false,
      `No .player file should remain in downloads dir: ${filesAfterCheck7.join(', ')}`
    );
    assert.equal(
      filesAfterCheck7.includes('.staging'),
      false,
      `No .staging folder should remain in downloads dir: ${filesAfterCheck7.join(', ')}`
    );
    console.log(`   OK (cleanly rejected with: "${fakeEmbedFinal.error}")`);

    console.log('8. Checking long query-string proxy URL with non-ASCII sanitized filename...');
    const proxyUrl = `${mediaBaseUrl}/proxy?url=https%3A%2F%2Fexample.com%2Fembed%2Fframek.php%3Fid%3DDdknlqU3%26name%3Dsegment_000.fake&referer=https%3A%2F%2Fexample.com%2Fembed%2Fplayer.php%3Fid%3DDdknlqU3`;
    const proxyDlRes = await fetch(`${appBaseUrl}/api/downloads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: proxyUrl,
        preset: 'best_mp4',
      }),
    });
    assert.equal(proxyDlRes.status, 201);
    const { job: proxyJob } = await proxyDlRes.json();
    const proxyFinal = await waitForJob(proxyJob.id);
    assert.equal(
      proxyFinal.status,
      'completed',
      `Long query proxy URL failed: ${JSON.stringify(proxyFinal)}`
    );
    assert.equal(proxyFinal.fileExists, true);
    assert.ok(
      proxyFinal.fileName.toLowerCase().endsWith('.mp4'),
      `Expected .mp4 output (not .unknown_video), got ${proxyFinal.fileName}`
    );
    assert.ok(
      proxyFinal.fileName.length < 150,
      `Expected capped filename length < 150, got ${proxyFinal.fileName.length}: ${proxyFinal.fileName}`
    );
    const proxyFileRes = await fetch(`${appBaseUrl}/api/downloads/${encodeURIComponent(proxyJob.id)}/file`);
    assert.equal(proxyFileRes.status, 200);
    const proxyBuf = Buffer.from(await proxyFileRes.arrayBuffer());
    assert.ok(proxyBuf.length > 1000, 'Downloaded proxy MP4 too small');
    assert.equal(
      proxyBuf.subarray(4, 8).toString('ascii'),
      'ftyp',
      'Downloaded proxy file should have valid MP4 ftyp header'
    );
    await runFfmpeg(['-v', 'error', '-i', path.join(downloadDir, proxyFinal.fileName), '-f', 'null', '-']);
    console.log(`   OK (saved as "${proxyFinal.fileName}", len=${proxyFinal.fileName.length}, ${proxyBuf.length} bytes, valid MP4 decode)`);

    console.log('9. Checking Cloud / Vercel stateless streaming mode...');
    const { app: cloudApp, jobManager: cloudJobManager } = await createApp({ cloudMode: true });
    const cloudServer = cloudApp.listen(0, '127.0.0.1');
    const cloudBaseUrl = await waitForServerListen(cloudServer);
    try {
      const cHealthRes = await fetch(`${cloudBaseUrl}/api/health`);
      assert.equal(cHealthRes.status, 200);
      const cHealth = await cHealthRes.json();
      assert.equal(cHealth.mode, 'cloud');
      assert.equal(cHealth.downloadDir, null);

      const cOpenRes = await fetch(`${cloudBaseUrl}/api/open-folder`, { method: 'POST' });
      assert.equal(cOpenRes.status, 400);

      const cStreamRes = await fetch(`${cloudBaseUrl}/api/download-stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: testVideoUrl, preset: 'best_mp4' }),
      });
      assert.equal(cStreamRes.status, 200);
      assert.match(cStreamRes.headers.get('content-disposition') || '', /attachment/);
      const cFileName = decodeURIComponent(cStreamRes.headers.get('x-file-name') || '');
      assert.ok(cFileName.toLowerCase().endsWith('.mp4'), `Expected .mp4 X-File-Name, got ${cFileName}`);
      const cBuf = Buffer.from(await cStreamRes.arrayBuffer());
      assert.ok(cBuf.length > 1000, 'Cloud streamed MP4 too small');
      assert.equal(cBuf.subarray(4, 8).toString('ascii'), 'ftyp', 'Cloud streamed file should have MP4 ftyp header');

      const cValidEmbedRes = await fetch(`${cloudBaseUrl}/api/download-stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${mediaBaseUrl}/embed-valid.html`, preset: 'best_mp4' }),
      });
      assert.equal(cValidEmbedRes.status, 200);
      const cValidName = decodeURIComponent(cValidEmbedRes.headers.get('x-file-name') || '');
      assert.ok(cValidName.toLowerCase().endsWith('.mp4'), `Expected remuxed .mp4, got ${cValidName}`);
      const cValidBuf = Buffer.from(await cValidEmbedRes.arrayBuffer());
      assert.equal(cValidBuf.subarray(4, 8).toString('ascii'), 'ftyp');

      const cFakeEmbedRes = await fetch(`${cloudBaseUrl}/api/download-stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${mediaBaseUrl}/embed-fake.html`, preset: 'best_mp4' }),
      });
      assert.equal(cFakeEmbedRes.status, 422);
      const cFakeErr = await cFakeEmbedRes.json();
      assert.ok(
        cFakeErr.error && !cFakeErr.error.includes('github.com/yt-dlp'),
        `Unexpected cloud fake embed error: ${cFakeErr.error}`
      );
      console.log(`   OK (streamed "${cFileName}", remuxed "${cValidName}", rejected fake embed with 422)`);
    } finally {
      cloudJobManager.shutdown();
      await new Promise((r) => cloudServer.close(r));
    }

    console.log('\nALL VERIFICATION CHECKS PASSED');
  } finally {
    appJobManager?.shutdown();
    if (appServer) await new Promise((r) => appServer.close(r));
    if (mediaServer) await new Promise((r) => mediaServer.close(r));
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('\nVERIFICATION FAILED:', err);
  process.exit(1);
});
