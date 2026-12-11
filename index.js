const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ strict: false, limit: '25mb' }));

const PORT = process.env.PORT || 3000;

const ACCOUNTS_FILE = path.join(__dirname, 'msg_accounts.json');
const UPLOADS_DIR = path.join(__dirname, 'msg_uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Kendi kendine kapanmayı engelle (hata loglanır, süreç ayakta kalır)
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]:', err && err.message ? err.message : err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]:', reason && reason.message ? reason.message : reason);
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '') || '.jpg';
    const safe = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
    cb(null, safe);
  }
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });
app.use('/uploads', express.static(UPLOADS_DIR));

// msgAccounts: [{ id, label, appState }]
let msgAccounts = [];
// accountId -> { api, connected, groups: [{ threadID, name, participantCount }], lastError, lastSync }
const sessionsMap = new Map();
// jobId -> görev nesnesi
const jobs = new Map();

function loadAccounts() {
  try {
    if (fs.existsSync(ACCOUNTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.accounts)) {
        msgAccounts = parsed.accounts;
      }
    }
  } catch (err) {
    console.error('Hesap dosyası okunamadı:', err.message);
  }
}

function saveAccounts() {
  fs.writeFileSync(
    ACCOUNTS_FILE,
    JSON.stringify({ accounts: msgAccounts }, null, 2),
    'utf8'
  );
}

// Kullanıcı JSON dizi veya cookie metni yapıştırırsa normalize et
function parseAppStateInput(raw) {
  if (Array.isArray(raw)) {
    if (raw.length === 0) throw new Error('appState dizisi boş olamaz.');
    return raw;
  }

  const text = String(raw || '').trim();
  if (!text) throw new Error('appState JSON veya çerez verisi girin.');

  // Doğrudan JSON dizi veya { appState: [...] } biçimi
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    if (parsed && Array.isArray(parsed.appState) && parsed.appState.length > 0) return parsed.appState;
    if (parsed && Array.isArray(parsed.cookies) && parsed.cookies.length > 0) {
      return parsed.cookies.map((c) => ({
        key: c.name || c.key,
        value: c.value,
        domain: c.domain || '.facebook.com',
        path: c.path || '/',
        hostOnly: false,
        creation: new Date().toISOString(),
        lastAccessed: new Date().toISOString()
      }));
    }
  } catch (_) {}

  // "c_user=...; xs=...;" biçiminde cookie dizesi gelirse çevir
  const pairs = text
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);

  const cookieEntries = [];
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx > 0) {
      const key = pair.slice(0, eqIdx).trim();
      const value = pair.slice(eqIdx + 1).trim();
      if (key && value) {
        cookieEntries.push({
          key,
          value,
          domain: '.facebook.com',
          path: '/',
          hostOnly: false,
          creation: new Date().toISOString(),
          lastAccessed: new Date().toISOString()
        });
      }
    }
  }

  if (cookieEntries.length > 0) {
    return cookieEntries;
  }

  throw new Error('Geçersiz appState formatı. Tarayıcıdan alınan JSON dizisini veya c_user=...; xs=... çerezlerini yapıştırın.');
}

function resolveFcaLogin() {
  const candidates = [
    '@dongdev/fca-unofficial',
    'fca-unofficial',
    'fb-chat-api'
  ];
  for (const modName of candidates) {
    try {
      const mod = require(modName);
      if (typeof mod === 'function') return mod;
      if (mod && typeof mod.login === 'function') return mod.login;
    } catch (_) {}
  }
  throw new Error('fca oturum modülü bulunamadı. Önce npm install çalıştırın.');
}

function getThreadListPromise(api, limit = 100) {
  return new Promise((resolve, reject) => {
    try {
      api.getThreadList(limit, null, [], (err, list) => {
        if (err) return reject(err);
        resolve(Array.isArray(list) ? list : []);
      });
    } catch (e) {
      reject(e);
    }
  });
}

function sendMsgPromise(api, payload, threadID) {
  return new Promise((resolve, reject) => {
    try {
      api.sendMessage(payload, String(threadID), (err, info) => {
        if (err) return reject(err);
        resolve(info);
      });
    } catch (e) {
      reject(e);
    }
  });
}

