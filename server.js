const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { chromium } = require('playwright');
const ffmpegPath = require('ffmpeg-static');

// ====== KONFIGURASI ======
const CONFIG = {
  url: 'https://trading-ebook.vercel.app/',
  cssWidth: 360,   // 360 x 3 = 1080
  cssHeight: 640,  // 640 x 3 = 1920  (rasio 9:16 persis)
  scale: 3,
  fps: 30,
  duration: 30,    // detik, persis
  holdStart: 2,    // detik diam di bagian atas
  holdEnd: 2,      // detik diam di bagian bawah
  jpegQuality: 92,
};
const PORT = 3000;
const OUT_DIR = path.join(os.tmpdir(), 'w2v-output');
const LAUNCH = { args: ['--no-sandbox', '--disable-dev-shm-usage'] };
fs.mkdirSync(OUT_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openPage(browser) {
  const context = await browser.newContext({
    viewport: { width: CONFIG.cssWidth, height: CONFIG.cssHeight },
    deviceScaleFactor: CONFIG.scale,
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  await page.goto(CONFIG.url, { waitUntil: 'load', timeout: 60000 });
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await page.addStyleTag({ content: 'html{scroll-behavior:auto !important}' });
  await page.evaluate(() => (document.fonts ? document.fonts.ready : null));
  return page;
}

// Scroll sekali sampai bawah agar gambar lazy-load & konten ter-render, lalu kembali ke atas
async function warmUp(page) {
  await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const h = () => Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
    document.querySelectorAll('img[loading="lazy"]').forEach((i) => (i.loading = 'eager'));
    const step = Math.max(200, Math.floor(window.innerHeight * 0.5));
    for (let y = 0; y < h(); y += step) {
      window.scrollTo({ top: y, left: 0, behavior: 'instant' });
      await wait(120);
    }
    window.scrollTo({ top: h(), left: 0, behavior: 'instant' });
    await wait(500);
    await Promise.all([...document.images].map((img) => (img.complete ? 0 : new Promise((r) => { img.onload = img.onerror = r; }))));
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    await wait(700);
  });
}

const metrics = (page) =>
  page.evaluate(() => ({
    height: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight),
    vh: window.innerHeight,
  }));

async function scrollTo(page, y) {
  await page.evaluate(
    (yy) =>
      new Promise((res) => {
        window.scrollTo({ top: yy, left: 0, behavior: 'instant' });
        requestAnimationFrame(() => requestAnimationFrame(res));
      }),
    y
  );
}

// Profil kecepatan trapesium: akselerasi halus -> kecepatan konstan -> perlambatan halus
function profile(t) {
  const r = 0.12;
  let p;
  if (t < r) p = (t * t) / (2 * r);
  else if (t <= 1 - r) p = r / 2 + (t - r);
  else p = 1 - 1.5 * r + (r * r - (1 - t) * (1 - t)) / (2 * r);
  return Math.min(1, Math.max(0, p / (1 - r)));
}

// ====== JOB ======
let job = { state: 'idle', progress: 0, message: '', id: null };

async function runJob(j) {
  let browser;
  try {
    j.message = 'Membuka website...'; j.progress = 2;
    browser = await chromium.launch(LAUNCH);
    const page = await openPage(browser);
    j.message = 'Memuat seluruh konten halaman...'; j.progress = 4;
    await warmUp(page);
    const m = await metrics(page);
    const maxScroll = Math.max(0, m.height - m.vh);
    if (maxScroll < 10) j.message = 'Peringatan: halaman tidak bisa di-scroll.';

    const total = CONFIG.fps * CONFIG.duration;
    const hs = CONFIG.fps * CONFIG.holdStart;
    const he = CONFIG.fps * CONFIG.holdEnd;
    const scrollFrames = total - hs - he;
    const d = CONFIG.duration;
    const outFile = path.join(OUT_DIR, `${j.id}.mp4`);

    const ff = spawn(ffmpegPath, [
      '-y', '-loglevel', 'error',
      '-f', 'image2pipe', '-framerate', String(CONFIG.fps), '-i', 'pipe:0',
      '-vf', `fade=t=in:st=0:d=0.6,fade=t=out:st=${d - 0.6}:d=0.6,format=yuv420p`,
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '18',
      '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p',
      '-r', String(CONFIG.fps), '-movflags', '+faststart', '-t', String(d),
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
      let y;
      if (i < hs) y = 0;
      else if (i >= total - he) y = maxScroll;
      else y = maxScroll * profile((i - hs) / (scrollFrames - 1));
      await scrollTo(page, y);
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

app.get('/api/config', (req, res) => res.json(CONFIG));

app.post('/api/preview', async (req, res) => {
  if (job.state === 'running') return res.status(409).json({ error: 'Sedang generate, tunggu selesai.' });
  let browser;
  try {
    browser = await chromium.launch(LAUNCH);
    const page = await openPage(browser);
    await warmUp(page);
    const m = await metrics(page);
    const max = Math.max(0, m.height - m.vh);
    const shots = [];
    for (const f of [0, 0.5, 1]) {
      await scrollTo(page, max * f);
      await sleep(200);
      const b = await page.screenshot({ type: 'jpeg', quality: 80, scale: 'css' });
      shots.push('data:image/jpeg;base64,' + b.toString('base64'));
    }
    res.json({ url: CONFIG.url, pageHeight: m.height, shots });
  } catch (e) {
    res.status(500).json({ error: e.message });
  } finally {
    if (browser) await browser.close().catch(() => {});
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
  if (req.query.download) return res.download(file, 'website-showcase-30s.mp4');
  res.type('video/mp4').sendFile(file);
});

app.listen(PORT, '0.0.0.0', () => console.log('Generator siap di port ' + PORT));
