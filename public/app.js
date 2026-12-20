const els = {
  statusYtdlp: document.getElementById('status-ytdlp'),
  statusFfmpeg: document.getElementById('status-ffmpeg'),
  btnOpenFolder: document.getElementById('btn-open-folder'),
  btnUpdateYtdlp: document.getElementById('btn-update-ytdlp'),
  inspectForm: document.getElementById('inspect-form'),
  urlInput: document.getElementById('url-input'),
  btnPaste: document.getElementById('btn-paste'),
  btnClear: document.getElementById('btn-clear'),
  btnFetch: document.getElementById('btn-fetch'),
  btnQuick: document.getElementById('btn-quick'),
  previewSection: document.getElementById('preview-section'),
  previewThumb: document.getElementById('preview-thumb'),
  previewThumbFallback: document.getElementById('preview-thumb-fallback'),
  previewDuration: document.getElementById('preview-duration'),
  previewSite: document.getElementById('preview-site'),
  previewUploader: document.getElementById('preview-uploader'),
  previewTitle: document.getElementById('preview-title'),
  presetList: document.getElementById('preset-list'),
  formatSelect: document.getElementById('format-select'),
  btnStartDownload: document.getElementById('btn-start-download'),
  selectedPresetDesc: document.getElementById('selected-preset-desc'),
  jobsCount: document.getElementById('jobs-count'),
  sseIndicator: document.getElementById('sse-indicator'),
  jobsEmpty: document.getElementById('jobs-empty'),
  jobsList: document.getElementById('jobs-list'),
  footerSaveLabel: document.getElementById('footer-save-label'),
  downloadDirLabel: document.getElementById('download-dir-label'),
  toastContainer: document.getElementById('toast-container'),
};

let appMode = 'local';
let currentInspection = null;
let selectedPresetId = 'best_mp4';
let jobsMap = new Map();
const cloudControllers = new Map();
const cloudBlobUrls = new Map();
let sseSource = null;

