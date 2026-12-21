'use strict';
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');

const BOT_TOKEN = process.env.BOT_TOKEN;
const DATABASE_URL = process.env.DATABASE_URL;
const PORT = process.env.PORT || 3000;
const STARS_PRICE = parseInt(process.env.STARS_PRICE || '250', 10);
const PUBLIC_URL = process.env.PUBLIC_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '');
const PERIOD_SECONDS = 30 * 24 * 3600; // Telegram Stars aboneliği: 30 gün

if (!BOT_TOKEN || !DATABASE_URL) {
  console.error('HATA: BOT_TOKEN ve DATABASE_URL degiskenleri gerekli.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL.includes('.railway.internal') ? false : { rejectUnauthorized: false }
});

/* ---------- Telegram yardimcilari ---------- */
async function tgCall(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`${method}: ${j.description}`);
  return j.result;
}

function verifyInitData(raw) {
  if (!raw) return null;
  const p = new URLSearchParams(raw);
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  const a = Buffer.from(calc);
  const b = Buffer.from(hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const age = Date.now() / 1000 - Number(p.get('auth_date') || 0);
  if (age > 7 * 86400) return null;
  try {
    const u = JSON.parse(p.get('user'));
    return u && u.id ? u : null;
  } catch (e) {
    return null;
  }
}

function cleanNick(s) {
  return String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16);
}

function sanitizeSave(s) {
  s = s && typeof s === 'object' ? s : {};
  const n = v => Math.max(0, Math.min(1e9, Math.floor(Number(v) || 0)));
  const id = (v, d) => (typeof v === 'string' && /^[a-z_]{1,24}$/.test(v) ? v : d);
  const arr = (v, d) => Array.isArray(v)
    ? [...new Set(v.filter(x => typeof x === 'string' && /^[a-z_]{1,24}$/.test(x)))].slice(0, 30)
    : d;
  return {
    best: n(s.best),
    xp: n(s.xp),
    totalXp: n(s.totalXp),
    sfxOn: s.sfxOn !== false,
    musicOn: !!s.musicOn,
    selBlock: id(s.selBlock, 'marble'),
    selBg: id(s.selBg, 'daylight'),
    selFx: id(s.selFx, 'soft_ripple'),
    unlockedBlocks: arr(s.unlockedBlocks, ['marble']),
    unlockedBgs: arr(s.unlockedBgs, ['daylight']),
    unlockedFx: arr(s.unlockedFx, ['soft_ripple'])
  };
}