async function fetchAccountGroups(accountId) {
  const holder = sessionsMap.get(accountId);
  if (!holder || !holder.api) return holder ? holder.groups || [] : [];

  try {
    const list = await getThreadListPromise(holder.api, 120);
    const groups = list
      .filter((t) => Boolean(t && t.isGroup))
      .map((g) => ({
        threadID: String(g.threadID),
        name: g.name || g.threadName || `Grup (${g.threadID})`,
        participantCount: Array.isArray(g.participantIDs) ? g.participantIDs.length : (g.participants ? g.participants.length : 0)
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'tr'));

    holder.groups = groups;
    holder.connected = true;
    holder.lastError = '';
    holder.lastSync = new Date().toLocaleTimeString('tr-TR');
    return groups;
  } catch (err) {
    holder.lastError = `Grup çekme hatası: ${err && err.message ? err.message : err}`;
    return holder.groups || [];
  }
}

async function loginAccount(accountId, force = false) {
  const acc = msgAccounts.find((a) => a.id === accountId);
  if (!acc) return null;

  const existing = sessionsMap.get(accountId);
  if (existing && existing.connected && existing.api && !force) {
    return existing;
  }

  const holder = existing || {
    api: null,
    connected: false,
    groups: [],
    lastError: '',
    lastSync: ''
  };
  sessionsMap.set(accountId, holder);

  try {
    const loginFn = resolveFcaLogin();
    const stateCopy = JSON.parse(JSON.stringify(acc.appState));

    const api = await new Promise((resolve, reject) => {
      loginFn({ appState: stateCopy }, (err, apiInstance) => {
        if (err || !apiInstance) {
          return reject(err || new Error('Oturum açılamadı'));
        }
        resolve(apiInstance);
      });
    });

    try {
      api.setOptions({
        listenEvents: false,
        selfListen: false,
        updatePresence: false
      });
    } catch (_) {}

    // Güncel appState dönerse kalıcı dosyaya güncelle
    try {
      if (typeof api.getAppState === 'function') {
        const freshState = api.getAppState();
        if (Array.isArray(freshState) && freshState.length > 0) {
          acc.appState = freshState;
          saveAccounts();
        }
      }
    } catch (_) {}

    holder.api = api;
    holder.connected = true;
    holder.lastError = '';

    await fetchAccountGroups(accountId);
    return holder;
  } catch (err) {
    holder.connected = false;
    holder.lastError = `Giriş hatası: ${err && err.message ? err.message : err}`;
    return holder;
  }
}

async function initAllAccounts() {
  loadAccounts();
  for (const acc of msgAccounts) {
    await loginAccount(acc.id, true);
  }
}

// Kalıcı oturumları canlı tutmak için periyodik kontrol (kendi kendine durmaz)
setInterval(async () => {
  for (const acc of msgAccounts) {
    try {
      const h = sessionsMap.get(acc.id);
      if (!h || !h.connected || !h.api) {
        await loginAccount(acc.id, true);
      } else if (!h.groups || h.groups.length === 0) {
        await fetchAccountGroups(acc.id);
      }
    } catch (e) {
      console.error('Keep-alive hata:', e && e.message ? e.message : e);
    }
  }
}, 5 * 60 * 1000);

function stopJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  job.stopRequested = true;
  job.sending = false;
  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }
  job.lastLog = `Durduruldu (Gönderilen: ${job.sentCount})`;
}

app.post('/api/upload-photo', upload.single('photo'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ ok: false, error: 'Fotoğraf seçilmedi.' });
  }
  res.json({
    ok: true,
    filename: req.file.filename,
    photoUrl: `/uploads/${req.file.filename}`
  });
});