function showToast(message, type = 'info') {
  const div = document.createElement('div');
  div.className = `toast ${type === 'error' ? 'toast-error' : type === 'success' ? 'toast-success' : ''}`;
  div.textContent = message;
  els.toastContainer.appendChild(div);
  setTimeout(() => {
    div.remove();
  }, type === 'error' ? 5500 : 3200);
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(val >= 100 || idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function updateClearButton() {
  els.btnClear.classList.toggle('hidden', !els.urlInput.value.trim());
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    throw new Error(data?.error || `Request failed (${res.status})`);
  }
  return data;
}

function renderHealth(data) {
  appMode = data.mode === 'cloud' ? 'cloud' : 'local';

  if (data.ytdlp?.available) {
    els.statusYtdlp.className = 'pill pill-ok';
    els.statusYtdlp.textContent = `yt-dlp: ${data.ytdlp.version || 'ready'}`;
  } else {
    els.statusYtdlp.className = 'pill pill-err';
    els.statusYtdlp.textContent = 'yt-dlp: missing';
  }

  if (data.ffmpeg?.available) {
    els.statusFfmpeg.className = 'pill pill-ok';
    els.statusFfmpeg.textContent = 'FFmpeg: ready';
  } else {
    els.statusFfmpeg.className = 'pill pill-err';
    els.statusFfmpeg.textContent = 'FFmpeg: missing';
  }

  if (appMode === 'cloud') {
    els.btnOpenFolder.classList.add('hidden');
    els.btnUpdateYtdlp.classList.add('hidden');
    els.sseIndicator.classList.add('connected');
    els.sseIndicator.textContent = 'Cloud Streaming';
    if (els.footerSaveLabel) {
      els.footerSaveLabel.textContent = 'Cloud streaming mode — files download directly to your browser';
    }
    els.downloadDirLabel.classList.add('hidden');
  } else {
    els.btnOpenFolder.classList.remove('hidden');
    els.btnUpdateYtdlp.classList.remove('hidden');
    if (els.footerSaveLabel) {
      els.footerSaveLabel.textContent = 'Saved to:';
    }
    els.downloadDirLabel.classList.remove('hidden');
    if (data.downloadDir) {
      els.downloadDirLabel.textContent = data.downloadDir;
    }
  }
}

async function loadHealth() {
  try {
    const data = await apiJson('/api/health');
    renderHealth(data);
    return data;
  } catch (err) {
    els.statusYtdlp.className = 'pill pill-err';
    els.statusYtdlp.textContent = 'yt-dlp: offline';
    showToast(`Failed to check engine status: ${err.message}`, 'error');
    return null;
  }
}

function updateSelectedPresetUi() {
  if (!currentInspection) return;
  const customFormatId = els.formatSelect.value;
  for (const btn of els.presetList.querySelectorAll('.preset-btn')) {
    btn.classList.toggle('active', !customFormatId && btn.dataset.presetId === selectedPresetId);
  }
  if (customFormatId) {
    els.selectedPresetDesc.textContent = `Custom format ID: ${customFormatId}`;
    return;
  }
  const active = currentInspection.presets.find((p) => p.id === selectedPresetId);
  els.selectedPresetDesc.textContent = active ? active.description : '';
}

function renderInspection(info) {
  currentInspection = info;
  selectedPresetId = info.presets[0]?.id || 'best_mp4';

  els.previewTitle.textContent = info.title || 'Untitled Video';
  els.previewSite.textContent = info.extractor || 'Generic';
  els.previewUploader.textContent = info.uploader || '';

  const dur = formatDuration(info.duration);
  if (dur) {
    els.previewDuration.textContent = dur;
    els.previewDuration.classList.remove('hidden');
  } else {
    els.previewDuration.classList.add('hidden');
  }

  if (info.thumbnail) {
    els.previewThumb.src = info.thumbnail;
    els.previewThumb.classList.remove('hidden');
    els.previewThumbFallback.classList.add('hidden');
    els.previewThumb.onerror = () => {
      els.previewThumb.classList.add('hidden');
      els.previewThumbFallback.classList.remove('hidden');
    };
  } else {
    els.previewThumb.removeAttribute('src');
    els.previewThumb.classList.add('hidden');
    els.previewThumbFallback.classList.remove('hidden');
  }

  els.presetList.innerHTML = '';
  for (const preset of info.presets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'preset-btn';
    btn.dataset.presetId = preset.id;
    btn.textContent = preset.label;
    btn.addEventListener('click', () => {
      selectedPresetId = preset.id;
      els.formatSelect.value = '';
      updateSelectedPresetUi();
    });
    els.presetList.appendChild(btn);
  }

  els.formatSelect.innerHTML = '';
  const defaultOpt = document.createElement('option');
  defaultOpt.value = '';
  defaultOpt.textContent = 'Use selected preset above';
  els.formatSelect.appendChild(defaultOpt);

  for (const f of info.formats || []) {
    const opt = document.createElement('option');
    opt.value = f.id;
    const parts = [
      `[${f.id}]`,
      f.ext.toUpperCase(),
      f.resolution,
      f.fps ? `${f.fps}fps` : null,
      f.filesize ? formatBytes(f.filesize) : null,
      f.formatNote || null,
    ].filter(Boolean);
    opt.textContent = parts.join(' · ');
    els.formatSelect.appendChild(opt);
  }

  updateSelectedPresetUi();
  els.previewSection.classList.remove('hidden');
}

function getSortedJobs() {
  return [...jobsMap.values()].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}

function formatPresetLabel(job) {
  if (job.formatId) return `Format ${job.formatId}`;
  switch (job.preset) {
    case 'best_mp4': return 'Best MP4';
    case '1080p': return '1080p MP4';
    case '720p': return '720p MP4';
    case '480p': return '480p MP4';
    case 'audio_mp3': return 'Audio MP3';
    case 'audio_m4a': return 'Audio M4A';
    default: return job.preset || 'Video';
  }
}

function createJobElement(job) {
  const item = document.createElement('article');
  item.className = 'job-item';
  item.dataset.jobId = job.id;

  const top = document.createElement('div');
  top.className = 'job-top';

  const info = document.createElement('div');
  info.className = 'job-info';

  const title = document.createElement('div');
  title.className = 'job-title';
  title.textContent = job.title || job.url;

  const sub = document.createElement('div');
  sub.className = 'job-sub';
  const presetSpan = document.createElement('span');
  presetSpan.textContent = formatPresetLabel(job);
  sub.appendChild(presetSpan);

  if (job.extractor) {
    const extSpan = document.createElement('span');
    extSpan.textContent = job.extractor;
    sub.appendChild(extSpan);
  }
  if (job.fileSize) {
    const sizeSpan = document.createElement('span');
    sizeSpan.textContent = formatBytes(job.fileSize);
    sub.appendChild(sizeSpan);
  }

  info.appendChild(title);
  info.appendChild(sub);

  const actions = document.createElement('div');
  actions.className = 'job-actions';

  const badge = document.createElement('span');
  badge.className = `status-badge status-${job.status}`;
  badge.textContent = job.status;
  actions.appendChild(badge);

  if (['queued', 'downloading', 'processing'].includes(job.status)) {
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-danger btn-sm';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => handleCancelJob(job.id));
    actions.appendChild(cancelBtn);
  } else {
    if (job.status === 'completed' && job.fileExists) {
      const saveLink = document.createElement('a');
      saveLink.className = 'btn btn-primary btn-sm';
      saveLink.href = job.blobUrl || `/api/downloads/${encodeURIComponent(job.id)}/file`;
      saveLink.textContent = 'Save File';
      saveLink.setAttribute('download', job.fileName || 'video');
      actions.appendChild(saveLink);
    }

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn btn-secondary btn-sm';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', () => handleRemoveJob(job.id));
    actions.appendChild(removeBtn);
  }

  top.appendChild(info);
  top.appendChild(actions);
  item.appendChild(top);

  if (['queued', 'downloading', 'processing', 'completed'].includes(job.status)) {
    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = `progress-fill ${job.status}`;
    if (job.status === 'processing') {
      fill.style.width = '100%';
    } else if (job.status === 'completed') {
      fill.style.width = '100%';
    } else {
      fill.style.width = `${Math.max(0, Math.min(100, Number(job.percent) || 0))}%`;
    }
    track.appendChild(fill);
    item.appendChild(track);

    const stats = document.createElement('div');
    stats.className = 'job-meta-stats';

    const leftStat = document.createElement('span');
    if (job.status === 'queued') leftStat.textContent = 'Waiting in queue...';
    else if (job.status === 'processing') leftStat.textContent = 'Merging / converting with FFmpeg...';
    else if (job.status === 'completed') leftStat.textContent = job.fileName || 'Completed';
    else leftStat.textContent = `${(Number(job.percent) || 0).toFixed(1)}%`;

    const rightStat = document.createElement('span');
    const detailParts = [];
    if (job.speed) detailParts.push(job.speed);
    if (job.eta) detailParts.push(`ETA ${job.eta}`);
    if (job.totalBytes && job.status === 'downloading') detailParts.push(job.totalBytes);
    rightStat.textContent = detailParts.join(' · ');

    stats.appendChild(leftStat);
    stats.appendChild(rightStat);
    item.appendChild(stats);
  }

  if (job.error) {
    const errP = document.createElement('p');
    errP.className = 'job-error';
    errP.textContent = job.error;
    item.appendChild(errP);
  }

  return item;
}

