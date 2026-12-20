# Ed's Video Link Generator (`eds-video-link-generator`)

A web-based video and audio downloader powered by **Node.js + Express + Vanilla ES Modules + `yt-dlp` + FFmpeg**. Runs both **locally on Windows** (with queue, SSE progress, and local folder history) and **statelessly on Vercel** via `Dockerfile.vercel` (direct browser streaming).

## Features

- Paste any supported public page URL or direct video/HLS (`.m3u8`) link (`yt-dlp` supports 1,000+ sites)
- Inspect title, uploader, duration, thumbnail, and available formats before downloading
- One-click presets (**Best MP4**, **1080p**, **720p**, **480p**, **Audio MP3**, **Audio M4A**) plus an advanced raw format selector
- Automatic safe FFmpeg remuxing for unusual embedded extensions (like `.player`) and `.unknown_video` streams
- Dual runtime modes:
  - **Local mode:** concurrent download queue (2 active jobs), live SSE progress, persistent `data/history.json`, **Open Folder**, and **Update yt-dlp**
  - **Cloud mode (`CLOUD_MODE=1` / Vercel):** stateless streaming directly to the browser via `/api/download-stream` (bypasses Vercel's 4.5 MB buffered body limit)

---

## Deploy to Vercel via GitHub

This repo includes a `Dockerfile.vercel` that installs **Node.js 24**, **Linux `yt-dlp`**, **FFmpeg**, and **Python 3** automatically and runs in stateless cloud streaming mode (`CLOUD_MODE=1`, `HOST=0.0.0.0`, `PORT=80`).

### 1. Push to GitHub
Create an empty repository named **`eds-video-link-generator`** on GitHub, then run:

```powershell
cd "C:\Users\Allyeah\.gemini\antigravity\scratch\video-downloader"
git remote add origin https://github.com/<YOUR-USERNAME>/eds-video-link-generator.git
git push -u origin main
```

### 2. Import into Vercel
1. Go to [https://vercel.com/new](https://vercel.com/new) and select your **`eds-video-link-generator`** GitHub repository.
2. Confirm the **Project Name** is `eds-video-link-generator` (Vercel will automatically detect `Dockerfile.vercel`).
3. Click **Deploy**.

### Cloud / Hobby Plan Limits
- **Max request duration:** 300 seconds (5 minutes) on Vercel Hobby.
- **Stateless containers:** Files are stored only temporarily in `/tmp` while streaming to your browser and deleted immediately afterward.
- **Cloud IP rate limits:** Direct `.mp4` / `.m3u8` links work reliably; some large platforms bot-check datacenter IP ranges more aggressively than residential connections.

---

## Local Setup & Usage (Windows)

```powershell
# 1. Install Node dependencies (Express + ffmpeg-static)
npm install

# 2. Download the standalone yt-dlp binary into ./bin/
npm run setup

# 3. Start the local server
npm start
```

Then open **http://127.0.0.1:3456** in your browser.

### Verification Test

Runs 9 end-to-end checks (local mode + `.player` embeds + long query-string URLs + dot-parent path handling + cloud streaming mode):

```powershell
npm run verify
```

---

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `CLOUD_MODE` | `0` (`1` in Docker) | Enables stateless browser streaming mode |
| `HOST` | `127.0.0.1` (`0.0.0.0` in cloud) | Bind address |
| `PORT` | `3456` (`80` in cloud) | HTTP port |
| `DOWNLOAD_DIR` | `./downloads` | Directory where local downloads are saved |
| `DATA_DIR` | `./data` | Directory where local `history.json` is stored |
| `YTDLP_PATH` | auto-resolved | Optional explicit path to `yt-dlp` binary |
| `FFMPEG_PATH` | auto-resolved | Optional explicit path to `ffmpeg` binary |

## Important Notes

- Only publicly accessible, non-DRM media streams are supported. DRM-protected platforms (Widevine, FairPlay, PlayReady) are not supported.
- Ensure your usage complies with applicable copyright laws and each website's Terms of Service.
