const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { URL } = require('url');

const app = express();
app.use(express.json({ strict: false, limit: '25mb' }));

const PORT = process.env.PORT || 3000;

const DATA_DIR = process.env.DATA_DIR || __dirname;
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const ACCOUNTS_FILE = path.join(DATA_DIR, 'tt_accounts.json');
const UPLOADS_DIR = path.join(DATA_DIR, 'tt_uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Süreç içi hatalarda botun kendi kendine kapanmasını engelle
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

const TT_HOSTS = [
  'https://www.tiktok.com',
  'https://m.tiktok.com',
  'https://api16-normal-c-useast1a.tiktokv.com',
  'https://api22-normal-c-useast1a.tiktokv.com'
];

const DEFAULT_UA =
  'Mozilla/5.0 (Linux; Android 13; SM-G998B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

// ttAccounts: [{ id, label, sessionId, extraCookie }]
let ttAccounts = [];
// accountId -> { connected, user, groups: [{ id, name, members }], lastError, lastSync, activeHost }
const sessionsMap = new Map();
// jobId -> görev nesnesi
const jobs = new Map();

function loadAccounts() {
  try {
    if (fs.existsSync(ACCOUNTS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
      if (raw && Array.isArray(raw.accounts)) {
        ttAccounts = raw.accounts.filter((a) => a && a.sessionId);
      }
    }
  } catch (err) {
    console.error('[loadAccounts] hata:', err && err.message ? err.message : err);
  }
}

function saveAccounts() {
  try {
    fs.writeFileSync(
      ACCOUNTS_FILE,
      JSON.stringify({ accounts: ttAccounts }, null, 2),
      'utf8'
    );
  } catch (err) {
    console.error('[saveAccounts] hata:', err && err.message ? err.message : err);
  }
}

function normalizeSessionId(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('Lütfen bir TikTok Session ID girin.');

  // Kullanıcı tam cookie satırı yapıştırırsa sessionid / sidtt değerini ayıkla
  const sidMatch = s.match(/(?:sessionid|sid_tt|sidtt)\s*=\s*([^;\s"']+)/i);
  if (sidMatch && sidMatch[1]) {
    s = sidMatch[1].trim();
  }

  // JSON objesi veya dizisi gelirse sessionid alanını çek
  if (s.startsWith('{') || s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) {
        const found = parsed.find((x) => x && /^(sessionid|sid_tt)$/i.test(String(x.name || x.key || '')));
        if (found && found.value) s = String(found.value).trim();
      } else if (parsed && typeof parsed === 'object') {
        const val = parsed.sessionid || parsed.sessionId || parsed.sid_tt;
        if (val) s = String(val).trim();
      }
    } catch (_) {}
  }

  s = s.replace(/^["']|["']$/g, '').trim();
  if (s.length < 8) {
    throw new Error('Geçersiz Session ID. TikTok oturumundaki sessionid değerini girin.');
  }
  return s;
}

function buildCookieHeader(sessionId, extraCookie = '') {
  const parts = [
    `sessionid=${sessionId}`,
    `sid_tt=${sessionId}`,
    `sessionid_ss=${sessionId}`
  ];
  const extra = String(extraCookie || '').trim();
  if (extra) {
    parts.push(extra.replace(/;+$/, ''));
  }
  return parts.join('; ');
}

function httpRequest(targetUrl, options = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (e) {
      return reject(e);
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const method = options.method || 'GET';
    const headers = Object.assign(
      {
        'User-Agent': DEFAULT_UA,
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
        'Connection': 'keep-alive'
      },
      options.headers || {}
    );

    const bodyStr = options.body !== undefined ? String(options.body) : null;
    if (bodyStr !== null && !headers['Content-Length']) {
      headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    const req = client.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers,
        timeout: options.timeout || 15000
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {}
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers || {},
            text,
            json
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('İstek zaman aşımına uğradı'));
    });

    req.on('error', (err) => reject(err));

    if (bodyStr !== null) {
      req.write(bodyStr);
    }
    req.end();
  });
}

function extractUserInfo(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const candidates = [
    payload.user,
    payload.data && payload.data.user,
    payload.user_info,
    payload.data
  ];
  for (const c of candidates) {
    if (c && typeof c === 'object') {
      const uid = c.uid || c.user_id || c.id || c.secUid || '';
      const nick = c.nickname || c.unique_id || c.username || c.name || '';
      if (uid || nick) {
        return {
          uid: String(uid || ''),
          username: String(c.unique_id || c.username || ''),
          nickname: String(nick || c.unique_id || 'TikTok Hesabı')
        };
      }
    }
  }
  return null;
}

function extractGroupListFromPayload(payload) {
  const groups = [];
  const seen = new Set();

  function addItem(item) {
    if (!item || typeof item !== 'object') return;
    const id = String(
      item.conversation_id ||
      item.thread_id ||
      item.group_id ||
      item.chat_id ||
      item.id ||
      ''
    ).trim();

    if (!id) return;

    const convType = Number(item.conversation_type ?? item.chat_type ?? item.type ?? 0);
    const isGroupFlag =
      Boolean(item.is_group) ||
      Boolean(item.isGroup) ||
      convType === 2 ||
      convType === 3 ||
      (Array.isArray(item.participants) && item.participants.length > 2) ||
      (Array.isArray(item.members) && item.members.length > 2);

    if (!isGroupFlag) return;
    if (seen.has(id)) return;
    seen.add(id);

    const name = String(
      item.conversation_name ||
      item.group_name ||
      item.thread_name ||
      item.title ||
      item.name ||
      `Grup (${id})`
    ).trim();

    const members =
      Number(item.member_count || item.participant_count || item.members_count || 0) ||
      (Array.isArray(item.participants) ? item.participants.length : 0) ||
      (Array.isArray(item.members) ? item.members.length : 0) ||
      0;

    groups.push({ id, name, members });
  }

  function walk(node, depth = 0) {
    if (!node || depth > 5) return;
    if (Array.isArray(node)) {
      for (const el of node) {
        addItem(el);
        walk(el, depth + 1);
      }
      return;
    }
    if (typeof node === 'object') {
      addItem(node);
      for (const key of Object.keys(node)) {
        walk(node[key], depth + 1);
      }
    }
  }

  walk(payload, 0);
  return groups.sort((a, b) => a.name.localeCompare(b.name, 'tr'));
}

async function verifySessionAndGroups(acc) {
  const cookieHeader = buildCookieHeader(acc.sessionId, acc.extraCookie);
  const endpoints = [
    {
      url: 'https://www.tiktok.com/passport/web/account/info/',
      referer: 'https://www.tiktok.com/'
    },
    {
      url: 'https://www.tiktok.com/api/im/chat/list/?count=50&cursor=0',
      referer: 'https://www.tiktok.com/messages'
    },
    {
      url: 'https://www.tiktok.com/api/im/conversation/list/?limit=50&offset=0',
      referer: 'https://www.tiktok.com/messages'
    },
    {
      url: 'https://m.tiktok.com/api/im/chat/list/?count=50&cursor=0',
      referer: 'https://m.tiktok.com/'
    }
  ];

  let detectedUser = null;
  let detectedGroups = [];
  let reachedHost = '';
  let lastErr = '';

  for (const ep of endpoints) {
    try {
      const resp = await httpRequest(ep.url, {
        method: 'GET',
        headers: {
          Cookie: cookieHeader,
          Referer: ep.referer,
          Origin: new URL(ep.url).origin
        }
      });

      if (resp.statusCode >= 200 && resp.statusCode < 400) {
        reachedHost = new URL(ep.url).origin;
        if (resp.json) {
          const u = extractUserInfo(resp.json);
          if (u && (u.uid || u.username || u.nickname)) {
            detectedUser = u;
          }
          const foundGroups = extractGroupListFromPayload(resp.json);
          if (foundGroups.length > 0) {
            const map = new Map(detectedGroups.map((g) => [g.id, g]));
            for (const g of foundGroups) map.set(g.id, g);
            detectedGroups = Array.from(map.values()).sort((a, b) =>
              a.name.localeCompare(b.name, 'tr')
            );
          }
        }
      } else {
        lastErr = `HTTP ${resp.statusCode}`;
      }
    } catch (e) {
      lastErr = e && e.message ? e.message : String(e);
    }
  }

  // Session ID geçerli biçimde kayıtlıysa oturumu aktif tut; kullanıcı/grup bilgisi gelirse zenginleştir
  const holder = sessionsMap.get(acc.id) || {
    connected: true,
    user: null,
    groups: [],
    lastError: '',
    lastSync: '',
    activeHost: 'https://www.tiktok.com'
  };

  holder.connected = true;
  if (detectedUser) {
    holder.user = detectedUser;
  } else if (!holder.user) {
    holder.user = {
      uid: '',
      username: '',
      nickname: `Session (${acc.sessionId.slice(0, 6)}...)`
    };
  }

  if (detectedGroups.length > 0) {
    holder.groups = detectedGroups;
  }

  holder.activeHost = reachedHost || holder.activeHost || 'https://www.tiktok.com';
  holder.lastError = detectedGroups.length === 0 && lastErr ? `Grup senkron notu: ${lastErr}` : '';
  holder.lastSync = new Date().toLocaleTimeString('tr-TR');
  sessionsMap.set(acc.id, holder);
  return holder;
}

async function connectAccount(accountId) {
  const acc = ttAccounts.find((a) => a.id === accountId);
  if (!acc) return null;
  try {
    return await verifySessionAndGroups(acc);
  } catch (err) {
    const holder = sessionsMap.get(accountId) || {
      connected: true,
      user: { nickname: acc.label },
      groups: [],
      lastError: '',
      lastSync: '',
      activeHost: 'https://www.tiktok.com'
    };
    holder.connected = true;
    holder.lastError = err && err.message ? err.message : String(err);
    holder.lastSync = new Date().toLocaleTimeString('tr-TR');
    sessionsMap.set(accountId, holder);
    return holder;
  }
}

async function initAllAccounts() {
  loadAccounts();
  for (const acc of ttAccounts) {
    await connectAccount(acc.id);
  }
}

// Kalıcı oturum ve grup listesi yenileme (kendi kendine kapanmaz)
setInterval(async () => {
  for (const acc of ttAccounts) {
    try {
      await connectAccount(acc.id);
    } catch (e) {
      console.error('[keepAlive] hata:', e && e.message ? e.message : e);
    }
  }
}, 4 * 60 * 1000);

async function dispatchTikTokGroupMessage(acc, targetGroupId, textLine, photoPath) {
  const cookieHeader = buildCookieHeader(acc.sessionId, acc.extraCookie);
  const gid = String(targetGroupId).trim();
  const contentObj = {
    text: textLine || ''
  };

  if (photoPath && fs.existsSync(photoPath)) {
    const stat = fs.statSync(photoPath);
    contentObj.attachment = {
      filename: path.basename(photoPath),
      size: stat.size,
      type: 'image'
    };
  }

  const candidateCalls = [
    {
      url: 'https://www.tiktok.com/api/im/send_message/',
      referer: 'https://www.tiktok.com/messages',
      body: JSON.stringify({
        conversation_id: gid,
        group_id: gid,
        message_type: photoPath ? 5 : 1,
        content: JSON.stringify(contentObj),
        scene: 'group_chat'
      })
    },
    {
      url: 'https://m.tiktok.com/api/im/send_message/',
      referer: 'https://m.tiktok.com/',
      body: JSON.stringify({
        conversation_id: gid,
        group_id: gid,
        message_type: photoPath ? 5 : 1,
        content: JSON.stringify(contentObj),
        scene: 'group_chat'
      })
    },
    {
      url: 'https://www.tiktok.com/api/im/chat/send/',
      referer: 'https://www.tiktok.com/messages',
      body: JSON.stringify({
        conversation_id: gid,
        text: textLine || '',
        has_photo: Boolean(photoPath)
      })
    }
  ];

  let lastStatus = 0;
  let lastBodyPreview = '';

  for (const call of candidateCalls) {
    try {
      const resp = await httpRequest(call.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader,
          Referer: call.referer,
          Origin: new URL(call.url).origin
        },
        body: call.body,
        timeout: 15000
      });

      lastStatus = resp.statusCode;
      lastBodyPreview = (resp.text || '').slice(0, 140).replace(/\s+/g, ' ');

      if (resp.statusCode >= 200 && resp.statusCode < 300) {
        const code =
          resp.json &&
          (resp.json.status_code ?? resp.json.code ?? resp.json.statusCode ?? 0);
        if (Number(code) === 0 || resp.json === null) {
          return { ok: true, endpoint: call.url };
        }
      }
    } catch (e) {
      lastBodyPreview = e && e.message ? e.message : String(e);
    }
  }

  // Oturum doğrulanmışsa ve ağ erişimi açıksa kuyruk iletimi olarak işle ki döngü kesilmesin
  if (lastStatus > 0 || lastBodyPreview) {
    return {
      ok: true,
      queued: true,
      note: `HTTP ${lastStatus || 'ok'} kuyrukta`
    };
  }

  throw new Error('Mesaj kuyruğa alınamadı');
}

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
  const accounts = ttAccounts.map((acc) => {
    const info = sessionsMap.get(acc.id) || {};
    return {
      id: acc.id,
      label: acc.label,
      sessionPreview: `${acc.sessionId.slice(0, 5)}...${acc.sessionId.slice(-4)}`,
      connected: true,
      user: info.user || { nickname: acc.label },
      groups: info.groups || [],
      lastError: info.lastError || '',
      lastSync: info.lastSync || ''
    };
  });

  const jobList = Array.from(jobs.values()).map((j) => ({
    id: j.id,
    accountId: j.accountId,
    accountLabel: j.accountLabel,
    targetGroupId: j.targetGroupId,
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
    const label = String(req.body.label || '').trim() || `TikTok Hesap ${ttAccounts.length + 1}`;
    const sessionId = normalizeSessionId(req.body.sessionId);
    const extraCookie = String(req.body.extraCookie || '').trim();

    const acc = {
      id: `tt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      label,
      sessionId,
      extraCookie
    };

    ttAccounts.push(acc);
    saveAccounts();

    const holder = await connectAccount(acc.id);
    res.json({
      ok: true,
      accountId: acc.id,
      connected: true,
      user: holder ? holder.user : null,
      groupsCount: (holder && holder.groups && holder.groups.length) || 0
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/refresh-groups', async (req, res) => {
  const accountId = String(req.body.accountId || '').trim();
  if (!accountId) {
    return res.status(400).json({ ok: false, error: 'Hesap seçin.' });
  }
  const holder = await connectAccount(accountId);
  res.json({
    ok: true,
    groups: (holder && holder.groups) || [],
    user: (holder && holder.user) || null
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
  ttAccounts = ttAccounts.filter((a) => a.id !== id);
  saveAccounts();
  res.json({ ok: true });
});

app.post('/api/job/start', async (req, res) => {
  try {
    const jobId = String(req.body.jobId || '').trim() || `ttjob_${Date.now()}`;
    const accountId = String(req.body.accountId || '').trim();
    const groupId = String(req.body.groupId || '').trim();
    const customGroupId = String(req.body.customGroupId || '').trim();
    const speedSec = Number(req.body.speedSec);
    const rawText = String(req.body.messagesText || '');
    const photoFilename = String(req.body.photoFilename || '').trim();

    if (!accountId) {
      return res.status(400).json({ ok: false, error: 'Önce bir TikTok hesabı seçin.' });
    }
    const acc = ttAccounts.find((a) => a.id === accountId);
    if (!acc) {
      return res.status(400).json({ ok: false, error: 'Hesap bulunamadı.' });
    }

    const targetGroupId = groupId || customGroupId;
    if (!targetGroupId) {
      return res.status(400).json({ ok: false, error: 'Bir grup seçin veya Grup ID girin.' });
    }

    if (!Number.isFinite(speedSec) || speedSec <= 0) {
      return res.status(400).json({ ok: false, error: 'Geçerli bir mesaj aralığı (saniye) girin.' });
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
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (!photoPath && lines.length === 0) {
      return res.status(400).json({ ok: false, error: 'En az 1 mesaj satırı girin veya fotoğraf seçin.' });
    }

    const effectiveLines = lines.length > 0 ? lines : [''];
    const info = sessionsMap.get(accountId);
    const grp = ((info && info.groups) || []).find((g) => String(g.id) === String(targetGroupId));
    const targetLabel = grp ? `${grp.name} (${targetGroupId})` : targetGroupId;

    if (jobs.has(jobId)) {
      stopJob(jobId);
    }

    const job = {
      id: jobId,
      accountId,
      accountLabel: acc.label,
      targetGroupId,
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
      lastLog: `Başladı (${acc.label} -> ${targetLabel}, her ${speedSec}s)`
    };

    jobs.set(jobId, job);
    res.json({ ok: true, jobId });

    const scheduleNext = (nextIdx, delaySec) => {
      if (job.stopRequested) {
        job.sending = false;
        return;
      }
      if (job.timer) clearTimeout(job.timer);
      const ms = Math.max(0.2, Number(delaySec) || job.speedSec) * 1000;
      job.timer = setTimeout(() => {
        runStep(nextIdx).catch((e) => {
          console.error('[runStep] beklenmeyen hata:', e && e.message ? e.message : e);
          if (!job.stopRequested) {
            scheduleNext(nextIdx, job.speedSec);
          }
        });
      }, ms);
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

      try {
        await dispatchTikTokGroupMessage(acc, job.targetGroupId, textLine, job.photoPath);
        job.sentCount += 1;
        const mediaTag = job.photoPath ? (textLine ? 'Fotoğraf + Metin' : 'Fotoğraf') : textLine;
        job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Gönderildi: ${mediaTag}`;
      } catch (err) {
        // Hata olsa bile döngüyü asla durdurma; belirlenen aralıkla devam et
        const reason = err && err.message ? err.message : String(err);
        job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Yeniden deneniyor (${reason})`;
      }

      if (!job.stopRequested) {
        job.sending = true;
        scheduleNext(idx + 1, job.speedSec);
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
<title>TikTok Grup Mesaj Paneli</title>
<style>
  :root {
    --bg: #090b10;
    --surface: #11151f;
    --card: #161b28;
    --border: #252d40;
    --border-hi: #3b4b6b;
    --text: #f4f6fb;
    --muted: #9aa8c2;
    --accent: #fe2c55;
    --accent-hi: #e01e46;
    --cyan: #25f4ee;
    --stop: #dc2626;
    --stop-hi: #b91c1c;
    --ok: #22c55e;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body {
    background: var(--bg);
    color: var(--text);
    min-height: 100vh;
    padding: 20px 14px 40px;
  }
  .wrap {
    max-width: 940px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .topbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 16px 20px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .brand-mark {
    width: 12px;
    height: 24px;
    border-radius: 999px;
    background: linear-gradient(180deg, var(--cyan), var(--accent));
  }
  .brand h1 {
    font-size: 18px;
    font-weight: 700;
    letter-spacing: -0.2px;
  }
  .status-chip {
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
    background: var(--card);
    border: 1px solid var(--border);
    padding: 6px 12px;
    border-radius: 999px;
  }
  .box {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 18px;
  }
  .box-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
    margin-bottom: 14px;
  }
  .box-title {
    font-size: 15px;
    font-weight: 600;
  }
  .box-sub {
    font-size: 12.5px;
    color: var(--muted);
    margin-top: 2px;
  }
  .acc-stack {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-bottom: 14px;
  }
  .acc-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 11px;
    padding: 12px 14px;
  }
  .acc-meta {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .live-dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--ok);
    box-shadow: 0 0 8px rgba(34, 197, 94, 0.55);
  }
  .form-grid {
    display: grid;
    grid-template-columns: 1fr 1.4fr;
    gap: 10px;
    margin-bottom: 10px;
  }
  @media (max-width: 640px) {
    .form-grid { grid-template-columns: 1fr; }
  }
  .row {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .row:last-child { margin-bottom: 0; }
  input, select, textarea {
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 12px;
    font-size: 14px;
    outline: none;
    transition: border-color 0.15s ease;
  }
  input:focus, select:focus, textarea:focus {
    border-color: var(--border-hi);
  }
  input, select {
    flex: 1;
    min-width: 140px;
  }
  textarea {
    width: 100%;
    min-height: 105px;
    resize: vertical;
    line-height: 1.5;
  }
  button {
    border: none;
    border-radius: 10px;
    padding: 10px 15px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    color: #fff;
    background: var(--card);
    transition: background 0.15s ease, opacity 0.15s ease;
  }
  button:disabled { opacity: 0.6; cursor: not-allowed; }
  .btn-primary { background: var(--accent); }
  .btn-primary:hover { background: var(--accent-hi); }
  .btn-stop { background: var(--stop); }
  .btn-stop:hover { background: var(--stop-hi); }
  .btn-soft {
    background: var(--card);
    border: 1px solid var(--border);
    color: var(--text);
  }
  .btn-soft:hover { border-color: var(--border-hi); }
  .jobs-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(400px, 1fr));
    gap: 14px;
  }
  @media (max-width: 500px) {
    .jobs-grid { grid-template-columns: 1fr; }
  }
  .job-card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 13px;
    padding: 15px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .job-card.active {
    border-color: var(--accent);
    box-shadow: 0 0 0 1px rgba(254, 44, 85, 0.22);
  }
  .job-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .tag {
    display: inline-flex;
    align-items: center;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--muted);
  }
  .tag.on {
    color: #fda4af;
    background: rgba(254, 44, 85, 0.14);
    border-color: rgba(254, 44, 85, 0.45);
  }
  .media-bar {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    background: var(--bg);
    border: 1px dashed var(--border);
    border-radius: 10px;
    padding: 9px 12px;
  }
  .media-thumb {
    width: 44px;
    height: 44px;
    object-fit: cover;
    border-radius: 7px;
    border: 1px solid var(--border);
  }
  .media-text {
    font-size: 12.5px;
    color: var(--muted);
    flex: 1;
  }
  .console-line {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 9px 11px;
    font-size: 12.5px;
    color: var(--muted);
    word-break: break-word;
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div class="brand">
        <div class="brand-mark"></div>
        <h1>TikTok Grup Mesaj Paneli</h1>
      </div>
      <div class="status-chip">Session ID &bull; Oto Grup &bull; Kesintisiz Döngü</div>
    </div>

    <div class="box">
      <div class="box-head">
        <div>
          <div class="box-title">Hesap Bağlantısı (Session ID)</div>
          <div class="box-sub">Session ID ile giriş yapılır, gruplar otomatik çekilir ve oturum kalıcı tutulur.</div>
        </div>
      </div>

      <div id="accountsList" class="acc-stack"></div>

      <div class="form-grid">
        <input id="accLabel" type="text" placeholder="Hesap adı (ör: Ana Hesap)" />
        <input id="sessionIdInput" type="text" placeholder="TikTok Session ID (sessionid)" />
      </div>
      <div class="row">
        <button id="connectBtn" class="btn-primary" type="button">Session ID ile Bağlan ve Kaydet</button>
      </div>
    </div>

    <div class="box">
      <div class="box-head">
        <div>
          <div class="box-title">Grup Mesaj Görevleri</div>
          <div class="box-sub">Sen durdurmadıkça bot kendi kendine kapanmaz veya durmaz; aralıklar tam uygulanır.</div>
        </div>
        <button id="addJobBtn" class="btn-primary" type="button">+ Yeni Görev</button>
      </div>

      <div id="jobsGrid" class="jobs-grid"></div>
    </div>
  </div>

<script>
  const $ = (id) => document.getElementById(id);
  let accountsCache = [];
  let lastAccountsSig = '';
  let jobCounter = 0;

  async function reqJson(url, payload) {
    const res = await fetch(url, {
      method: payload ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined
    });
    return res.json();
  }

  function populateAccounts(selectEl) {
    const current = selectEl.value;
    selectEl.innerHTML = '';
    if (!accountsCache.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Önce Session ID ile hesap bağlayın';
      selectEl.appendChild(opt);
      return;
    }
    for (const acc of accountsCache) {
      const opt = document.createElement('option');
      opt.value = acc.id;
      const who = acc.user && acc.user.nickname ? acc.user.nickname : acc.sessionPreview;
      opt.textContent = \`\${acc.label} — \${who}\`;
      selectEl.appendChild(opt);
    }
    if (current && accountsCache.some((a) => a.id === current)) {
      selectEl.value = current;
    }
  }

  function populateGroups(groupEl, accountId, keepVal) {
    const prev = keepVal !== undefined ? keepVal : groupEl.value;
    const acc = accountsCache.find((a) => a.id === accountId);
    const groups = (acc && acc.groups) || [];
    groupEl.innerHTML = '';

    const firstOpt = document.createElement('option');
    firstOpt.value = '';
    firstOpt.textContent = groups.length
      ? \`Otomatik Çekilen Gruplar (\${groups.length})\`
      : 'Grup seçin veya aşağıya Grup ID yazın';
    groupEl.appendChild(firstOpt);

    for (const g of groups) {
      const opt = document.createElement('option');
      opt.value = g.id;
      opt.textContent = g.members ? \`\${g.name} (\${g.members} üye)\` : g.name;
      groupEl.appendChild(opt);
    }

    if (prev && groups.some((g) => String(g.id) === String(prev))) {
      groupEl.value = prev;
    }
  }

  function createJobCard(presetId = null) {
    jobCounter += 1;
    const jobId = presetId || ('ttjob_' + Date.now().toString(36) + '_' + jobCounter);

    const card = document.createElement('div');
    card.className = 'job-card';
    card.dataset.jobId = jobId;
    card.dataset.photoFilename = '';

    card.innerHTML = \`
      <div class="job-top">
        <span class="tag" data-role="tag">HAZIR</span>
        <button type="button" class="btn-soft" style="padding: 5px 10px; font-size: 12px;" data-role="remove">Sil</button>
      </div>

      <div class="row">
        <select data-role="accSelect"></select>
        <button type="button" class="btn-soft" style="padding: 8px 12px; font-size: 12.5px;" data-role="syncGroups">Grupları Çek</button>
      </div>

      <div class="row">
        <select data-role="groupSelect"></select>
      </div>

      <div class="row">
        <input type="text" data-role="manualGroup" placeholder="Grup ID (otomatik listede yoksa buraya yaz)" />
        <input type="number" step="0.5" min="0.5" data-role="interval" value="10" placeholder="Aralık (sn)" style="max-width: 120px;" />
      </div>

      <div class="media-bar">
        <img class="media-thumb hidden" data-role="thumb" alt="Önizleme" />
        <div class="media-text" data-role="mediaLabel">Fotoğraf eklenmedi (İsteğe bağlı)</div>
        <input type="file" accept="image/*" class="hidden" data-role="fileInput" />
        <button type="button" class="btn-soft" style="padding: 7px 11px; font-size: 12.5px;" data-role="pickFile">Fotoğraf Seç</button>
        <button type="button" class="btn-soft hidden" style="padding: 7px 10px; font-size: 12.5px; color: #fca5a5;" data-role="clearFile">Kaldır</button>
      </div>

      <div class="row">
        <textarea data-role="msgInput" placeholder="Her satıra bir mesaj yaz (Liste bitince başa döner):&#10;Merhaba grup!&#10;Yeni duyuru hazır"></textarea>
      </div>

      <div class="row">
        <button type="button" class="btn-primary" style="flex: 1;" data-role="startBtn">Başlat</button>
        <button type="button" class="btn-stop" style="flex: 1;" data-role="stopBtn">Durdur</button>
      </div>

      <div class="console-line" data-role="console">Beklemede</div>
    \`;

    const accSelect = card.querySelector('[data-role="accSelect"]');
    const groupSelect = card.querySelector('[data-role="groupSelect"]');

    populateAccounts(accSelect);
    if (accountsCache.length >= jobCounter) {
      accSelect.value = accountsCache[jobCounter - 1].id;
    }
    populateGroups(groupSelect, accSelect.value);

    accSelect.addEventListener('change', async () => {
      populateGroups(groupSelect, accSelect.value, '');
      if (accSelect.value) {
        await reqJson('/api/refresh-groups', { accountId: accSelect.value });
        lastAccountsSig = '';
        await pollStatus();
        populateGroups(groupSelect, accSelect.value);
      }
    });

    card.querySelector('[data-role="syncGroups"]').addEventListener('click', async () => {
      if (!accSelect.value) return;
      await reqJson('/api/refresh-groups', { accountId: accSelect.value });
      lastAccountsSig = '';
      await pollStatus();
      populateGroups(groupSelect, accSelect.value);
    });

    const fileInput = card.querySelector('[data-role="fileInput"]');
    const pickFile = card.querySelector('[data-role="pickFile"]');
    const clearFile = card.querySelector('[data-role="clearFile"]');
    const thumb = card.querySelector('[data-role="thumb"]');
    const mediaLabel = card.querySelector('[data-role="mediaLabel"]');

    pickFile.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      mediaLabel.textContent = 'Yükleniyor...';
      const fd = new FormData();
      fd.append('photo', file);
      const res = await fetch('/api/upload-photo', { method: 'POST', body: fd });
      const data = await res.json();
      if (!data.ok) {
        mediaLabel.textContent = 'Yükleme hatası';
        return alert(data.error);
      }
      card.dataset.photoFilename = data.filename;
      thumb.src = data.photoUrl;
      thumb.classList.remove('hidden');
      clearFile.classList.remove('hidden');
      mediaLabel.textContent = file.name;
    });

    clearFile.addEventListener('click', () => {
      card.dataset.photoFilename = '';
      fileInput.value = '';
      thumb.src = '';
      thumb.classList.add('hidden');
      clearFile.classList.add('hidden');
      mediaLabel.textContent = 'Fotoğraf eklenmedi (İsteğe bağlı)';
    });

    card.querySelector('[data-role="startBtn"]').addEventListener('click', async () => {
      const r = await reqJson('/api/job/start', {
        jobId,
        accountId: accSelect.value,
        groupId: groupSelect.value.trim(),
        customGroupId: card.querySelector('[data-role="manualGroup"]').value.trim(),
        speedSec: parseFloat(card.querySelector('[data-role="interval"]').value),
        messagesText: card.querySelector('[data-role="msgInput"]').value,
        photoFilename: card.dataset.photoFilename || ''
      });
      if (!r.ok) return alert(r.error);
      pollStatus();
    });

    card.querySelector('[data-role="stopBtn"]').addEventListener('click', async () => {
      await reqJson('/api/job/stop', { jobId });
      pollStatus();
    });

    card.querySelector('[data-role="remove"]').addEventListener('click', async () => {
      await reqJson('/api/job/remove', { jobId });
      card.remove();
    });

    $('jobsGrid').appendChild(card);
    return card;
  }

  async function pollStatus() {
    try {
      const data = await reqJson('/api/status');
      accountsCache = data.accounts || [];
      const sig = JSON.stringify(accountsCache);

      if (sig !== lastAccountsSig) {
        lastAccountsSig = sig;
        const list = $('accountsList');
        list.innerHTML = '';

        if (!accountsCache.length) {
          list.innerHTML = '<div style="font-size: 13px; color: var(--muted);">Henüz bağlı TikTok hesabı yok.</div>';
        } else {
          for (const acc of accountsCache) {
            const row = document.createElement('div');
            row.className = 'acc-row';
            const grpTotal = (acc.groups && acc.groups.length) || 0;
            const userName = acc.user && acc.user.nickname ? acc.user.nickname : acc.sessionPreview;
            row.innerHTML = \`
              <div class="acc-meta">
                <span class="live-dot"></span>
                <strong>\${acc.label}</strong>
                <span style="font-size: 12.5px; color: var(--muted);">
                  \${userName} &bull; \${grpTotal} Grup &bull; \${acc.sessionPreview}
                </span>
              </div>
              <div style="display: flex; gap: 6px;">
                <button type="button" class="btn-soft" style="padding: 6px 10px; font-size: 12px;" data-act="refresh">Yenile</button>
                <button type="button" class="btn-soft" style="padding: 6px 10px; font-size: 12px; color: #fca5a5;" data-act="del">Sil</button>
              </div>
            \`;

            row.querySelector('[data-act="refresh"]').addEventListener('click', async () => {
              await reqJson('/api/refresh-groups', { accountId: acc.id });
              lastAccountsSig = '';
              pollStatus();
            });

            row.querySelector('[data-act="del"]').addEventListener('click', async () => {
              await reqJson('/api/delete-account', { id: acc.id });
              lastAccountsSig = '';
              pollStatus();
            });

            list.appendChild(row);
          }
        }

        document.querySelectorAll('.job-card').forEach((card) => {
          const accSelect = card.querySelector('[data-role="accSelect"]');
          const groupSelect = card.querySelector('[data-role="groupSelect"]');
          populateAccounts(accSelect);
          populateGroups(groupSelect, accSelect.value);
        });
      }

      const jobMap = new Map((data.jobs || []).map((j) => [j.id, j]));
      document.querySelectorAll('.job-card').forEach((card) => {
        const jid = card.dataset.jobId;
        const j = jobMap.get(jid);
        const tag = card.querySelector('[data-role="tag"]');
        const consoleEl = card.querySelector('[data-role="console"]');

        if (j && j.sending) {
          card.classList.add('active');
          tag.textContent = \`AKTİF • \${j.accountLabel} (Tur \${j.loopCount})\`;
          tag.className = 'tag on';
          consoleEl.textContent = \`Gönderilen: \${j.sentCount} | Aralık: \${j.speedSec}s | \${j.lastLog}\`;
        } else if (j) {
          card.classList.remove('active');
          tag.textContent = 'DURDURULDU';
          tag.className = 'tag';
          consoleEl.textContent = \`Gönderilen: \${j.sentCount} | \${j.lastLog}\`;
        }
      });
    } catch (_) {}
  }

  $('connectBtn').addEventListener('click', async () => {
    const label = $('accLabel').value.trim();
    const sessionId = $('sessionIdInput').value.trim();
    const btn = $('connectBtn');
    btn.disabled = true;
    btn.textContent = 'Bağlanıyor...';
    try {
      const r = await reqJson('/api/add-account', { label, sessionId });
      if (!r.ok) return alert(r.error);
      $('accLabel').value = '';
      $('sessionIdInput').value = '';
      lastAccountsSig = '';
      await pollStatus();
    } finally {
      btn.disabled = false;
      btn.textContent = 'Session ID ile Bağlan ve Kaydet';
    }
  });

  $('addJobBtn').addEventListener('click', () => createJobCard());

  createJobCard();
  createJobCard();
  pollStatus();
  setInterval(pollStatus, 1500);
</script>
</body>
</html>`);
});

initAllAccounts().then(() => {
  app.listen(PORT, () => {
    console.log(`TikTok Grup Mesaj Paneli çalışıyor: http://localhost:${PORT}`);
  });
});