function renderJobs() {
  const jobs = getSortedJobs();
  els.jobsCount.textContent = String(jobs.length);
  els.jobsEmpty.classList.toggle('hidden', jobs.length > 0);
  els.jobsList.innerHTML = '';
  for (const job of jobs) {
    els.jobsList.appendChild(createJobElement(job));
  }
}

function connectSse() {
  if (sseSource) {
    sseSource.close();
  }
  sseSource = new EventSource('/api/events');

  sseSource.addEventListener('open', () => {
    els.sseIndicator.classList.add('connected');
    els.sseIndicator.textContent = 'Live';
  });

  sseSource.addEventListener('error', () => {
    els.sseIndicator.classList.remove('connected');
    els.sseIndicator.textContent = 'Reconnecting...';
  });

  sseSource.addEventListener('snapshot', (evt) => {
    try {
      const list = JSON.parse(evt.data);
      jobsMap = new Map(list.map((j) => [j.id, j]));
      renderJobs();
    } catch {
      // Ignore malformed payload
    }
  });

  sseSource.addEventListener('job_update', (evt) => {
    try {
      const job = JSON.parse(evt.data);
      jobsMap.set(job.id, job);
      renderJobs();
    } catch {
      // Ignore
    }
  });

  sseSource.addEventListener('job_removed', (evt) => {
    try {
      const { id } = JSON.parse(evt.data);
      jobsMap.delete(id);
      renderJobs();
    } catch {
      // Ignore
    }
  });
}

