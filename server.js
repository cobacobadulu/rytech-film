const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { chromium } = require('playwright');
const ffmpegPath = require('ffmpeg-static');

// ====== KONFIGURASI ======
const CONFIG = {
  width: 1080,
  height: 1920,
  fps: 30,
  duration: 30,   // detik, persis
  jpegQuality: 95,
};
const PORT = 3000;
const OUT_DIR = path.join(os.tmpdir(), 'w2v-output');
const LAUNCH = { args: ['--no-sandbox', '--disable-dev-shm-usage'] };
fs.mkdirSync(OUT_DIR, { recursive: true });

// ====== JOB ======
let job = { state: 'idle', progress: 0, message: '', id: null };

async function runJob(j) {
  let browser;
  try {
    j.message = 'Membuka halaman motion...'; j.progress = 2;
    browser = await chromium.launch(LAUNCH);
    const context = await browser.newContext({
      viewport: { width: CONFIG.width, height: CONFIG.height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await page.goto(`http://localhost:${PORT}/motion.html?capture=1`, { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction('window.__ready === true', null, { timeout: 60000 });

    const total = CONFIG.fps * CONFIG.duration;
    const outFile = path.join(OUT_DIR, `${j.id}.mp4`);

    const ff = spawn(ffmpegPath, [
      '-y', '-loglevel', 'error',
      '-f', 'image2pipe', '-framerate', String(CONFIG.fps), '-i', 'pipe:0',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '17',
      '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p',
      '-r', String(CONFIG.fps), '-movflags', '+faststart', '-t', String(CONFIG.duration),
      outFile,
    ]);
    let ffErr = '';
    ff.stderr.on('data', (x) => (ffErr += x));
    ff.stdin.on('error', () => {});
    const ffDone = new Promise((res, rej) => {
      ff.on('error', rej);
      ff.on('close', (code) => (code === 0 ? res() : rej(new Error('ffmpeg gagal: ' + ffErr))));
    });
    ffDone.catch(() => {});

    for (let i = 0; i < total; i++) {
      await page.evaluate(
        (t) => {
          window.renderAt(t);
          return new Promise((r) => requestAnimationFrame(() => r()));
        },
        i / CONFIG.fps
      );
      const buf = await page.screenshot({ type: 'jpeg', quality: CONFIG.jpegQuality });
      if (!ff.stdin.write(buf)) {
        await Promise.race([new Promise((r) => ff.stdin.once('drain', r)), ffDone]);
      }
      j.progress = 5 + Math.round((i / total) * 90);
      j.message = `Merekam & encoding frame ${i + 1}/${total}`;
    }
    ff.stdin.end();
    j.message = 'Finalisasi MP4...'; j.progress = 97;
    await ffDone;
    j.progress = 100; j.state = 'done'; j.message = 'Video selesai.';
  } catch (e) {
    j.state = 'error'; j.message = e.message;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

// ====== SERVER ======
const app = express();
app.use(express.static(path.join(__dirname, 'public')));

// Ambil daftar gambar dari website asli (untuk maskot & foto penulis)
const SITE = 'https://trading-ebook.vercel.app/';
app.get('/api/site-images', async (req, res) => {
  try {
    const html = await (await fetch(SITE)).text();
    const out = [];
    for (const m of html.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
      const u = new URL(m[1].replace(/&amp;/g, '&'), SITE).href;
      if (!out.includes(u)) out.push(u);
    }
    res.json(out);
  } catch (e) {
    res.json([]);
  }
});

app.post('/api/generate', (req, res) => {
  if (job.state === 'running') return res.status(409).json({ error: 'Proses masih berjalan.' });
  for (const f of fs.readdirSync(OUT_DIR)) fs.rmSync(path.join(OUT_DIR, f), { force: true });
  job = { state: 'running', progress: 0, message: 'Memulai...', id: Date.now().toString(36) };
  runJob(job);
  res.json({ id: job.id });
});

app.get('/api/status', (req, res) => res.json(job));

app.get('/api/video/:id', (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(400).end();
  const file = path.join(OUT_DIR, `${req.params.id}.mp4`);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Video tidak ditemukan.' });
  if (req.query.download) return res.download(file, 'trading-ebook-motion-30s.mp4');
  res.type('video/mp4').sendFile(file);
});

app.listen(PORT, '0.0.0.0', () => console.log('Generator siap di port ' + PORT));