app.get('/api/status', (req, res) => {
  const accounts = msgAccounts.map((acc) => {
    const info = sessionsMap.get(acc.id) || {};
    return {
      id: acc.id,
      label: acc.label,
      connected: Boolean(info.connected),
      groups: info.groups || [],
      lastError: info.lastError || '',
      lastSync: info.lastSync || ''
    };
  });

  const jobList = Array.from(jobs.values()).map((j) => ({
    id: j.id,
    accountId: j.accountId,
    accountLabel: j.accountLabel,
    targetThreadID: j.targetThreadID,
    targetLabel: j.targetLabel,
    speedSec: j.speedSec,
    hasPhoto: Boolean(j.photoPath),
    photoUrl: j.photoUrl || '',
    sending: j.sending,
    loopCount: j.loopCount,
    currentIndex: j.currentIndex,
    totalMessages: j.lines.length,
    sentCount: j.sentCount,
    lastLog: j.lastLog
  }));

  res.json({ accounts, jobs: jobList });
});

app.post('/api/add-account', async (req, res) => {
  try {
    const label = String(req.body.label || '').trim() || `Messenger Hesap ${msgAccounts.length + 1}`;
    const appState = parseAppStateInput(req.body.appState);

    const acc = {
      id: `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      label,
      appState
    };

    msgAccounts.push(acc);
    saveAccounts();

    const holder = await loginAccount(acc.id, true);
    res.json({
      ok: true,
      accountId: acc.id,
      connected: Boolean(holder && holder.connected),
      groupsCount: (holder && holder.groups && holder.groups.length) || 0,
      error: (holder && holder.lastError) || ''
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/reconnect-account', async (req, res) => {
  const accountId = String(req.body.accountId || '').trim();
  const holder = await loginAccount(accountId, true);
  res.json({
    ok: Boolean(holder && holder.connected),
    connected: Boolean(holder && holder.connected),
    groupsCount: (holder && holder.groups && holder.groups.length) || 0,
    error: (holder && holder.lastError) || ''
  });
});

app.post('/api/refresh-groups', async (req, res) => {
  const accountId = String(req.body.accountId || '').trim();
  if (!accountId) {
    return res.status(400).json({ ok: false, error: 'Hesap seçin.' });
  }
  let holder = sessionsMap.get(accountId);
  if (!holder || !holder.connected || !holder.api) {
    holder = await loginAccount(accountId, true);
  }
  const groups = await fetchAccountGroups(accountId);
  res.json({
    ok: true,
    groups,
    error: (holder && holder.lastError) || ''
  });
});

app.post('/api/delete-account', (req, res) => {
  const id = String(req.body.id || '');
  for (const [jid, job] of jobs.entries()) {
    if (job.accountId === id) {
      stopJob(jid);
      jobs.delete(jid);
    }
  }
  sessionsMap.delete(id);
  msgAccounts = msgAccounts.filter((a) => a.id !== id);
  saveAccounts();
  res.json({ ok: true });
});

app.post('/api/job/start', async (req, res) => {
  try {
    const jobId = String(req.body.jobId || '').trim() || `msgjob_${Date.now()}`;
    const accountId = String(req.body.accountId || '').trim();
    const groupThreadID = String(req.body.groupThreadID || '').trim();
    const customThreadID = String(req.body.customThreadID || '').trim();
    const speedSec = Number(req.body.speedSec);
    const rawText = String(req.body.messagesText || '');
    const photoFilename = String(req.body.photoFilename || '').trim();

    if (!accountId) {
      return res.status(400).json({ ok: false, error: 'Önce bir Messenger hesabı seçin.' });
    }
    const acc = msgAccounts.find((a) => a.id === accountId);
    if (!acc) {
      return res.status(400).json({ ok: false, error: 'Hesap bulunamadı.' });
    }

    const targetThreadID = groupThreadID || customThreadID;
    if (!targetThreadID) {
      return res.status(400).json({ ok: false, error: 'Listeden bir grup seçin veya Grup Thread ID girin.' });
    }

    if (!Number.isFinite(speedSec) || speedSec <= 0) {
      return res.status(400).json({ ok: false, error: 'Geçerli bir hız (saniye) girin.' });
    }

    let photoPath = '';
    let photoUrl = '';
    if (photoFilename) {
      const safeBase = path.basename(photoFilename);
      const candidate = path.join(UPLOADS_DIR, safeBase);
      if (fs.existsSync(candidate)) {
        photoPath = candidate;
        photoUrl = `/uploads/${safeBase}`;
      }
    }

    const lines = rawText
      .split(/?
/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (!photoPath && lines.length === 0) {
      return res.status(400).json({ ok: false, error: 'En az 1 mesaj satırı girin veya fotoğraf seçin.' });
    }

    const effectiveLines = lines.length > 0 ? lines : [''];
    const info = sessionsMap.get(accountId);
    const grp = ((info && info.groups) || []).find((g) => String(g.threadID) === String(targetThreadID));
    const targetLabel = grp ? `${grp.name} (${targetThreadID})` : targetThreadID;

    if (jobs.has(jobId)) {
      stopJob(jobId);
    }

    const job = {
      id: jobId,
      accountId,
      accountLabel: acc.label,
      targetThreadID,
      targetLabel,
      speedSec,
      lines: effectiveLines,
      photoPath,
      photoUrl,
      sending: true,
      stopRequested: false,
      timer: null,
      loopCount: 1,
      currentIndex: 0,
      sentCount: 0,
      lastLog: `Başladı (${acc.label} -> ${targetLabel}, ${speedSec}s)`
    };

    jobs.set(jobId, job);
    res.json({ ok: true, jobId });

    const scheduleNext = (nextIdx, waitSec) => {
      if (job.stopRequested) {
        job.sending = false;
        return;
      }
      if (job.timer) clearTimeout(job.timer);
      job.timer = setTimeout(() => {
        runStep(nextIdx).catch((e) => {
          console.error('Messenger runStep hata:', e && e.message ? e.message : e);
          if (!job.stopRequested) {
            scheduleNext(nextIdx, Math.max(5, job.speedSec));
          }
        });
      }, Math.max(0.5, waitSec) * 1000);
    };

    const runStep = async (idx) => {
      if (job.stopRequested) {
        job.sending = false;
        return;
      }

      if (idx >= job.lines.length) {
        job.loopCount += 1;
        idx = 0;
      }

      job.currentIndex = idx + 1;
      const textLine = job.lines[idx];
      let nextDelay = job.speedSec;
      let nextIndex = idx + 1;

      try {
        let cur = sessionsMap.get(job.accountId);
        if (!cur || !cur.connected || !cur.api) {
          cur = await loginAccount(job.accountId, true);
        }
        if (!cur || !cur.api) {
          throw new Error('Messenger oturumu bağlı değil');
        }

        if (job.photoPath && fs.existsSync(job.photoPath)) {
          const msgPayload = {
            body: textLine || '',
            attachment: fs.createReadStream(job.photoPath)
          };
          await sendMsgPromise(cur.api, msgPayload, job.targetThreadID);
          job.sentCount += 1;
          job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Fotoğraf${textLine ? ' + Metin' : ''} gönderildi${textLine ? ': ' + textLine : ''}`;
        } else {
          await sendMsgPromise(cur.api, textLine, job.targetThreadID);
          job.sentCount += 1;
          job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Gönderildi: ${textLine}`;
        }
      } catch (err) {
        const msg = (err && err.message) || String(err);
        // Hata olsa bile döngüyü durdurma; yeniden bağlanmayı deneyip sıradaki adımda devam et
        const h = sessionsMap.get(job.accountId);
        if (h) h.connected = false;
        nextDelay = Math.max(6, job.speedSec);
        job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Hata (döngü devam ediyor): ${msg}`;
      }

      if (!job.stopRequested) {
        job.sending = true;
        scheduleNext(nextIndex, nextDelay);
      } else {
        job.sending = false;
      }
    };

    runStep(0);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/job/stop', (req, res) => {
  stopJob(String(req.body.jobId || ''));
  res.json({ ok: true });
});