async function handleInspect(evt) {
  evt.preventDefault();
  const url = els.urlInput.value.trim();
  if (!url) {
    showToast('Please enter a video URL first.', 'error');
    els.urlInput.focus();
    return;
  }

  els.btnFetch.disabled = true;
  els.btnQuick.disabled = true;
  els.btnFetch.textContent = 'Fetching...';

  try {
    const info = await apiJson('/api/inspect', {
      method: 'POST',
      body: JSON.stringify({ url }),
    });
    renderInspection(info);
    showToast('Video details loaded.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    els.btnFetch.disabled = false;
    els.btnQuick.disabled = false;
    els.btnFetch.textContent = 'Fetch Info';
  }
}

async function startCloudStreamDownload({ url, title, extractor, preset = 'best_mp4', formatId = null }) {
  const id = (crypto.randomUUID && crypto.randomUUID()) || `cloud-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const now = new Date().toISOString();
  const job = {
    id,
    url,
    title: title || url,
    extractor: extractor || null,
    preset: formatId ? 'custom' : preset,
    formatId: formatId || null,
    status: 'processing',
    percent: 0,
    speed: null,
    eta: null,
    totalBytes: null,
    fileName: null,
    fileSize: null,
    fileExists: false,
    blobUrl: null,
    error: null,
    createdAt: now,
    updatedAt: now,
  };

  const controller = new AbortController();
  cloudControllers.set(id, controller);
  jobsMap.set(id, job);
  renderJobs();
  showToast('Preparing cloud stream download...', 'info');

  try {
    const res = await fetch('/api/download-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, preset, formatId }),
      signal: controller.signal,
    });

    if (!res.ok) {
      let message = `Request failed (${res.status})`;
      try {
        const errData = await res.json();
        if (errData?.error) message = errData.error;
      } catch {
        // Ignore JSON parse failure
      }
      throw new Error(message);
    }

    const encodedName = res.headers.get('X-File-Name');
    const fileName = encodedName ? decodeURIComponent(encodedName) : 'video.mp4';
    const expectedSize = Number(res.headers.get('X-File-Size') || res.headers.get('Content-Length')) || 0;
    const contentType = res.headers.get('Content-Type') || 'application/octet-stream';

    job.status = 'downloading';
    job.fileName = fileName;
    job.totalBytes = expectedSize > 0 ? formatBytes(expectedSize) : null;
    job.percent = 0;
    renderJobs();

    const chunks = [];
    let received = 0;
    let lastRender = 0;

    if (res.body && res.body.getReader) {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          if (expectedSize > 0) {
            job.percent = Math.min(100, (received / expectedSize) * 100);
          }
          const t = Date.now();
          if (t - lastRender >= 150) {
            lastRender = t;
            job.fileSize = received;
            renderJobs();
          }
        }
      }
    } else {
      const buf = await res.arrayBuffer();
      chunks.push(new Uint8Array(buf));
      received = buf.byteLength;
    }

    const blob = new Blob(chunks, { type: contentType });
    const blobUrl = URL.createObjectURL(blob);
    cloudBlobUrls.set(id, blobUrl);

    job.status = 'completed';
    job.percent = 100;
    job.fileSize = received || blob.size;
    job.fileExists = true;
    job.blobUrl = blobUrl;
    job.updatedAt = new Date().toISOString();
    renderJobs();

    const autoLink = document.createElement('a');
    autoLink.href = blobUrl;
    autoLink.download = fileName;
    document.body.appendChild(autoLink);
    autoLink.click();
    autoLink.remove();

    showToast(`Downloaded ${fileName}.`, 'success');
  } catch (err) {
    if (controller.signal.aborted) {
      job.status = 'cancelled';
      job.error = null;
      showToast('Download cancelled.');
    } else {
      job.status = 'failed';
      job.error = err.message || 'Cloud download failed.';
      showToast(job.error, 'error');
    }
    job.updatedAt = new Date().toISOString();
    renderJobs();
  } finally {
    cloudControllers.delete(id);
  }
}

async function handleQuickDownload() {
  const url = els.urlInput.value.trim();
  if (!url) {
    showToast('Please enter a video URL first.', 'error');
    els.urlInput.focus();
    return;
  }

  if (appMode === 'cloud') {
    await startCloudStreamDownload({ url, preset: 'best_mp4' });
    return;
  }

  els.btnQuick.disabled = true;
  try {
    const data = await apiJson('/api/downloads', {
      method: 'POST',
      body: JSON.stringify({ url, preset: 'best_mp4' }),
    });
    jobsMap.set(data.job.id, data.job);
    renderJobs();
    showToast('Queued Best MP4 download.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    els.btnQuick.disabled = false;
  }
}

async function handleStartSelectedDownload() {
  if (!currentInspection) return;
  const formatId = els.formatSelect.value || null;

  if (appMode === 'cloud') {
    await startCloudStreamDownload({
      url: currentInspection.url,
      title: currentInspection.title,
      extractor: currentInspection.extractor,
      preset: selectedPresetId,
      formatId,
    });
    return;
  }

  els.btnStartDownload.disabled = true;
  try {
    const data = await apiJson('/api/downloads', {
      method: 'POST',
      body: JSON.stringify({
        url: currentInspection.url,
        title: currentInspection.title,
        thumbnail: currentInspection.thumbnail,
        extractor: currentInspection.extractor,
        preset: selectedPresetId,
        formatId,
      }),
    });
    jobsMap.set(data.job.id, data.job);
    renderJobs();
    showToast('Download added to queue.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    els.btnStartDownload.disabled = false;
  }
}

async function handleCancelJob(id) {
  if (appMode === 'cloud') {
    const ctrl = cloudControllers.get(id);
    if (ctrl) {
      ctrl.abort();
    }
    return;
  }

  try {
    const data = await apiJson(`/api/downloads/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    });
    jobsMap.set(data.job.id, data.job);
    renderJobs();
    showToast('Download cancelled.');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleRemoveJob(id) {
  if (appMode === 'cloud') {
    const blobUrl = cloudBlobUrls.get(id);
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
      cloudBlobUrls.delete(id);
    }
    jobsMap.delete(id);
    renderJobs();
    return;
  }

  try {
    await apiJson(`/api/downloads/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    jobsMap.delete(id);
    renderJobs();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

els.urlInput.addEventListener('input', updateClearButton);

els.btnPaste.addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      els.urlInput.value = text.trim();
      updateClearButton();
      els.urlInput.focus();
    }
  } catch {
    showToast('Clipboard access was denied. Press Ctrl+V to paste.', 'error');
  }
});

els.btnClear.addEventListener('click', () => {
  els.urlInput.value = '';
  updateClearButton();
  els.urlInput.focus();
});

els.inspectForm.addEventListener('submit', handleInspect);
els.btnQuick.addEventListener('click', handleQuickDownload);
els.btnStartDownload.addEventListener('click', handleStartSelectedDownload);
els.formatSelect.addEventListener('change', updateSelectedPresetUi);

els.btnOpenFolder.addEventListener('click', async () => {
  try {
    await apiJson('/api/open-folder', { method: 'POST' });
  } catch (err) {
    showToast(err.message, 'error');
  }
});

els.btnUpdateYtdlp.addEventListener('click', async () => {
  els.btnUpdateYtdlp.disabled = true;
  const origText = els.btnUpdateYtdlp.textContent.trim();
  els.btnUpdateYtdlp.textContent = 'Updating...';
  try {
    const data = await apiJson('/api/update-ytdlp', { method: 'POST' });
    renderHealth(data);
    showToast(`yt-dlp updated to ${data.ytdlp?.version || 'latest'}.`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    els.btnUpdateYtdlp.disabled = false;
    els.btnUpdateYtdlp.textContent = origText;
  }
});

updateClearButton();
loadHealth().then((health) => {
  if (!health || health.mode !== 'cloud') {
    connectSse();
  }
});