/* ---------- Veritabani ---------- */
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      tg_id BIGINT PRIMARY KEY,
      nickname TEXT NOT NULL,
      save JSONB,
      supporter_until TIMESTAMPTZ,
      xp_total BIGINT NOT NULL DEFAULT 0,
      best_all INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS bests (
      tg_id BIGINT NOT NULL,
      period TEXT NOT NULL,
      key TEXT NOT NULL,
      score INT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (tg_id, period, key)
    );
    CREATE INDEX IF NOT EXISTS bests_lookup ON bests (period, key, score DESC);
    CREATE TABLE IF NOT EXISTS payments (
      charge_id TEXT PRIMARY KEY,
      tg_id BIGINT NOT NULL,
      amount INT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS is_first BOOLEAN NOT NULL DEFAULT false;
    CREATE TABLE IF NOT EXISTS runs (
      tg_id BIGINT NOT NULL,
      run_id TEXT NOT NULL,
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (tg_id, run_id)
    );
    CREATE TABLE IF NOT EXISTS flagged (
      id SERIAL PRIMARY KEY,
      tg_id BIGINT NOT NULL,
      score INT NOT NULL,
      elapsed_ms BIGINT NOT NULL,
      min_ms BIGINT NOT NULL,
      reason TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

/* ---------- Web sunucusu ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));

const wrap = fn => (req, res, next) =>
  fn(req, res, next).catch(e => {
    console.error(e);
    res.status(500).json({ error: 'server' });
  });

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/health', (req, res) => res.send('ok'));

app.use('/api', wrap(async (req, res, next) => {
  const u = verifyInitData(req.get('x-init-data'));
  if (!u) return res.status(401).json({ error: 'auth' });
  req.tg = u;
  await pool.query(
    'INSERT INTO users (tg_id, nickname) VALUES ($1, $2) ON CONFLICT (tg_id) DO NOTHING',
    [u.id, cleanNick(u.first_name) || 'Player']
  );
  next();
}));

app.get('/api/me', wrap(async (req, res) => {
  const { rows: [u] } = await pool.query(
    'SELECT nickname, save, supporter_until FROM users WHERE tg_id = $1', [req.tg.id]);
  const until = u.supporter_until && u.supporter_until > new Date() ? u.supporter_until : null;
  res.json({
    nickname: u.nickname,
    save: u.save,
    isSupporter: !!until,
    supporterUntil: until,
    price: STARS_PRICE
  });
}));

app.post('/api/save', wrap(async (req, res) => {
  const s = sanitizeSave(req.body && req.body.save);
  await pool.query('UPDATE users SET save = $2, updated_at = now() WHERE tg_id = $1',
    [req.tg.id, JSON.stringify(s)]);
  res.json({ ok: true });
}));

app.post('/api/nickname', wrap(async (req, res) => {
  const nick = cleanNick(req.body && req.body.nickname);
  if (!nick) return res.status(400).json({ error: 'bad' });
  await pool.query('UPDATE users SET nickname = $2 WHERE tg_id = $1', [req.tg.id, nick]);
  res.json({ nickname: nick });
}));

/* ---------- Hile onleme ----------
 * Oyunun kurallarindan bir skorun en az ne kadar surede yapilabilecegi hesaplanir.
 * Bir blogu yerlestirmek icin hareketli blogun belli bir mesafe kat etmesi gerekir
 * (hiz: min(230, 98 + 2.5 * blokNo)), bir blok en fazla 2 puan, ortalama en fazla 1.4 puan.
 * Sure, sunucunun kendi saatiyle olculur; oyuncu bunu degistiremez. */
const GAME_BASE = 100;
const GAME_OFFSET = GAME_BASE * 1.48;
const GAME_MIN_SIZE = 4;

function minRunMs(score) {
  const n = Math.ceil(score / 1.4);
  let t = 0;
  for (let k = 1; k <= n; k++) t += (GAME_OFFSET - 7.4) / Math.min(230, 98 + 2.5 * k);
  t -= (2 * (GAME_BASE - GAME_MIN_SIZE) + 14 * Math.floor(n / 5)) / 100.5;
  return Math.max(0, t * 1000);
}

app.post('/api/run/start', wrap(async (req, res) => {
  const runId = String((req.body && req.body.runId) || '');
  if (/^[a-z0-9]{8,40}$/.test(runId)) {
    await pool.query(
      'INSERT INTO runs (tg_id, run_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.tg.id, runId]);
    await pool.query("DELETE FROM runs WHERE started_at < now() - interval '1 day'");
  }
  res.json({ ok: true });
}));

const lastScoreAt = new Map();
app.post('/api/score', wrap(async (req, res) => {
  const now = Date.now();
  if (now - (lastScoreAt.get(req.tg.id) || 0) < 2000) return res.status(429).json({ error: 'slow' });
  lastScoreAt.set(req.tg.id, now);

  const score = Math.floor(Number(req.body && req.body.score));
  let runXp = Math.floor(Number(req.body && req.body.runXp) || 0);
  if (!Number.isFinite(score) || score < 1 || score > 1000000) return res.status(400).json({ error: 'bad' });
  runXp = Math.max(0, Math.min(runXp, 2 * score + 2));

  // Oyunun gercekten bu surede oynanip oynanmadigini kontrol et.
  // Supheli skor sessizce sayilmaz; cevap normal gorunur, oyuncu banlanmaz.
  const runId = String((req.body && req.body.runId) || '');
  let elapsedMs = 0;
  let reason = null;
  if (!/^[a-z0-9]{8,40}$/.test(runId)) {
    reason = 'no-run-id';
  } else {
    const r = await pool.query(
      'DELETE FROM runs WHERE tg_id = $1 AND run_id = $2 RETURNING EXTRACT(EPOCH FROM (now() - started_at)) * 1000 AS ms',
      [req.tg.id, runId]);
    if (!r.rows.length) reason = 'unknown-run';
    else elapsedMs = Math.round(Number(r.rows[0].ms));
  }
  const needMs = Math.round(minRunMs(score));
  if (!reason && elapsedMs < needMs * 0.9 - 2500) reason = 'too-fast';
  if (reason) {
    console.log('supheli skor sayilmadi:', req.tg.id, score, elapsedMs, needMs, reason);
    await pool.query(
      'INSERT INTO flagged (tg_id, score, elapsed_ms, min_ms, reason) VALUES ($1, $2, $3, $4, $5)',
      [req.tg.id, score, elapsedMs, needMs, reason]);
    return res.json({ ok: true });
  }

  const iso = new Date().toISOString();
  const upsert = `
    INSERT INTO bests (tg_id, period, key, score) VALUES ($1, $2, $3, $4)
    ON CONFLICT (tg_id, period, key) DO UPDATE SET
      score = GREATEST(bests.score, EXCLUDED.score),
      updated_at = CASE WHEN EXCLUDED.score > bests.score THEN now() ELSE bests.updated_at END`;
  await pool.query(upsert, [req.tg.id, 'd', iso.slice(0, 10), score]);
  await pool.query(upsert, [req.tg.id, 'm', iso.slice(0, 7), score]);
  await pool.query(
    'UPDATE users SET xp_total = xp_total + $2, best_all = GREATEST(best_all, $3) WHERE tg_id = $1',
    [req.tg.id, runXp, score]);
  res.json({ ok: true });
}));

app.get('/api/leaderboard', wrap(async (req, res) => {
  const tab = ['daily', 'monthly', 'xp'].includes(req.query.tab) ? req.query.tab : 'daily';
  const iso = new Date().toISOString();
  let rows, meScore, meRank;

  if (tab === 'xp') {
    ({ rows } = await pool.query(`
      SELECT tg_id, nickname, xp_total AS score, (supporter_until > now()) AS sup
      FROM users WHERE xp_total > 0 ORDER BY xp_total DESC, created_at ASC LIMIT 100`));
    const r = await pool.query('SELECT xp_total FROM users WHERE tg_id = $1', [req.tg.id]);
    meScore = Number(r.rows[0] ? r.rows[0].xp_total : 0);
    const c = await pool.query('SELECT count(*) + 1 AS rank FROM users WHERE xp_total > $1', [meScore]);
    meRank = Number(c.rows[0].rank);
  } else {
    const period = tab === 'daily' ? 'd' : 'm';
    const key = tab === 'daily' ? iso.slice(0, 10) : iso.slice(0, 7);
    ({ rows } = await pool.query(`
      SELECT u.tg_id, u.nickname, b.score, (u.supporter_until > now()) AS sup
      FROM bests b JOIN users u ON u.tg_id = b.tg_id
      WHERE b.period = $1 AND b.key = $2
      ORDER BY b.score DESC, b.updated_at ASC LIMIT 100`, [period, key]));
    const r = await pool.query(
      'SELECT score FROM bests WHERE tg_id = $1 AND period = $2 AND key = $3', [req.tg.id, period, key]);
    meScore = r.rows[0] ? r.rows[0].score : 0;
    const c = await pool.query(
      'SELECT count(*) + 1 AS rank FROM bests WHERE period = $1 AND key = $2 AND score > $3',
      [period, key, meScore]);
    meRank = Number(c.rows[0].rank);
  }

  const mine = await pool.query('SELECT nickname, supporter_until > now() AS sup FROM users WHERE tg_id = $1', [req.tg.id]);
  res.json({
    rows: rows.map(r => ({
      name: r.nickname,
      score: Number(r.score),
      supporter: !!r.sup,
      me: String(r.tg_id) === String(req.tg.id)
    })),
    me: {
      name: mine.rows[0].nickname,
      supporter: !!mine.rows[0].sup,
      score: meScore,
      rank: meScore > 0 ? meRank : null
    }
  });
}));

app.post('/api/subscribe', wrap(async (req, res) => {
  const link = await tgCall('createInvoiceLink', {
    title: 'VELVET STACK Supporter Pass',
    description: `PRO badge and glowing nickname on all leaderboards. ${STARS_PRICE} Stars every 30 days, renews automatically. Cancel anytime in Telegram Settings > My Stars. Terms: /terms`,
    payload: 'supporter:' + req.tg.id,
    currency: 'XTR',
    prices: [{ label: 'Supporter Pass (1 month)', amount: STARS_PRICE }],
    subscription_period: PERIOD_SECONDS
  });
  res.json({ link });
}));

/* ---------- Bot: /start, Stars odemeleri, destek ---------- */
const ADMIN_ID = process.env.ADMIN_ID ? String(process.env.ADMIN_ID).trim() : '';
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function safeSend(chatId, text, extra) {
  try {
    await tgCall('sendMessage', Object.assign({ chat_id: chatId, text }, extra || {}));
  } catch (e) {
    console.error('mesaj gonderilemedi:', e.message);
  }
}

function termsText() {
  return [
    'VELVET STACK Supporter Pass: Terms',
    '',
    `Price: ${STARS_PRICE} Telegram Stars every 30 days. The subscription renews automatically until you cancel.`,
    'What you get: a PRO badge and a glowing nickname on the leaderboards. These perks are cosmetic and do not change gameplay.',
    'Cancel anytime: Telegram Settings > My Stars > Subscriptions. You keep your PRO status until the end of the period you already paid for.',
    'Refunds and payment problems: send /paysupport and describe what happened.'
  ].join('\n');
}

async function handleCommand(m, text) {
  const parts = text.split(/\s+/);
  const cmd = parts[0].split('@')[0].toLowerCase();
  const rest = parts.slice(1).join(' ');
  const isAdmin = ADMIN_ID && String(m.from.id) === ADMIN_ID;

  if (cmd === '/start') {
    const extra = PUBLIC_URL
      ? { reply_markup: { inline_keyboard: [[{ text: 'Play', web_app: { url: PUBLIC_URL } }]] } }
      : undefined;
    await safeSend(m.chat.id, 'Welcome to VELVET STACK! Tap the button to play.', extra);
  } else if (cmd === '/terms') {
    await safeSend(m.chat.id, termsText());
  } else if (cmd === '/paysupport') {
    const who = `${m.from.first_name || ''}${m.from.username ? ' @' + m.from.username : ''} (id ${m.from.id})`;
    if (ADMIN_ID) {
      await safeSend(ADMIN_ID,
        `Payment support request from ${who}:\n${rest || '(no message)'}\n\n` +
        `Refund their last payment: /refund ${m.from.id}\nReply to them: /say ${m.from.id} your message`);
      await safeSend(m.chat.id, 'Your request was sent to the owner. You will get a reply here soon. You can add details by sending /paysupport followed by your message.');
    } else {
      console.log('paysupport istegi:', who, rest);
      await safeSend(m.chat.id, 'Please contact the bot owner about your payment. Include the date and amount of the payment.');
    }
  } else if (cmd === '/flags' && isAdmin) {
    const { rows } = await pool.query(
      'SELECT tg_id, score, elapsed_ms, min_ms, reason FROM flagged ORDER BY created_at DESC LIMIT 10');
    await safeSend(m.chat.id, rows.length
      ? 'Last uncounted runs:\n' + rows.map(r =>
          `${r.tg_id}: score ${r.score}, played ${Math.round(r.elapsed_ms / 1000)}s, needs ${Math.round(r.min_ms / 1000)}s (${r.reason})`).join('\n')
      : 'No uncounted runs.');
  } else if (cmd === '/say' && isAdmin) {
    const id = parseInt(parts[1], 10);
    const msg = parts.slice(2).join(' ');
    if (!id || !msg) return safeSend(m.chat.id, 'Usage: /say <user_id> <message>');
    await safeSend(id, msg);
    await safeSend(m.chat.id, 'Sent.');
  } else if (cmd === '/refund' && isAdmin) {
    const uid = parseInt(rest, 10);
    if (!uid) return safeSend(m.chat.id, 'Usage: /refund <user_id>');
    const { rows } = await pool.query(
      'SELECT charge_id, is_first FROM payments WHERE tg_id = $1 ORDER BY created_at DESC', [uid]);
    if (!rows.length) return safeSend(m.chat.id, 'No payments found for ' + uid);
    const report = [];
    try {
      await tgCall('refundStarPayment', { user_id: uid, telegram_payment_charge_id: rows[0].charge_id });
      report.push('Refund sent.');
    } catch (e) {
      return safeSend(m.chat.id, 'Refund failed: ' + e.message);
    }
    const first = rows.find(r => r.is_first);
    if (first) {
      try {
        await tgCall('editUserStarSubscription', {
          user_id: uid, telegram_payment_charge_id: first.charge_id, is_canceled: true
        });
        report.push('Subscription cancelled.');
      } catch (e) {
        report.push('Could not cancel the subscription: ' + e.message);
      }
    }
    await pool.query('UPDATE users SET supporter_until = now() WHERE tg_id = $1', [uid]);
    report.push('PRO removed.');
    await safeSend(m.chat.id, report.join(' '));
    await safeSend(uid, 'Your payment was refunded and your Supporter Pass was cancelled.');
  }
}

async function handleUpdate(u) {
  if (u.pre_checkout_query) {
    await tgCall('answerPreCheckoutQuery', { pre_checkout_query_id: u.pre_checkout_query.id, ok: true });
    return;
  }
  const m = u.message;
  if (!m) return;

  if (m.successful_payment) {
    const sp = m.successful_payment;
    const exp = sp.subscription_expiration_date
      ? new Date(sp.subscription_expiration_date * 1000)
      : new Date(Date.now() + PERIOD_SECONDS * 1000);
    await pool.query(`
      INSERT INTO users (tg_id, nickname, supporter_until) VALUES ($1, $2, $3)
      ON CONFLICT (tg_id) DO UPDATE SET
        supporter_until = GREATEST(COALESCE(users.supporter_until, to_timestamp(0)), EXCLUDED.supporter_until)`,
      [m.from.id, cleanNick(m.from.first_name) || 'Player', exp]);
    await pool.query(
      'INSERT INTO payments (charge_id, tg_id, amount, is_first) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
      [sp.telegram_payment_charge_id, m.from.id, sp.total_amount, !sp.is_recurring || !!sp.is_first_recurring]);
    const renewal = sp.is_recurring && !sp.is_first_recurring;
    await safeSend(m.chat.id, renewal
      ? 'Your Supporter Pass was renewed. Thank you!'
      : 'Thank you! Your Supporter Pass is active. Cancel anytime in Telegram Settings > My Stars > Subscriptions.');
    if (ADMIN_ID) {
      await safeSend(ADMIN_ID, `${renewal ? 'Renewal' : 'New supporter'}: ${m.from.first_name || ''} (id ${m.from.id}), ${sp.total_amount} Stars.`);
    }
    return;
  }

  const text = (m.text || '').trim();
  if (text.startsWith('/')) await handleCommand(m, text);
}

// Odeme mesajlari kaybolmasin diye hata olursa tekrar dener
async function handleWithRetry(u) {
  const critical = Boolean(u.message && u.message.successful_payment);
  const tries = critical ? 6 : 1;
  for (let i = 0; i < tries; i++) {
    try {
      await handleUpdate(u);
      return;
    } catch (e) {
      console.error('update hatasi:', e.message);
      if (critical && i < tries - 1) await sleep(2000 * (i + 1));
    }
  }
  if (critical) {
    const sp = u.message.successful_payment;
    console.error('KRITIK: odeme islenemedi', JSON.stringify({ from: u.message.from.id, sp }));
    if (ADMIN_ID) {
      await safeSend(ADMIN_ID, `URGENT: a payment could not be activated. User id ${u.message.from.id}, charge ${sp.telegram_payment_charge_id}. Check the Railway logs.`);
    }
  }
}

async function pollUpdates() {
  try { await tgCall('deleteWebhook', {}); } catch (e) { console.error(e.message); }
  let offset = 0;
  for (;;) {
    try {
      const updates = await tgCall('getUpdates', {
        offset, timeout: 30, allowed_updates: ['message', 'pre_checkout_query']
      });
      for (const u of updates) {
        offset = u.update_id + 1;
        await handleWithRetry(u);
      }
    } catch (e) {
      console.error('poll hatasi:', e.message);
      await sleep(3000);
    }
  }
}

(async () => {
  await initDb();
  app.listen(PORT, '0.0.0.0', () => console.log('VELVET STACK calisiyor, port', PORT));
  pollUpdates();
})().catch(e => {
  console.error(e);
  process.exit(1);
});