app.post('/api/job/remove', (req, res) => {
  const jobId = String(req.body.jobId || '');
  stopJob(jobId);
  jobs.delete(jobId);
  res.json({ ok: true });
});

app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Messenger Grup Bot Paneli</title>
<style>
  :root {
    --bg: #07090d;
    --panel: #0e131c;
    --card: #131a26;
    --border: #222d40;
    --border-focus: #3b5278;
    --text: #f3f6fb;
    --muted: #93a3bc;
    --msg: #0084ff;
    --msg-hover: #006fd6;
    --red: #dc2626;
    --red-hover: #b91c1c;
    --green: #16a34a;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { background: var(--bg); color: var(--text); min-height: 100vh; padding: 18px; }
  .container { max-width: 980px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
  .header {
    display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;
    padding: 16px 20px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
  }
  .header h1 { font-size: 18px; font-weight: 700; }
  .pill {
    font-size: 12px; color: #93c5fd; background: #091b33; border: 1px solid #1d4ed8;
    padding: 6px 12px; border-radius: 999px; font-weight: 600;
  }
  .section {
    background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 18px;
  }
  .section-head {
    display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 14px;
  }
  .section-title { font-size: 15px; font-weight: 600; }
  .acc-list { display: flex; flex-direction: column; gap: 10px; margin-bottom: 14px; }
  .acc-item {
    display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;
    background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 11px 14px;
  }
  .acc-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: #4ade80; box-shadow: 0 0 8px rgba(74, 222, 128, 0.6); }
  .dot.off { background: #facc15; box-shadow: none; }
  .row { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 10px; }
  .row:last-child { margin-bottom: 0; }
  input, select, textarea {
    background: #080b10; color: var(--text); border: 1px solid var(--border); border-radius: 9px;
    padding: 10px 12px; font-size: 14px; outline: none;
  }
  input:focus, select:focus, textarea:focus { border-color: var(--border-focus); }
  input, select { flex: 1; min-width: 150px; }
  textarea { width: 100%; min-height: 110px; resize: vertical; line-height: 1.5; }
  .state-area { min-height: 95px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  button {
    border: none; border-radius: 9px; padding: 10px 15px; font-size: 14px; font-weight: 600;
    cursor: pointer; color: #fff; background: #1e293b;
  }
  .btn-msg { background: var(--msg); }
  .btn-msg:hover { background: var(--msg-hover); }
  .btn-stop { background: var(--red); }
  .btn-stop:hover { background: var(--red-hover); }
  .btn-ghost { background: #161f2e; border: 1px solid var(--border); color: #cbd5e1; }
  .slots-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(410px, 1fr)); gap: 14px; }
  @media (max-width: 500px) { .slots-grid { grid-template-columns: 1fr; } }
  .slot-card {
    background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 15px;
    display: flex; flex-direction: column; gap: 10px;
  }
  .slot-card.running { border-color: var(--msg); box-shadow: 0 0 0 1px rgba(0, 132, 255, 0.25); }
  .slot-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .badge {
    display: inline-flex; align-items: center; padding: 4px 10px; border-radius: 999px;
    font-size: 12px; font-weight: 600; background: #1b2434; border: 1px solid var(--border); color: var(--muted);
  }
  .badge.live { background: #07223d; border-color: #1d4ed8; color: #60a5fa; }
  .photo-box {
    display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
    background: #090d14; border: 1px dashed #293852; border-radius: 9px; padding: 9px 12px;
  }
  .photo-preview { width: 48px; height: 48px; object-fit: cover; border-radius: 7px; border: 1px solid var(--border); }
  .photo-label { font-size: 13px; color: var(--muted); flex: 1; }
  .log-box {
    background: #080b10; border: 1px solid var(--border); border-radius: 8px;
    padding: 9px 11px; font-size: 12.5px; color: #cbd5e1; word-break: break-word;
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>Messenger Grup Bot Paneli</h1>
      <div class="pill">Oto Grup Çekme &bull; Kalıcı Oturum &bull; Kapanmayan Döngü</div>
    </div>

    <div class="section">
      <div class="section-head">
        <div class="section-title">Messenger Hesapları (Kalıcı Oturum)</div>
      </div>

      <div id="accountsList" class="acc-list"></div>

      <div class="row">
        <input id="labelInput" type="text" placeholder="Hesap adı (ör: Ana Hesap / Hesap 2)" />
      </div>
      <div class="row">
        <textarea id="stateInput" class="state-area" placeholder='appState JSON dizisini veya c_user=...; xs=... çerezlerini buraya yapıştır'></textarea>
      </div>
      <div class="row">
        <button id="addAccountBtn" class="btn-msg" type="button">Hesabı Bağla ve Kalıcı Kaydet</button>
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <div>
          <div class="section-title">Eşzamanlı Grup Mesaj Görevleri</div>
          <div style="font-size: 12px; color: var(--muted); margin-top: 3px;">
            Hesap seçince gruplar otomatik çekilir. Hata olsa bile bot kendi kendine durmaz, yeniden bağlanıp devam eder.
          </div>
        </div>
        <button id="addSlotBtn" class="btn-msg" type="button">+ Yeni Görev Kutusu</button>
      </div>

      <div id="slotsGrid" class="slots-grid"></div>
    </div>
  </div>

<script>
  const $ = (id) => document.getElementById(id);
  let cachedAccounts = [];
  let lastAccSig = '';
  let slotSeq = 0;

  async function api(url, body) {
    const res = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return res.json();
  }

  function fillAccountSelect(sel) {
    const prev = sel.value;
    sel.innerHTML = '';
    if (!cachedAccounts.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Önce Messenger hesabı bağlayın';
      sel.appendChild(opt);
      return;
    }
    for (const acc of cachedAccounts) {
      const opt = document.createElement('option');
      opt.value = acc.id;
      opt.textContent = \`\${acc.label} (\${acc.connected ? 'Aktif' : 'Yeniden Bağlanıyor'})\`;
      sel.appendChild(opt);
    }
    if (prev && cachedAccounts.some((a) => a.id === prev)) {
      sel.value = prev;
    }
  }

  function fillGroupSelect(grpSel, accountId, keepId) {
    const prev = keepId !== undefined ? keepId : grpSel.value;
    const acc = cachedAccounts.find((a) => a.id === accountId);
    const groups = (acc && acc.groups) || [];
    grpSel.innerHTML = '';

    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = groups.length
      ? \`Otomatik Çekilen Gruplar (\${groups.length} grup)\`
      : 'Grup bulunamadı / manuel Thread ID girin';
    grpSel.appendChild(defOpt);

    for (const g of groups) {
      const opt = document.createElement('option');
      opt.value = g.threadID;
      opt.textContent = \`\${g.name} (\${g.participantCount} kişi)\`;
      grpSel.appendChild(opt);
    }

    if (prev && groups.some((g) => String(g.threadID) === String(prev))) {
      grpSel.value = prev;
    }
  }

  function createSlotCard(presetJobId = null) {
    slotSeq += 1;
    const jobId = presetJobId || ('msgjob_' + Date.now().toString(36) + '_' + slotSeq);

    const card = document.createElement('div');
    card.className = 'slot-card';
    card.dataset.jobId = jobId;
    card.dataset.photoFilename = '';

    card.innerHTML = \`
      <div class="slot-top">
        <span class="badge" data-role="badge">DURGUN</span>
        <button type="button" class="btn-ghost" style="padding: 5px 10px; font-size: 12px;" data-role="remove">Kutuyu Sil</button>
      </div>

      <div class="row">
        <select data-role="accountSelect"></select>
        <button type="button" class="btn-ghost" style="padding: 8px 11px; font-size: 12px;" data-role="refreshGrp">Grupları Çek</button>
      </div>

      <div class="row">
        <select data-role="groupSelect"></select>
      </div>

      <div class="row">
        <input type="text" data-role="customTarget" placeholder="Veya manuel Grup Thread ID" />
        <input type="number" step="0.5" min="1" data-role="speed" value="15" placeholder="Hız (sn)" style="max-width: 115px;" />
      </div>

      <div class="photo-box">
        <img class="photo-preview hidden" data-role="preview" alt="Önizleme" />
        <div class="photo-label" data-role="photoLabel">Fotoğraf seçilmedi (İsteğe bağlı)</div>
        <input type="file" accept="image/*" class="hidden" data-role="fileInput" />
        <button type="button" class="btn-ghost" style="padding: 7px 11px; font-size: 12.5px;" data-role="pickPhoto">Fotoğraf Seç</button>
        <button type="button" class="btn-ghost hidden" style="padding: 7px 10px; font-size: 12.5px; color: #fca5a5;" data-role="clearPhoto">Kaldır</button>
      </div>

      <div class="row">
        <textarea data-role="messages" placeholder="Her satıra 1 mesaj (Liste bitince başa döner):&#10;Mesaj 1&#10;Mesaj 2"></textarea>
      </div>

      <div class="row">
        <button type="button" class="btn-msg" style="flex: 1;" data-role="start">Başlat</button>
        <button type="button" class="btn-stop" style="flex: 1;" data-role="stop">Durdur</button>
      </div>

      <div class="log-box" data-role="log">Hazır</div>
    \`;

    const accSel = card.querySelector('[data-role="accountSelect"]');
    const grpSel = card.querySelector('[data-role="groupSelect"]');

    fillAccountSelect(accSel);
    if (cachedAccounts.length >= slotSeq) {
      accSel.value = cachedAccounts[slotSeq - 1].id;
    }
    fillGroupSelect(grpSel, accSel.value);

    accSel.addEventListener('change', async () => {
      fillGroupSelect(grpSel, accSel.value, '');
      if (accSel.value) {
        await api('/api/refresh-groups', { accountId: accSel.value });
        lastAccSig = '';
        await refreshStatus();
        fillGroupSelect(grpSel, accSel.value);
      }
    });

    card.querySelector('[data-role="refreshGrp"]').addEventListener('click', async () => {
      if (!accSel.value) return;
      await api('/api/refresh-groups', { accountId: accSel.value });
      lastAccSig = '';
      await refreshStatus();
      fillGroupSelect(grpSel, accSel.value);
    });

    const fileInput = card.querySelector('[data-role="fileInput"]');
    const pickBtn = card.querySelector('[data-role="pickPhoto"]');
    const clearBtn = card.querySelector('[data-role="clearPhoto"]');
    const previewImg = card.querySelector('[data-role="preview"]');
    const photoLabel = card.querySelector('[data-role="photoLabel"]');

    pickBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      photoLabel.textContent = 'Yükleniyor...';
      const fd = new FormData();
      fd.append('photo', file);
      const res = await fetch('/api/upload-photo', { method: 'POST', body: fd });
      const data = await res.json();
      if (!data.ok) {
        photoLabel.textContent = 'Yükleme hatası';
        return alert(data.error);
      }
      card.dataset.photoFilename = data.filename;
      previewImg.src = data.photoUrl;
      previewImg.classList.remove('hidden');
      clearBtn.classList.remove('hidden');
      photoLabel.textContent = file.name;
    });

    clearBtn.addEventListener('click', () => {
      card.dataset.photoFilename = '';
      fileInput.value = '';
      previewImg.src = '';
      previewImg.classList.add('hidden');
      clearBtn.classList.add('hidden');
      photoLabel.textContent = 'Fotoğraf seçilmedi (İsteğe bağlı)';
    });

    card.querySelector('[data-role="start"]').addEventListener('click', async () => {
      const r = await api('/api/job/start', {
        jobId,
        accountId: accSel.value,
        groupThreadID: grpSel.value.trim(),
        customThreadID: card.querySelector('[data-role="customTarget"]').value.trim(),
        speedSec: parseFloat(card.querySelector('[data-role="speed"]').value),
        messagesText: card.querySelector('[data-role="messages"]').value,
        photoFilename: card.dataset.photoFilename || ''
      });
      if (!r.ok) return alert(r.error);
      refreshStatus();
    });

    card.querySelector('[data-role="stop"]').addEventListener('click', async () => {
      await api('/api/job/stop', { jobId });
      refreshStatus();
    });

    card.querySelector('[data-role="remove"]').addEventListener('click', async () => {
      await api('/api/job/remove', { jobId });
      card.remove();
    });

    $('slotsGrid').appendChild(card);
    return card;
  }

  async function refreshStatus() {
    try {
      const s = await api('/api/status');
      cachedAccounts = s.accounts || [];
      const sig = JSON.stringify(cachedAccounts);

      if (sig !== lastAccSig) {
        lastAccSig = sig;
        const listEl = $('accountsList');
        listEl.innerHTML = '';

        if (!cachedAccounts.length) {
          listEl.innerHTML = '<div style="font-size: 13px; color: var(--muted);">Henüz bağlı Messenger hesabı yok.</div>';
        } else {
          for (const acc of cachedAccounts) {
            const row = document.createElement('div');
            row.className = 'acc-item';
            const grpCount = (acc.groups && acc.groups.length) || 0;
            row.innerHTML = \`
              <div class="acc-left">
                <span class="dot \${acc.connected ? '' : 'off'}"></span>
                <strong>\${acc.label}</strong>
                <span style="font-size: 12px; color: var(--muted);">
                  \${acc.connected ? \`Bağlı • \${grpCount} Grup\` : (acc.lastError || 'Yeniden bağlanıyor...')}
                </span>
              </div>
              <div style="display: flex; gap: 6px;">
                <button type="button" class="btn-ghost" style="padding: 6px 10px; font-size: 12px;" data-act="re">Yeniden Bağla</button>
                <button type="button" class="btn-ghost" style="padding: 6px 10px; font-size: 12px; color: #fca5a5;" data-act="del">Sil</button>
              </div>
            \`;

            row.querySelector('[data-act="re"]').addEventListener('click', async () => {
              await api('/api/reconnect-account', { accountId: acc.id });
              lastAccSig = '';
              refreshStatus();
            });

            row.querySelector('[data-act="del"]').addEventListener('click', async () => {
              await api('/api/delete-account', { id: acc.id });
              lastAccSig = '';
              refreshStatus();
            });

            listEl.appendChild(row);
          }
        }

        document.querySelectorAll('.slot-card').forEach((card) => {
          const accSel = card.querySelector('[data-role="accountSelect"]');
          const grpSel = card.querySelector('[data-role="groupSelect"]');
          fillAccountSelect(accSel);
          fillGroupSelect(grpSel, accSel.value);
        });
      }

      const jobMap = new Map((s.jobs || []).map((j) => [j.id, j]));
      document.querySelectorAll('.slot-card').forEach((card) => {
        const jid = card.dataset.jobId;
        const j = jobMap.get(jid);
        const badge = card.querySelector('[data-role="badge"]');
        const logEl = card.querySelector('[data-role="log"]');

        if (j && j.sending) {
          card.classList.add('running');
          badge.textContent = \`ÇALIŞIYOR • \${j.accountLabel} (Tur \${j.loopCount})\`;
          badge.className = 'badge live';
          logEl.textContent = \`Gönderilen: \${j.sentCount} | Satır: \${j.currentIndex}/\${j.totalMessages} | \${j.lastLog}\`;
        } else if (j) {
          card.classList.remove('running');
          badge.textContent = 'DURGUN';
          badge.className = 'badge';
          logEl.textContent = \`Gönderilen: \${j.sentCount} | \${j.lastLog}\`;
        }
      });
    } catch (_) {}
  }

  $('addAccountBtn').addEventListener('click', async () => {
    const label = $('labelInput').value.trim();
    const appState = $('stateInput').value;
    const btn = $('addAccountBtn');
    btn.disabled = true;
    btn.textContent = 'Bağlanıyor ve Gruplar Çekiliyor...';
    try {
      const r = await api('/api/add-account', { label, appState });
      if (!r.ok) return alert(r.error);
      $('labelInput').value = '';
      $('stateInput').value = '';
      lastAccSig = '';
      await refreshStatus();
    } finally {
      btn.disabled = false;
      btn.textContent = 'Hesabı Bağla ve Kalıcı Kaydet';
    }
  });

  $('addSlotBtn').addEventListener('click', () => createSlotCard());

  createSlotCard();
  createSlotCard();
  refreshStatus();
  setInterval(refreshStatus, 1500);
</script>
</body>
</html>`);
});

initAllAccounts().then(() => {
  app.listen(PORT, () => {
    console.log(`Messenger Grup Bot Paneli çalışıyor: http://localhost:${PORT}`);
  });
});
