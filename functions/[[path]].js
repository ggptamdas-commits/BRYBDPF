function publicStatsCacheKey(origin) {
  return new Request(`${origin}/api/stats?edge-cache=v2`);
}

function invalidatePublicStatsCache(origin, ctx) {
  try {
    if (typeof caches !== "undefined" && caches.default) {
      ctx.waitUntil(caches.default.delete(publicStatsCacheKey(origin)));
    }
  } catch (_) {}
}

async function readPublicStatsCache(origin) {
  try {
    if (typeof caches !== "undefined" && caches.default) {
      return await caches.default.match(publicStatsCacheKey(origin));
    }
  } catch (_) {}
  return null;
}

function writePublicStatsCache(origin, ctx, response) {
  try {
    if (typeof caches !== "undefined" && caches.default) {
      ctx.waitUntil(caches.default.put(publicStatsCacheKey(origin), response.clone()));
    }
  } catch (_) {}
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

function html(content, status = 200) {
  return new Response(content, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0",
      "Pragma": "no-cache",
      "Expires": "0"
    }
  });
}

function getClientIP(request) {
  return request.headers.get("CF-Connecting-IP") ||
         request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
         "127.0.0.1";
}

async function hashPassword(password, salt, iterations = 100000) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const derivedKey = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: enc.encode(salt),
      iterations,
      hash: "SHA-256"
    },
    keyMaterial,
    256
  );
  return Array.from(new Uint8Array(derivedKey))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function generateRandomToken(bytes = 32) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(message) {
  const enc = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", enc.encode(message));
  return Array.from(new Uint8Array(hash))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

// Phase 6 hardening (no admin role split, per owner decision 2026-12-30):
// versioned PBKDF2 password hashes, hashed session tokens, web audit log,
// normalized search columns. All additive; legacy rows keep working and are
// upgraded in place on next successful use.
const PBKDF2_ITERATIONS = 100000; // same cost as the pre-Phase-6 PBKDF2 path

function timingSafeEqualStr(a, b) {
  const x = String(a || ""), y = String(b || "");
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

async function hashPasswordVersioned(password) {
  const salt = crypto.randomUUID().replace(/-/g, "");
  const hash = await hashPassword(password, salt, PBKDF2_ITERATIONS);
  return { salt, stored: `pbkdf2-sha256$v1$${PBKDF2_ITERATIONS}$${salt}$${hash}` };
}

// Accepts versioned hashes plus both legacy formats (bare PBKDF2 hex and
// older SHA-256 hex). needsRehash tells the caller to upgrade on login.
async function verifyAdminPassword(password, user) {
  const stored = String(user?.password_hash || "");
  try {
    if (stored.startsWith("pbkdf2-sha256$")) {
      const parts = stored.split("$");
      const iterations = Math.min(200000, Math.max(1, parseInt(parts[2], 10) || PBKDF2_ITERATIONS));
      const computed = await hashPassword(password, parts[3] || user.salt || "", iterations);
      const ok = timingSafeEqualStr(computed, parts[4] || "");
      return { ok, needsRehash: ok && iterations < PBKDF2_ITERATIONS };
    }
    if (user?.salt) {
      const pbkdf2Hash = await hashPassword(password, user.salt, PBKDF2_ITERATIONS);
      if (timingSafeEqualStr(pbkdf2Hash, stored)) return { ok: true, needsRehash: true };
      const sha256Hash = await hashPasswordSHA256(password, user.salt);
      if (timingSafeEqualStr(sha256Hash, stored)) return { ok: true, needsRehash: true };
    }
  } catch (_) {}
  return { ok: false, needsRehash: false };
}

let adminAuditReady = null;
async function ensureAdminAuditLog(env) {
  if (!adminAuditReady) {
    adminAuditReady = (async () => {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS admin_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, admin_id INTEGER, admin_email TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id INTEGER, details TEXT, ip TEXT, created_at TEXT DEFAULT (datetime('now')))").run();
      await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_log(created_at)").run();
    })().catch(error => { adminAuditReady = null; throw error; });
  }
  return adminAuditReady;
}

// Audit writes never block or break the action itself, and callers must pass
// only non-secret details (setting key names, statuses, ids — never values).
async function logAdminAction(env, entry) {
  try {
    await ensureAdminAuditLog(env);
    await env.DB.prepare(
      "INSERT INTO admin_audit_log (admin_id, admin_email, action, entity_type, entity_id, details, ip) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      entry.adminId ?? null,
      entry.adminEmail ? String(entry.adminEmail).slice(0, 160) : null,
      String(entry.action || "unknown").slice(0, 60),
      entry.entityType ? String(entry.entityType).slice(0, 40) : null,
      entry.entityId ?? null,
      JSON.stringify(entry.details || {}).slice(0, 500),
      entry.ip ? String(entry.ip).slice(0, 64) : null
    ).run();
  } catch (_) {}
}

function normalizeSearchText(parts) {
  return normalizeDigits((parts || []).filter(Boolean).join(" "))
    .toLowerCase().replace(/\s+/g, " ").trim().slice(0, 500);
}
function donorSearchNorm(d) {
  return normalizeSearchText([d.name, d.district, d.thana, d.area, d.current_address, d.blood_group, d.phone, normalizePhone(d.phone)]);
}
function requestSearchNorm(r) {
  return normalizeSearchText([r.patient_name, r.requester_name, r.hospital_name, r.location, r.district, r.thana, r.blood_group, r.contact_phone, normalizePhone(r.contact_phone)]);
}
// Bengali digits and +880 forms collapse to the same query as English digits.
function searchQueryNorm(q) {
  const text = normalizeDigits(String(q || "")).trim().toLowerCase().replace(/[%_]/g, "").slice(0, 80);
  const digits = text.replace(/[^0-9]/g, "");
  return { text, phone: digits ? normalizePhone(digits) : "" };
}

const VALID_BLOOD_GROUPS = new Set(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"]);
const normalizeBloodGroup = (v) => String(v || '').replace(/\s+/g, '').toUpperCase();
const normalizeStatus = (v) => String(v || '').trim().toLowerCase();

// Phase 5: RBC compatible donor groups per recipient, in priority order —
// exact group first, same-ABO Rh- next, other compatible groups after, and
// O- (universal donor) last so it is conserved for O- recipients, whose only
// option is O-. Reserve rule (default, pending owner confirmation): when at
// least 5 exact-group donors are ready, only exact donors are matched.
const COMPATIBLE_DONORS = {
  'O-': ['O-'],
  'O+': ['O+', 'O-'],
  'A-': ['A-', 'O-'],
  'A+': ['A+', 'A-', 'O+', 'O-'],
  'B-': ['B-', 'O-'],
  'B+': ['B+', 'B-', 'O+', 'O-'],
  'AB-': ['AB-', 'A-', 'B-', 'O-'],
  'AB+': ['AB+', 'AB-', 'A+', 'B+', 'A-', 'B-', 'O+', 'O-'],
};
const EXACT_RESERVE_THRESHOLD = 5;
const DONOR_GROUP_EXPR = "COALESCE(blood_group_norm, REPLACE(UPPER(TRIM(blood_group)), ' ', ''))";
const DONOR_READY_WHERE = "deleted_at IS NULL AND is_active = 1 AND (is_available = 1 OR (next_available_date IS NOT NULL AND next_available_date <= date('now')))";

function compatibleGroups(recipientGroup) {
  const exact = normalizeBloodGroup(recipientGroup);
  return COMPATIBLE_DONORS[exact] || [exact];
}

// Resolve which donor groups to match for a recipient, applying the reserve
// rule. Returns SQL fragments + binds: `where` (group IN ... + readiness),
// `rankSql` (CASE ordering exact-first), `isCompatibleSql` (1 when the donor
// group differs from the recipient's exact group).
async function compatibleDonorMatch(env, recipientGroup) {
  const exact = normalizeBloodGroup(recipientGroup);
  const all = compatibleGroups(exact);
  let groups = all;
  if (all.length > 1) {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM donors WHERE ${DONOR_GROUP_EXPR} = ? AND ${DONOR_READY_WHERE}`
    ).bind(exact).first();
    if ((row?.c || 0) >= EXACT_RESERVE_THRESHOLD) groups = [exact];
  }
  const placeholders = groups.map(() => '?').join(', ');
  const rankCases = groups.map((_, i) => `WHEN ? THEN ${i}`).join(' ');
  return {
    exact,
    groups,
    where: `${DONOR_GROUP_EXPR} IN (${placeholders}) AND ${DONOR_READY_WHERE}`,
    whereBinds: [...groups],
    rankSql: `(CASE ${DONOR_GROUP_EXPR} ${rankCases} ELSE 99 END)`,
    rankBinds: [...groups],
    isCompatibleSql: `(CASE WHEN ${DONOR_GROUP_EXPR} = ? THEN 0 ELSE 1 END)`,
  };
}
// Read queries use COALESCE(<norm>, <legacy expression>) so rows written
// before Phase 3 (norm column NULL) still match during transition.
const VALID_SUPPORTED_DISTRICTS = new Set(["রংপুর", "নীলফামারী", "দিনাজপুর", "কুড়িগ্রাম", "লালমনিরহাট", "গাইবান্ধা", "ঠাকুরগাঁও", "পঞ্চগড়", "গাজীপুর", "ঢাকা"]);
const VALID_REQUEST_DISTRICTS = VALID_SUPPORTED_DISTRICTS;
const VALID_DHAKA_THANAS = new Set(["সাভার", "আশুলিয়া"]);

async function ensureCaptchaTable(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS captcha_challenges (id TEXT PRIMARY KEY, answer_hash TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT DEFAULT (datetime('now')))").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_captcha_expires ON captcha_challenges(expires_at)").run();
}

async function generateCaptcha(env) {
  const secret = env.CAPTCHA_SECRET;
  if (!secret) throw new Error('CAPTCHA_SECRET is not configured');
  await ensureCaptchaTable(env);
  const num1 = Math.floor(Math.random() * 8) + 2;
  const num2 = Math.floor(Math.random() * 8) + 1;
  const answer = (num1 + num2).toString();
  const id = generateRandomToken(32);
  const answerHash = await sha256Hex(`${id}:${answer}:${secret}`);
  await env.DB.prepare(
    "INSERT INTO captcha_challenges (id, answer_hash, expires_at) VALUES (?, ?, datetime('now', '+10 minutes'))"
  ).bind(id, answerHash).run();
  if (Math.random() < 0.02) {
    await env.DB.prepare("DELETE FROM captcha_challenges WHERE expires_at < datetime('now', '-1 hour')").run().catch(() => {});
  }
  // The token is only a random challenge id; the answer never leaves the server.
  return { question: `${num1} + ${num2} = ?`, token: id };
}

function normalizeDigits(str) {
  if (!str) return "";
  const bn = ["০","১","২","৩","৪","৫","৬","৭","৮","৯"];
  let res = String(str);
  for (let i = 0; i < 10; i++) {
    res = res.replaceAll(bn[i], String(i));
  }
  return res.trim();
}

function normalizePhone(phone) {
  if (!phone) return "";
  let cleaned = normalizeDigits(phone).replace(/[^0-9]/g, "");
  if (cleaned.startsWith("8801") && cleaned.length === 13) {
    cleaned = cleaned.slice(2);
  }
  return cleaned;
}

function isValidPhone(phone) {
  const norm = normalizePhone(phone);
  return /^01[3-9]\d{8}$/.test(norm);
}

// Free-text date/time (user request 2026-12-30: text boxes, not pickers).
// Accepts Bengali digits, DD/MM/YYYY, DD-MM-YYYY, YYYY-MM-DD, month names
// (Bengali/English), আজ/আগামীকাল, and times like সকাল ১০টা / বিকাল ৪টা /
// রাত ৯টা / 10:30 AM / 14:00. Returns normalized "YYYY-MM-DD HH:MM" (BD time).
const BN_MONTHS = { 'জানুয়ারি':1,'ফেব্রুয়ারি':2,'মার্চ':3,'এপ্রিল':4,'মে':5,'জুন':6,'জুলাই':7,'আগস্ট':8,'সেপ্টেম্বর':9,'অক্টোবর':10,'নভেম্বর':11,'ডিসেম্বর':12,
  january:1,february:2,march:3,april:4,may:5,june:6,july:7,august:8,september:9,october:10,november:11,december:12,
  jan:1,feb:2,mar:3,apr:4,jun:6,jul:7,aug:8,sep:9,sept:9,oct:10,nov:11,dec:12 };
function bdToday() { return new Date(Date.now() + 6 * 3600 * 1000); } // UTC+6 wall clock as UTC fields
function parseBnDatePart(text) {
  const t = normalizeDigits(text).trim().toLowerCase();
  if (!t) return null;
  const today = bdToday();
  if (['আজ','আজকে','today'].includes(t)) return { y: today.getUTCFullYear(), mo: today.getUTCMonth() + 1, d: today.getUTCDate() };
  if (['আগামীকাল','আগামিকাল','tomorrow'].includes(t)) { const n = new Date(today.getTime() + 86400000); return { y: n.getUTCFullYear(), mo: n.getUTCMonth() + 1, d: n.getUTCDate() }; }
  let m = t.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})$/);
  if (m) return validYmd(+m[1], +m[2], +m[3]);
  m = t.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})$/);
  if (m) { let y = +m[3]; if (y < 100) y += 2000; return validYmd(y, +m[2], +m[1]); }
  m = t.match(/^(\d{1,2})\s+([^\s,]+)\s*,?\s*(\d{4})$/);
  if (m && BN_MONTHS[m[2]]) return validYmd(+m[3], BN_MONTHS[m[2]], +m[1]);
  m = t.match(/^([^\s,]+)\s+(\d{1,2})\s*,?\s*(\d{4})$/);
  if (m && BN_MONTHS[m[1]]) return validYmd(+m[3], BN_MONTHS[m[1]], +m[2]);
  return null;
}
function validYmd(y, mo, d) {
  if (y < 2020 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) ? { y, mo, d } : null;
}
function parseBnTimePart(text) {
  const raw = normalizeDigits(text).trim().toLowerCase();
  if (!raw) return null;
  if (['এখন','এখনই','জরুরি','now','urgent'].includes(raw)) { const n = bdToday(); return { h: n.getUTCHours(), mi: n.getUTCMinutes() }; }
  const periodMatch = raw.match(/(ভোর|সকাল|দুপুর|বিকাল|বিকেল|সন্ধ্যা|রাত|am|pm)/);
  const period = periodMatch ? periodMatch[1] : '';
  const numMatch = raw.match(/(\d{1,2})(?:\s*[:.]\s*(\d{1,2}))?/);
  if (!numMatch) return null;
  let h = parseInt(numMatch[1], 10);
  let mi = numMatch[2] ? parseInt(numMatch[2], 10) : 0;
  if (!numMatch[2]) { const mm = raw.match(/(\d{1,2})\s*মিনিট/); if (mm) mi = parseInt(mm[1], 10); }
  if (mi > 59) return null;
  if (period === 'pm' || period === 'দুপুর' || period === 'বিকাল' || period === 'বিকেল' || period === 'সন্ধ্যা') { if (h < 12) h += 12; }
  else if (period === 'রাত') { if (h >= 7 && h < 12) h += 12; else if (h === 12) h = 0; }
  else if (period === 'am' || period === 'ভোর') { if (h === 12) h = 0; }
  // সকাল ১২টা means noon; সকাল ১-১১ stays AM. No period: 24h as typed.
  if (h > 23) return null;
  return { h, mi };
}
function parseNeededBy(dateText, timeText, combined) {
  let datePart = String(dateText || '').trim();
  let timePart = String(timeText || '').trim();
  if (!datePart && combined) {
    // Split combined "31/12/2026 সকাল 10টা" / "2026-12-31 10:00": date is the
    // leading token(s); try longest date prefix first.
    const tokens = String(combined).trim().split(/\s+/);
    for (let i = Math.min(3, tokens.length); i >= 1; i--) {
      const cand = tokens.slice(0, i).join(' ');
      if (parseBnDatePart(cand)) { datePart = cand; timePart = tokens.slice(i).join(' '); break; }
    }
    if (!datePart) return { error: 'date' };
  }
  const date = parseBnDatePart(datePart);
  if (!date) return { error: 'date' };
  const today = bdToday();
  const dateUtc = Date.UTC(date.y, date.mo - 1, date.d);
  const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  if (dateUtc < todayUtc) return { error: 'past' };
  const time = parseBnTimePart(timePart);
  if (!time) return { error: 'time' };
  const pad = n => String(n).padStart(2, '0');
  return { normalized: `${date.y}-${pad(date.mo)}-${pad(date.d)} ${pad(time.h)}:${pad(time.mi)}` };
}
function parseLastDonationDate(text) {
  const t = String(text || '').trim();
  if (!t) return { normalized: null };
  const date = parseBnDatePart(t);
  if (!date) return { error: 'date' };
  const today = bdToday();
  if (Date.UTC(date.y, date.mo - 1, date.d) > Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) return { error: 'future' };
  const pad = n => String(n).padStart(2, '0');
  return { normalized: `${date.y}-${pad(date.mo)}-${pad(date.d)}` };
}

async function verifyCaptcha(env, token, userAnswer) {
  try {
    const secret = env.CAPTCHA_SECRET;
    if (!secret) return false;
    if (!token || !userAnswer) return false;
    const id = String(token).trim();
    // Only the current server-side challenge format is accepted; legacy or
    // malformed tokens fail closed.
    if (!/^[a-f0-9]{64}$/.test(id)) return false;
    const normAns = normalizeDigits(userAnswer).trim();
    if (!/^\d+$/.test(normAns)) return false;
    await ensureCaptchaTable(env);
    // Atomically consume the challenge: single-use even under parallel submits.
    const claim = await env.DB.prepare(
      "UPDATE captcha_challenges SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL AND expires_at > datetime('now')"
    ).bind(id).run();
    if (!(claim?.meta?.changes > 0)) return false;
    const row = await env.DB.prepare("SELECT answer_hash FROM captcha_challenges WHERE id = ?").bind(id).first();
    if (!row) return false;
    const expected = await sha256Hex(`${id}:${normAns}:${secret}`);
    return expected === row.answer_hash;
  } catch (e) {
    return false;
  }
}

async function sendTelegramMessageWithFallback(token, uid, messageHtml, inlineButtons) {
  try {
    const res = await telegramFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: uid,
        text: messageHtml,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: inlineButtons }
      })
    });
    if (res.ok) return { ok: true };
    const errData = await res.json().catch(() => ({}));
    const retryAfter = Number(errData?.parameters?.retry_after) || 0;
    if (res.status === 429) {
      return { ok: false, status: 429, retryAfter, error: `HTTP 429: ${String(errData?.description || 'Too Many Requests').slice(0, 180)}` };
    }
    const fallbackRes = await telegramFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: uid,
        text: messageHtml.replace(/<[^>]*>/g, ""),
        disable_web_page_preview: true
      })
    });
    if (fallbackRes.ok) return { ok: true, fallback: true };
    return { ok: false, status: res.status, retryAfter, error: `HTTP ${res.status}: ${String(errData?.description || 'Telegram delivery failed').slice(0, 180)}` };
  } catch (error) {
    return { ok: false, error: String(error?.name === 'AbortError' ? 'Telegram request timed out' : 'Telegram network error').slice(0, 180) };
  }
}

async function sendTelegramAlert(env, requestData, matchedDonors) {
  const delivery = { recipients: 0, textSent: 0, failed: 0 };
  try {
    let token = "";
    let adminUidsStr = "";
    const { results: settings } = await env.DB.prepare(
      "SELECT key, value FROM admin_settings WHERE key IN ('telegram_bot_token', 'telegram_admin_uids')"
    ).all();
    for (const s of settings) {
      if (s.key === "telegram_bot_token") token = s.value;
      if (s.key === "telegram_admin_uids") adminUidsStr = s.value;
    }
    if (!token && env.TELEGRAM_BOT_TOKEN) token = env.TELEGRAM_BOT_TOKEN;
    if (!adminUidsStr && env.TELEGRAM_ADMIN_IDS) adminUidsStr = env.TELEGRAM_ADMIN_IDS;
    const uids = parseTelegramAdminUids(adminUidsStr);
    if (!token || uids.length === 0 || !requestData?.id) return delivery;
    await ensureTelegramTables(env);
    delivery.recipients = uids.length;

    const reqCleanPhone = (requestData.contact_phone || "").replace(/[^0-9]/g, "");
    const reqWaNumber = reqCleanPhone.startsWith("88") ? reqCleanPhone : (reqCleanPhone.startsWith("0") ? "88" + reqCleanPhone : reqCleanPhone);
    const waPatientUrl = `https://wa.me/${reqWaNumber}`;
    const safePatient = escapeHtml(requestData.patient_name || "রোগী");
    const safeBg = escapeHtml(requestData.blood_group);
    const safeDist = escapeHtml(requestData.district || "");
    const safeLoc = escapeHtml(requestData.location);
    const safeNeed = escapeHtml(requestData.needed_by);
    const safeHemoglobin = requestData.hemoglobin_unknown ? "জানা নেই" : escapeHtml(requestData.hemoglobin || "তথ্য নেই");
    const safeReq = escapeHtml(requestData.requester_name || "স্বজন");
    const safeReqPhone = escapeHtml(requestData.contact_phone || "");
    const safeNote = escapeHtml(requestData.note);
    const shownDonors = (matchedDonors || []).slice(0, 5);
    const donorListText = shownDonors.length
      ? shownDonors.map((d, i) => formatTelegramDonor(d, i + 1, true, requestData.blood_group)).join("\n\n") +
        ((matchedDonors.length > shownDonors.length) ? `\n\n<i>আরও ${tgBnNum(matchedDonors.length - shownDonors.length)} জন প্রস্তুত ডোনার আছেন — নিচের “ম্যাচিং ডোনার” বাটনে পুরো তালিকা দেখুন।</i>` : "")
      : "⚠️ <b>এই মুহূর্তে কোনো প্রস্তুত ডোনার পাওয়া যায়নি।</b>\n<i>Pending আবেদন থেকে দায়িত্ব নিয়ে খোঁজ চালিয়ে যান।</i>";
    const messageHtml = `🚨 <b>জরুরি রক্ত প্রয়োজন</b>  •  আবেদন #${requestData.id}\n` +
      `<i>🩸 BRYBDPF — রংপুর ও ঢাকা ব্লাড নেটওয়ার্ক</i>\n${TG_DIVIDER}\n` +
      `🩸 <b>রক্তের গ্রুপ: ${safeBg}</b>   •   💉 <b>${tgBnNum(requestData.units || 1)} ব্যাগ</b>\n` +
      `⏰ <b>কখন লাগবে:</b> ${safeNeed}\n${TG_DIVIDER}\n` +
      `👤 <b>রোগী:</b> ${safePatient}\n` +
      `💁 <b>সমস্যা:</b> ${safeNote || "উল্লেখ নেই"}\n` +
      `🏥 <b>স্থান:</b> ${safeLoc}${safeDist ? `, ${safeDist}` : ""}\n` +
      `🧪 <b>হিমোগ্লোবিন:</b> ${safeHemoglobin}\n${TG_DIVIDER}\n` +
      `☎️ <b>আবেদনকারী:</b> ${safeReq}\n` +
      `📞 <b>মোবাইল:</b> <code>${safeReqPhone}</code>  •  <a href="${waPatientUrl}">💬 WhatsApp করুন</a>\n${TG_DIVIDER}\n` +
      `✅ <b>প্রস্তুত ডোনার (${tgBnNum((matchedDonors || []).length)} জন)</b>\n\n` + donorListText +
      `\n${TG_DIVIDER}\n<i>👇 নিচের বাটন থেকে সরাসরি কাজ শুরু করুন</i>`;
    const inlineButtons = [
      [{ text: "💬 আবেদনকারীকে WhatsApp", url: waPatientUrl }, { text: "🌐 ওয়েবসাইট", url: TG_SITE_URL }],
      [{ text: "🧾 বিস্তারিত ও Claim", callback_data: `cb:req:${requestData.id}:details` }, { text: "🩸 ম্যাচিং ডোনার", callback_data: `cb:req:${requestData.id}:view` }],
      [{ text: "📋 সব Pending আবেদন", callback_data: "cb:pending" }]
    ];

    for (const uid of uids) {
      await env.DB.prepare("INSERT OR IGNORE INTO telegram_alert_deliveries (request_id, admin_uid, status, next_attempt_at) VALUES (?, ?, 'pending', datetime('now'))").bind(requestData.id, uid).run();
      const claim = await env.DB.prepare(`
        UPDATE telegram_alert_deliveries
        SET status = 'sending', attempt_count = attempt_count + 1, last_attempt_at = datetime('now')
        WHERE request_id = ? AND admin_uid = ? AND status NOT IN ('sent', 'dead')
          AND attempt_count < 5
          AND (status != 'sending' OR last_attempt_at IS NULL OR last_attempt_at < datetime('now', '-2 minutes'))
          AND (next_attempt_at IS NULL OR next_attempt_at <= datetime('now'))
      `).bind(requestData.id, uid).run();
      if (!(claim?.meta?.changes > 0)) continue;

      let result = { ok: false, error: 'Telegram delivery failed' };
      // One immediate retry for transient network/5xx only; 429 waits for the
      // scheduled sweep so we never hammer Telegram or burn free-tier CPU.
      for (let attempt = 0; attempt < 2 && !result.ok; attempt++) {
        result = await sendTelegramMessageWithFallback(token, uid, messageHtml, inlineButtons);
        if (!result.ok && result.status === 429) break;
        if (!result.ok && attempt < 1 && (!result.status || result.status >= 500)) {
          await new Promise(resolve => setTimeout(resolve, 500));
        } else break;
      }
      if (result.ok) delivery.textSent += 1;
      else delivery.failed += 1;
      const retryAfterSec = Math.min(Math.max(Number(result.retryAfter) || 0, 0), 3600);
      await env.DB.prepare(`
        UPDATE telegram_alert_deliveries
        SET status = CASE WHEN ? = 'sent' THEN 'sent' WHEN attempt_count >= 5 THEN 'dead' ELSE 'failed' END,
            last_error = ?,
            delivered_at = CASE WHEN ? = 'sent' THEN datetime('now') ELSE delivered_at END,
            next_attempt_at = CASE
              WHEN ? = 'sent' THEN NULL
              WHEN attempt_count >= 5 THEN NULL
              WHEN ? > 0 THEN datetime('now', '+' || ? || ' seconds')
              WHEN attempt_count <= 1 THEN datetime('now', '+5 minutes')
              WHEN attempt_count = 2 THEN datetime('now', '+15 minutes')
              WHEN attempt_count = 3 THEN datetime('now', '+30 minutes')
              ELSE datetime('now', '+60 minutes') END
        WHERE request_id = ? AND admin_uid = ?
      `).bind(result.ok ? 'sent' : 'failed', result.ok ? null : result.error, result.ok ? 'sent' : 'failed', result.ok ? 'sent' : 'failed', retryAfterSec, retryAfterSec, requestData.id, uid).run();
    }
    return delivery;
  } catch (err) {
    console.error("Error sending Telegram alert:", String(err?.message || err).slice(0, 300));
    return delivery;
  }
}

export async function retryPendingTelegramDeliveries(env) {
  try {
    await ensureTelegramTables(env);
    const { results: pending } = await env.DB.prepare(`
      SELECT DISTINCT request_id
      FROM telegram_alert_deliveries
      WHERE status IN ('pending', 'failed') AND attempt_count < 5
        AND (next_attempt_at IS NULL OR next_attempt_at <= datetime('now'))
      ORDER BY request_id ASC LIMIT 5
    `).all();
    for (const row of pending || []) {
      const requestData = await env.DB.prepare(`
        SELECT id, patient_name, blood_group, units, hospital_name, district, thana, location,
          contact_phone, needed_by, requester_name, requester_current_address, note, hemoglobin, hemoglobin_unknown
        FROM blood_requests WHERE id = ?
      `).bind(row.request_id).first();
      if (!requestData) continue;
      const match = await compatibleDonorMatch(env, requestData.blood_group);
      const { results: donors } = await env.DB.prepare(`
        SELECT name, blood_group, blood_group_norm, district, thana, area, current_address, phone,
          (CASE WHEN district = ? AND thana = ? AND ? != '' THEN 1 WHEN district = ? THEN 2 ELSE 3 END) AS proximity_tier,
          ${match.isCompatibleSql} AS is_compatible
        FROM donors
        WHERE ${match.where}
        ORDER BY ${match.rankSql} ASC, proximity_tier ASC, id DESC LIMIT 15
      `).bind(requestData.district, requestData.thana || '', requestData.thana || '', requestData.district, match.exact, ...match.whereBinds, ...match.rankBinds).all();
      await sendTelegramAlert(env, requestData, donors || []);
    }
  } catch (error) {
    console.error('Telegram retry sweep failed:', String(error?.message || error).slice(0, 250));
  }
}

async function alertDeadTelegramDeliveries(env) {
  const summary = { dead: 0, alerted: 0 };
  await ensureTelegramTables(env);
  const { results: dead } = await env.DB.prepare(`
    SELECT request_id, admin_uid, last_error, alert_attempts
    FROM telegram_alert_deliveries
    WHERE status = 'dead' AND alerted_at IS NULL AND COALESCE(alert_attempts, 0) < 12
    ORDER BY last_attempt_at ASC LIMIT 5
  `).all();
  summary.dead = (dead || []).length;
  if (!summary.dead) return summary;
  let token = "";
  let adminUidsStr = "";
  const { results: settings } = await env.DB.prepare(
    "SELECT key, value FROM admin_settings WHERE key IN ('telegram_bot_token', 'telegram_admin_uids')"
  ).all();
  for (const row of settings || []) {
    if (row.key === "telegram_bot_token") token = row.value;
    if (row.key === "telegram_admin_uids") adminUidsStr = row.value;
  }
  if (!token && env.TELEGRAM_BOT_TOKEN) token = env.TELEGRAM_BOT_TOKEN;
  if (!adminUidsStr && env.TELEGRAM_ADMIN_IDS) adminUidsStr = env.TELEGRAM_ADMIN_IDS;
  const uids = parseTelegramAdminUids(adminUidsStr);
  for (const row of dead) {
    // Alert the OTHER admins: the dead recipient may have blocked the bot.
    const recipients = uids.filter(uid => String(uid) !== String(row.admin_uid));
    let delivered = false;
    if (token && recipients.length) {
      const text = tgHeader("⚠️", "Alert পৌঁছায়নি — ব্যবস্থা নিন") + `\n🧾 <b>আবেদন:</b> #${row.request_id}\n👤 <b>Admin:</b> <code>${escapeHtml(row.admin_uid)}</code>\n🔁 <b>চেষ্টা:</b> ৫ বার ব্যর্থ\n❌ <b>কারণ:</b> ${escapeHtml(String(row.last_error || 'অজানা').slice(0, 180))}\n${TG_DIVIDER}\n<i>Admin panel থেকে এই alert আবার পাঠানো (requeue) যাবে।</i>`;
      for (const uid of recipients) {
        const res = await tgSendMessage(token, uid, text).catch(() => null);
        if (res?.ok) { delivered = true; break; }
      }
    }
    await env.DB.prepare(
      "UPDATE telegram_alert_deliveries SET alert_attempts = COALESCE(alert_attempts, 0) + 1, alerted_at = CASE WHEN ? THEN datetime('now') ELSE alerted_at END WHERE request_id = ? AND admin_uid = ?"
    ).bind(delivered ? 1 : 0, row.request_id, row.admin_uid).run();
    if (delivered) summary.alerted += 1;
  }
  return summary;
}

export async function runTelegramMaintenance(env) {
  const summary = { retried: true, dead: 0, alerted: 0, cleaned: 0 };
  await ensureTelegramTables(env);
  await ensureOptionalFields(env).catch(() => {});
  await retryPendingTelegramDeliveries(env);
  const deadSummary = await alertDeadTelegramDeliveries(env).catch(error => {
    console.error('Dead delivery alert failed:', String(error?.message || error).slice(0, 250));
    return { dead: 0, alerted: 0 };
  });
  summary.dead = deadSummary.dead;
  summary.alerted = deadSummary.alerted;
  // Bounded cleanup: expired operational rows only, capped per run so a
  // backlog can never turn into a free-tier write burst. User data tables
  // (donors, blood_requests, admins, deliveries) are never cleaned here.
  const cleanups = [
    "DELETE FROM sessions WHERE rowid IN (SELECT rowid FROM sessions WHERE expires_at < datetime('now') LIMIT 500)",
    "DELETE FROM admin_sessions WHERE rowid IN (SELECT rowid FROM admin_sessions WHERE expires_at < datetime('now') LIMIT 500)",
    "DELETE FROM rate_limits WHERE rowid IN (SELECT rowid FROM rate_limits WHERE created_at < datetime('now', '-2 hours') LIMIT 500)",
    "DELETE FROM telegram_update_receipts WHERE rowid IN (SELECT rowid FROM telegram_update_receipts WHERE status = 'done' AND COALESCE(processed_at, received_at) < datetime('now', '-7 days') LIMIT 500)",
    "DELETE FROM captcha_challenges WHERE rowid IN (SELECT rowid FROM captcha_challenges WHERE expires_at < datetime('now') LIMIT 500)",
    "DELETE FROM bot_admin_states WHERE rowid IN (SELECT rowid FROM bot_admin_states WHERE updated_at < datetime('now', '-1 day') LIMIT 500)",
    "DELETE FROM admin_audit_log WHERE rowid IN (SELECT rowid FROM admin_audit_log WHERE created_at < datetime('now', '-180 days') LIMIT 500)"
  ];
  for (const sql of cleanups) {
    const res = await env.DB.prepare(sql).run().catch(() => null);
    summary.cleaned += Number(res?.meta?.changes) || 0;
  }
  return summary;
}

function sqliteExpiry(days) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

function sessionNotExpired(expiresAt) {
  if (!expiresAt) return false;
  const raw = String(expiresAt).trim();
  const parsed = Date.parse(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z');
  return Number.isFinite(parsed) && parsed > Date.now();
}

async function getAuthenticatedAdmin(request, env) {
  try {
    const authHeader = request.headers.get("Authorization");
    let token = "";
    if (authHeader && authHeader.startsWith("Bearer ")) {
      token = authHeader.substring(7).trim();
    } else {
      const cookie = request.headers.get("Cookie") || "";
      const match = cookie.match(/brybdpf_session=([a-f0-9\-]+)/i);
      if (match) token = match[1];
    }
    if (!token) return null;

    // Phase 6: sessions are stored as SHA-256 hashes. Legacy plaintext rows
    // still authenticate once and are upgraded to the hash in place.
    const tokenHash = await sha256Hex(token);
    const revoke = async () => {
      await env.DB.prepare("DELETE FROM sessions WHERE token IN (?, ?)").bind(tokenHash, token).run().catch(() => {});
      await env.DB.prepare("DELETE FROM admin_sessions WHERE token IN (?, ?)").bind(tokenHash, token).run().catch(() => {});
    };
    const findSession = async (table, columns) => {
      const row = await env.DB.prepare(
        `SELECT ${columns}, token FROM ${table} WHERE token IN (?, ?)`
      ).bind(tokenHash, token).first();
      if (row && row.token === token && token !== tokenHash) {
        await env.DB.prepare("UPDATE sessions SET token = ? WHERE token = ?").bind(tokenHash, token).run().catch(() => {});
        await env.DB.prepare("UPDATE admin_sessions SET token = ? WHERE token = ?").bind(tokenHash, token).run().catch(() => {});
      }
      return row;
    };

    try {
      const s = await findSession("sessions", "admin_email, expires_at");
      if (s) {
        if (!sessionNotExpired(s.expires_at)) { await revoke(); return null; }
        const admin = await env.DB.prepare(
          "SELECT id, email, role FROM admins WHERE LOWER(email) = LOWER(?)"
        ).bind(s.admin_email).first();
        if (!admin) { await revoke(); return null; }
        admin.admin_email = admin.email;
        return admin;
      }
    } catch(e) {}

    try {
      const s2 = await findSession("admin_sessions", "admin_id, expires_at");
      if (s2) {
        if (!sessionNotExpired(s2.expires_at)) { await revoke(); return null; }
        const admin = await env.DB.prepare(
          "SELECT id, email, role FROM admins WHERE id = ?"
        ).bind(s2.admin_id).first();
        if (!admin) { await revoke(); return null; }
        admin.admin_email = admin.email;
        return admin;
      }
    } catch(e) {}

    return null;
  } catch (err) {
    console.error("Auth admin error:", String(err?.message || err).slice(0, 200));
    return null;
  }
}

const TELEGRAM_WEBHOOK_SECRET_KEY = "telegram_webhook_secret";

// The Telegram webhook must only ever point at the production origin. Preview
// deployments (*.brybdpf.pages.dev) fail this exact-match check, so testing
// on preview can never steal the production bot's webhook.
export function isProductionOrigin(origin, env) {
  const allowed = new Set(["https://brybdpf.pages.dev"]);
  const configured = String(env?.PUBLIC_ORIGIN || "").trim().replace(/\/$/, "");
  if (configured) allowed.add(configured);
  return allowed.has(String(origin || "").trim().replace(/\/$/, ""));
}
const HTML_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com; font-src 'self' https://fonts.gstatic.com https://cdnjs.cloudflare.com data:; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
let telegramTablesReady = null;
let optionalFieldsReady = null;
async function ensureOptionalFields(env) {
  if (!optionalFieldsReady) {
    const addColumn = async (sql) => {
      try {
        await env.DB.prepare(sql).run();
      } catch (error) {
        const message = String(error?.message || error).toLowerCase();
        if (!message.includes('duplicate column') && !message.includes('already exists')) throw error;
      }
    };
    optionalFieldsReady = (async () => {
      await addColumn("ALTER TABLE donors ADD COLUMN current_address TEXT NOT NULL DEFAULT ''");
      await addColumn("ALTER TABLE blood_requests ADD COLUMN hemoglobin TEXT");
      await addColumn("ALTER TABLE blood_requests ADD COLUMN hemoglobin_unknown INTEGER NOT NULL DEFAULT 0");
      await addColumn("ALTER TABLE blood_requests ADD COLUMN requester_current_address TEXT");
      await addColumn("ALTER TABLE donors ADD COLUMN deleted_at TEXT");
      await addColumn("ALTER TABLE donors ADD COLUMN blood_group_norm TEXT");
      await addColumn("ALTER TABLE blood_requests ADD COLUMN blood_group_norm TEXT");
      await addColumn("ALTER TABLE blood_requests ADD COLUMN status_norm TEXT");
      await addColumn("ALTER TABLE donors ADD COLUMN search_norm TEXT");
      await addColumn("ALTER TABLE donors ADD COLUMN phone_norm TEXT");
      await addColumn("ALTER TABLE blood_requests ADD COLUMN search_norm TEXT");
      await addColumn("ALTER TABLE blood_requests ADD COLUMN phone_norm TEXT");
      await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_donors_phone_norm ON donors(phone_norm)").run();
      await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_requests_phone_norm ON blood_requests(phone_norm)").run();
      await ensureAdminAuditLog(env);
      // One-time backfill of rows written before Phase 6 (NULL-guarded, so
      // later cold starts match zero rows). SQL lower() folds ASCII only;
      // Bengali text is already case-free and phones are stored normalized.
      await env.DB.prepare("UPDATE donors SET phone_norm = CASE WHEN phone LIKE '8801%' AND length(phone) = 13 THEN substr(phone, 3) ELSE phone END WHERE phone_norm IS NULL").run();
      await env.DB.prepare("UPDATE donors SET search_norm = lower(coalesce(name,'') || ' ' || coalesce(district,'') || ' ' || coalesce(thana,'') || ' ' || coalesce(area,'') || ' ' || coalesce(current_address,'') || ' ' || coalesce(blood_group,'') || ' ' || coalesce(phone,'')) WHERE search_norm IS NULL").run();
      await env.DB.prepare("UPDATE blood_requests SET phone_norm = CASE WHEN contact_phone LIKE '8801%' AND length(contact_phone) = 13 THEN substr(contact_phone, 3) ELSE contact_phone END WHERE phone_norm IS NULL").run();
      await env.DB.prepare("UPDATE blood_requests SET search_norm = lower(coalesce(patient_name,'') || ' ' || coalesce(requester_name,'') || ' ' || coalesce(hospital_name,'') || ' ' || coalesce(location,'') || ' ' || coalesce(district,'') || ' ' || coalesce(thana,'') || ' ' || coalesce(blood_group,'') || ' ' || coalesce(contact_phone,'')) WHERE search_norm IS NULL").run();
      await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_rate_limits_key_created ON rate_limits(key, created_at)").run();
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS captcha_challenges (id TEXT PRIMARY KEY, answer_hash TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT DEFAULT (datetime('now')))").run();
      await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_captcha_expires ON captcha_challenges(expires_at)").run();
    })().catch(error => { optionalFieldsReady = null; throw error; });
  }
  return optionalFieldsReady;
}
async function ensureTelegramTables(env) {
  if (!telegramTablesReady) {
    const addColumn = async (sql) => {
      try {
        await env.DB.prepare(sql).run();
      } catch (error) {
        const message = String(error?.message || error).toLowerCase();
        if (!message.includes('duplicate column') && !message.includes('already exists')) throw error;
      }
    };
    telegramTablesReady = (async () => {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS bot_admin_states (admin_uid TEXT PRIMARY KEY, state TEXT, data TEXT, updated_at TEXT DEFAULT (datetime('now')) )").run();
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS telegram_update_receipts (update_id INTEGER PRIMARY KEY, received_at TEXT DEFAULT (datetime('now')), status TEXT NOT NULL DEFAULT 'done', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, processed_at TEXT, updated_at TEXT)").run();
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS telegram_alert_claims (request_id INTEGER PRIMARY KEY, claimed_at TEXT DEFAULT (datetime('now')) )").run();
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS telegram_alert_deliveries (request_id INTEGER NOT NULL, admin_uid TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempt_count INTEGER NOT NULL DEFAULT 0, last_error TEXT, last_attempt_at TEXT, next_attempt_at TEXT, delivered_at TEXT, alerted_at TEXT, alert_attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (request_id, admin_uid))").run();
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS telegram_request_claims (request_id INTEGER PRIMARY KEY, admin_uid TEXT NOT NULL, claimed_at TEXT DEFAULT (datetime('now')) )").run();
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS telegram_admin_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, admin_uid TEXT NOT NULL, action TEXT NOT NULL, entity_type TEXT, entity_id INTEGER, details TEXT, created_at TEXT DEFAULT (datetime('now')) )").run();
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS donation_events (id INTEGER PRIMARY KEY AUTOINCREMENT, donor_id INTEGER NOT NULL, donation_date TEXT NOT NULL, admin_uid TEXT, created_at TEXT DEFAULT (datetime('now')), UNIQUE(donor_id, donation_date))").run();
      // Additive columns for databases created before Phase 2.
      await addColumn("ALTER TABLE telegram_update_receipts ADD COLUMN status TEXT NOT NULL DEFAULT 'done'");
      await addColumn("ALTER TABLE telegram_update_receipts ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
      await addColumn("ALTER TABLE telegram_update_receipts ADD COLUMN last_error TEXT");
      await addColumn("ALTER TABLE telegram_update_receipts ADD COLUMN processed_at TEXT");
      await addColumn("ALTER TABLE telegram_update_receipts ADD COLUMN updated_at TEXT");
      await addColumn("ALTER TABLE telegram_alert_deliveries ADD COLUMN alerted_at TEXT");
      await addColumn("ALTER TABLE telegram_alert_deliveries ADD COLUMN alert_attempts INTEGER NOT NULL DEFAULT 0");
      await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_tg_audit_created ON telegram_admin_audit(created_at)").run();
      await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_tg_receipt_status ON telegram_update_receipts(status, updated_at)").run();
      await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_tg_delivery_status ON telegram_alert_deliveries(status, next_attempt_at)").run();
    })().catch(error => { telegramTablesReady = null; throw error; });
  }
  return telegramTablesReady;
}

async function recordTelegramAudit(env, adminUid, action, entityType = null, entityId = null, details = '') {
  try {
    await env.DB.prepare("INSERT INTO telegram_admin_audit (admin_uid, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?)")
      .bind(String(adminUid), String(action), entityType, entityId === null ? null : Number(entityId), String(details || '').slice(0, 500)).run();
  } catch (error) {
    console.error('Telegram audit error:', error);
  }
}

async function isRateLimited(env, key, limit, windowMinutes, record = true) {
  // Cutoff and created_at must share the SQLite datetime format; comparing an
  // ISO cutoff against SQLite timestamps silently counted nothing.
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM rate_limits WHERE key = ? AND created_at > datetime('now', '-' || ? || ' minutes')"
  ).bind(key, windowMinutes).first();
  if ((row?.count || 0) >= limit) return true;
  if (record) await recordRateLimit(env, key);
  return false;
}

async function recordRateLimit(env, key) {
  await env.DB.prepare("INSERT INTO rate_limits (key, created_at) VALUES (?, datetime('now'))").bind(key).run();
  if (Math.random() < 0.01) {
    await env.DB.prepare("DELETE FROM rate_limits WHERE created_at < datetime('now', '-2 hours')").run().catch(() => {});
  }
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// ── Telegram bot UI design system ──────────────────────────────
// One header style, one divider, Bengali labels everywhere. All
// callback_data values stay unchanged so buttons in old messages
// keep working.
const TG_DIVIDER = "━━━━━━━━━━━━━━━━━━━━";
const TG_SITE_URL = "https://brybdpf.pages.dev";
function tgHeader(icon, title, subtitle = "") {
  return `${icon} <b>${title}</b>\n<i>🩸 BRYBDPF — রংপুর ও ঢাকা ব্লাড নেটওয়ার্ক</i>` +
    (subtitle ? `\n${subtitle}` : "") + `\n${TG_DIVIDER}`;
}
function tgBnNum(value) {
  return String(value ?? 0).replace(/\d/g, d => "০১২৩৪৫৬৭৮৯"[Number(d)]);
}
function tgStatusBn(status) {
  return { Pending: "অপেক্ষমাণ", Matched: "ডোনার মিলেছে", Fulfilled: "সম্পন্ন", Closed: "বন্ধ" }[String(status || "Pending")] || String(status || "অপেক্ষমাণ");
}
function tgUrgencyBn(urgency) {
  return String(urgency || "urgent").toLowerCase() === "urgent" ? "🚨 জরুরি" : "🟡 সাধারণ";
}
function tgBackRow() {
  return [{ text: "🏠 মূল মেনু", callback_data: "cb:menu" }];
}

function truncateTelegramText(value, max = 180) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatTelegramDonor(donor, index = null, proximity = true, recipientGroup = null) {
  const cleanPhone = String(donor.phone || '').replace(/[^0-9]/g, '');
  const waNumber = cleanPhone.startsWith('88') ? cleanPhone : (cleanPhone.startsWith('0') ? `88${cleanPhone}` : cleanPhone);
  const waUrl = `https://wa.me/${waNumber}`;
  const currentAddress = truncateTelegramText(donor.current_address || 'ঠিকানা দেওয়া নেই');
  const permanentAddress = truncateTelegramText([donor.area, donor.thana, donor.district].filter(Boolean).filter((value, i, values) => values.indexOf(value) === i).join(', ') || 'ঠিকানা দেওয়া নেই');
  const tier = proximity
    ? (donor.proximity_tier === 1 ? '🎯 একই থানা' : donor.proximity_tier === 2 ? '📍 একই জেলা' : '🌐 নিকটবর্তী এলাকা')
    : '';
  const number = index === null ? '' : `${tgBnNum(index)}. `;
  const donorGroup = normalizeBloodGroup(donor.blood_group_norm || donor.blood_group) || '—';
  const isCompatible = recipientGroup && donorGroup !== '—' && donorGroup !== normalizeBloodGroup(recipientGroup);
  const groupLabel = isCompatible ? `🔄 <b>${escapeHtml(donorGroup)}</b> (compatible)` : `🩸 <b>${escapeHtml(donorGroup)}</b>`;
  return `${number}<b>${escapeHtml(truncateTelegramText(donor.name || 'নাম দেওয়া নেই', 100))}</b> — ${groupLabel}` +
    (tier ? `\n   ${tier}` : '') +
    `\n   📍 এলাকা: ${escapeHtml(permanentAddress)}` +
    `\n   🏠 বর্তমান: ${escapeHtml(currentAddress)}` +
    `\n   📞 <code>${escapeHtml(donor.phone || cleanPhone || 'নম্বর নেই')}</code>  •  <a href="${waUrl}">💬 WhatsApp করুন</a>`;
}

function escapeXml(str) {
  return String(str ?? '').replace(/[<>&'\"]/g, ch => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[ch]));
}

function parseTelegramAdminEntries(value) {
  let parsed = null;
  try { parsed = JSON.parse(String(value || '')); } catch (_) {}
  const raw = Array.isArray(parsed) ? parsed : String(value || '').split(/[\s,;]+/).filter(Boolean);
  const seen = new Set();
  return raw.map(entry => {
    const id = typeof entry === 'string' ? entry.trim() : String(entry?.id ?? entry?.uid ?? '').trim();
    const name = typeof entry === 'string' ? '' : String(entry?.name ?? '').trim();
    return { id, name };
  }).filter(entry => /^-?\d+$/.test(entry.id) && !seen.has(entry.id) && seen.add(entry.id));
}

function parseTelegramAdminUids(value) {
  return parseTelegramAdminEntries(value).map(entry => entry.id);
}

async function telegramFetch(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function tgSendMessage(token, chatId, text, inlineKeyboard = null, parseMode = "HTML") {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: parseMode,
    disable_web_page_preview: true
  };
  if (inlineKeyboard) {
    payload.reply_markup = { inline_keyboard: inlineKeyboard };
  }
  return telegramFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
}

async function tgEditMessage(token, chatId, messageId, text, inlineKeyboard = null, parseMode = "HTML") {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text,
    disable_web_page_preview: true
  };
  if (parseMode) payload.parse_mode = parseMode;
  if (inlineKeyboard) {
    payload.reply_markup = { inline_keyboard: inlineKeyboard };
  }
  try {
    let res = await telegramFetch(`https://api.telegram.org/bot${token}/editMessageText`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      return await tgSendMessage(token, chatId, text, inlineKeyboard, parseMode);
    }
    return res;
  } catch (e) {
    return tgSendMessage(token, chatId, text, inlineKeyboard, parseMode);
  }
}

async function tgAnswerCallback(token, callbackQueryId, text = null) {
  if (!callbackQueryId) return;
  try {
    const payload = { callback_query_id: callbackQueryId };
    if (text) payload.text = text;
    return await telegramFetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
  } catch (e) {}
}

async function tgSendOrEdit(token, chatId, messageId, text, replyMarkup, isCallback) {
  if (isCallback && messageId) {
    return tgEditMessage(token, chatId, messageId, text, replyMarkup);
  }
  return tgSendMessage(token, chatId, text, replyMarkup);
}

function getMainAdminReplyKeyboard() {
  return {
    keyboard: [
      [{ text: "⚡ অপারেশন ড্যাশবোর্ড" }, { text: "📊 পরিসংখ্যান" }],
      [{ text: "🩸 গ্রুপভিত্তিক ডোনার" }, { text: "📋 পেন্ডিং রিকোয়েস্ট" }],
      [{ text: "💉 রক্তদান সম্পন্ন" }, { text: "🔍 ডোনার সার্চ / অ্যাকশন" }],
      [{ text: "ℹ️ কীভাবে ব্যবহার করবেন" }, { text: "🔄 রিফ্রেশ মেনু" }]
    ],
    resize_keyboard: true,
    is_persistent: true
  };
}

function getMainAdminKeyboard() {
  return [
    [
      { text: "⚡ ড্যাশবোর্ড", callback_data: "cb:ops" },
      { text: "📊 পরিসংখ্যান", callback_data: "cb:stats" }
    ],
    [
      { text: "🩸 গ্রুপভিত্তিক ডোনার", callback_data: "cb:groups" },
      { text: "📋 Pending আবেদন", callback_data: "cb:pending" }
    ],
    [
      { text: "💉 রক্তদান সম্পন্ন করুন", callback_data: "cb:mark_donation" },
      { text: "🔍 ডোনার খুঁজুন", callback_data: "cb:donor_search" }
    ],
    [
      { text: "ℹ️ নির্দেশিকা", callback_data: "cb:help" },
      { text: "🌐 ওয়েবসাইট খুলুন", url: TG_SITE_URL }
    ]
  ];
}

async function handleTelegramUpdate(update, env, ctx, publicOrigin = null) {
  let token = "";
  let chatId = null;
  try {
    let adminUidsStr = "";

    await ensureTelegramTables(env);

    const { results: settings } = await env.DB.prepare(
      "SELECT key, value FROM admin_settings WHERE key IN ('telegram_bot_token', 'telegram_admin_uids')"
    ).all();

    for (const s of settings) {
      if (s.key === "telegram_bot_token") token = s.value;
      if (s.key === "telegram_admin_uids") adminUidsStr = s.value;
    }

    if (!token && env.TELEGRAM_BOT_TOKEN) token = env.TELEGRAM_BOT_TOKEN;
    if (!adminUidsStr && env.TELEGRAM_ADMIN_IDS) adminUidsStr = env.TELEGRAM_ADMIN_IDS;

    if (!token) return;

    const allowedUids = parseTelegramAdminUids(adminUidsStr);

    const renderMenu = async (targetChatId, targetMsgId, isCb) => {
      const [pendingRes, urgentRes, readyRes] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) AS c FROM blood_requests WHERE COALESCE(status_norm, LOWER(TRIM(status))) IN ('pending', 'matched')").first(),
        env.DB.prepare("SELECT COUNT(*) AS c FROM blood_requests WHERE COALESCE(status_norm, LOWER(TRIM(status))) IN ('pending', 'matched') AND LOWER(COALESCE(urgency, 'urgent')) = 'urgent'").first(),
        env.DB.prepare("SELECT COUNT(*) AS c FROM donors WHERE deleted_at IS NULL AND is_active = 1 AND (is_available = 1 OR (next_available_date IS NOT NULL AND next_available_date <= date('now')))").first()
      ]);
      const text = tgHeader("👋", "স্বাগতম, Admin") + `\n` +
        `🚨 জরুরি আবেদন: <b>${tgBnNum(urgentRes?.c || 0)}টি</b>   •   📋 Pending: <b>${tgBnNum(pendingRes?.c || 0)}টি</b>\n` +
        `✅ প্রস্তুত ডোনার: <b>${tgBnNum(readyRes?.c || 0)} জন</b>\n${TG_DIVIDER}\n` +
        `<i>কী করতে চান, নিচ থেকে বেছে নিন 👇</i>`;
      return tgSendOrEdit(token, targetChatId, targetMsgId, text, getMainAdminKeyboard(), isCb);
    };

    const renderStats = async (targetChatId, targetMsgId, isCb) => {
      const [donorsRes, availRes, reqRes, pendingRes] = await Promise.all([
        env.DB.prepare("SELECT count(*) as count FROM donors WHERE deleted_at IS NULL").first(),
        env.DB.prepare("SELECT count(*) as count FROM donors WHERE (is_available = 1 OR (next_available_date IS NOT NULL AND next_available_date <= date('now'))) AND is_active = 1").first(),
        env.DB.prepare("SELECT count(*) as count FROM blood_requests").first(),
        env.DB.prepare("SELECT count(*) as count FROM blood_requests WHERE COALESCE(status_norm, LOWER(TRIM(status))) IN ('pending', 'matched')").first()
      ]);

      const total = donorsRes?.count || 0;
      const avail = availRes?.count || 0;
      const onHold = total - avail;

      const text = tgHeader("📊", "পরিসংখ্যান") + `\n` +
        `👥 মোট নিবন্ধিত ডোনার: <b>${tgBnNum(total)} জন</b>\n` +
        `✅ রক্তদানে প্রস্তুত: <b>${tgBnNum(avail)} জন</b>\n` +
        `⏸️ বিশ্রামে / নিষ্ক্রিয়: <b>${tgBnNum(onHold)} জন</b>\n${TG_DIVIDER}\n` +
        `📋 মোট রক্তের আবেদন: <b>${tgBnNum(reqRes?.count || 0)}টি</b>\n` +
        `⏳ অপেক্ষমাণ আবেদন: <b>${tgBnNum(pendingRes?.count || 0)}টি</b>`;

      const kb = [
        [{ text: "🩸 গ্রুপ অনুযায়ী ডোনার দেখুন", callback_data: "cb:groups" }],
        tgBackRow()
      ];

      return tgSendOrEdit(token, targetChatId, targetMsgId, text, kb, isCb);
    };

    const renderOperations = async (targetChatId, targetMsgId, isCb) => {
      const [pending, urgent, today, fulfilled, claims, groups] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) AS c FROM blood_requests WHERE COALESCE(status_norm, LOWER(TRIM(status))) IN ('pending', 'matched')").first(),
        env.DB.prepare("SELECT COUNT(*) AS c FROM blood_requests WHERE COALESCE(status_norm, LOWER(TRIM(status))) IN ('pending', 'matched') AND LOWER(COALESCE(urgency, 'urgent')) = 'urgent'").first(),
        env.DB.prepare("SELECT COUNT(*) AS c FROM blood_requests WHERE created_at >= date('now') AND created_at < date('now', '+1 day')").first(),
        env.DB.prepare("SELECT COUNT(*) AS c FROM blood_requests WHERE COALESCE(status_norm, LOWER(TRIM(status))) = 'fulfilled' AND created_at >= date('now') AND created_at < date('now', '+1 day')").first(),
        env.DB.prepare("SELECT COUNT(*) AS c FROM telegram_request_claims c JOIN blood_requests r ON r.id = c.request_id WHERE COALESCE(r.status_norm, LOWER(TRIM(r.status))) IN ('pending', 'matched')").first(),
        env.DB.prepare("SELECT blood_group, COUNT(*) AS c FROM donors WHERE is_active = 1 AND (is_available = 1 OR (next_available_date IS NOT NULL AND next_available_date <= date('now'))) GROUP BY blood_group ORDER BY c DESC").all()
      ]);
      const groupLine = (groups.results || []).slice(0, 8).map(g => `${escapeHtml(g.blood_group)}: <b>${g.c}</b>`).join('  •  ') || 'এখনও কোনো ডাটা নেই';
      const text = tgHeader("⚡", "অপারেশন ড্যাশবোর্ড") + `\n` +
        `🚨 জরুরি Pending: <b>${tgBnNum(urgent?.c || 0)}টি</b>\n` +
        `📋 মোট সক্রিয় আবেদন: <b>${tgBnNum(pending?.c || 0)}টি</b>\n` +
        `🙋 Claim করা আবেদন: <b>${tgBnNum(claims?.c || 0)}টি</b>\n${TG_DIVIDER}\n` +
        `📅 আজকের নতুন আবেদন: <b>${tgBnNum(today?.c || 0)}টি</b>\n` +
        `✅ আজ সম্পন্ন: <b>${tgBnNum(fulfilled?.c || 0)}টি</b>\n${TG_DIVIDER}\n` +
        `🩸 <b>প্রস্তুত ডোনার (গ্রুপ অনুযায়ী)</b>\n${groupLine}`;
      const kb = [
        [{ text: '🚨 Pending আবেদন দেখুন', callback_data: 'cb:pending' }, { text: '📊 পরিসংখ্যান', callback_data: 'cb:stats' }],
        [{ text: '🧾 Admin কার্যকলাপ', callback_data: 'cb:audit' }],
        [{ text: '🔄 হালনাগাদ করুন', callback_data: 'cb:ops' }, { text: '🏠 মূল মেনু', callback_data: 'cb:menu' }]
      ];
      return tgSendOrEdit(token, targetChatId, targetMsgId, text, kb, isCb);
    };

    const renderAudit = async (targetChatId, targetMsgId, isCb) => {
      const { results } = await env.DB.prepare("SELECT admin_uid, action, entity_type, entity_id, details, created_at FROM telegram_admin_audit ORDER BY id DESC LIMIT 10").all();
      const rows = results || [];
      const text = tgHeader("🧾", "Admin কার্যকলাপ", "<i>সাম্প্রতিক ১০টি কাজ</i>") + `\n` + (rows.length ? rows.map((r, i) => `${tgBnNum(i + 1)}. <b>${escapeHtml(r.action)}</b>${r.entity_id ? ` — #${r.entity_id}` : ''}\n   👤 Admin <code>${escapeHtml(r.admin_uid)}</code> • 🕒 ${escapeHtml(r.created_at || '')}${r.details ? `\n   📝 ${escapeHtml(r.details)}` : ''}`).join('\n\n') : 'এখনও কোনো কার্যকলাপের রেকর্ড নেই।');
      return tgSendOrEdit(token, targetChatId, targetMsgId, text, [[{ text: '🔄 হালনাগাদ করুন', callback_data: 'cb:audit' }, { text: '⚡ ড্যাশবোর্ড', callback_data: 'cb:ops' }], tgBackRow()], isCb);
    };

    const renderHelp = async (targetChatId, targetMsgId, isCb) => {
      const text = tgHeader("ℹ️", "ব্যবহার নির্দেশিকা") + `\n` +
        `<b>১. নতুন আবেদন সামলানো</b>\n📋 Pending আবেদন → আবেদন খুলুন → 🙋 Claim করুন → 🩸 ম্যাচিং ডোনার দেখে যোগাযোগ করুন → কাজ শেষে ✅ সম্পন্ন করুন।\n\n` +
        `<b>২. রক্তদান সম্পন্ন করা</b>\n💉 রক্তদান সম্পন্ন করুন → ডোনারের ১১ ডিজিটের মোবাইল নম্বর পাঠান → নাম ও গ্রুপ যাচাই করে ✅ নিশ্চিত করুন।\n<i>নারী ডোনার ৪ মাস, অন্যরা ৩ মাস বিশ্রামে থাকবেন।</i>\n\n` +
        `<b>৩. ডোনার খোঁজা</b>\n🩸 গ্রুপ অনুযায়ী তালিকা, অথবা 🔍 সার্চে নাম, মোবাইল, জেলা, এলাকা বা গ্রুপ (যেমন <code>A+</code>) লিখুন।\n${TG_DIVIDER}\n` +
        `<b>⌨️ কমান্ড</b>\n/start — মূল মেনু  •  /help — নির্দেশিকা\n/stats — পরিসংখ্যান  •  /groups — গ্রুপের ডোনার\n${TG_DIVIDER}\n` +
        `🔐 এই bot শুধু অনুমোদিত Admin-দের জন্য।`;
      return tgSendOrEdit(token, targetChatId, targetMsgId, text, [[{ text: '⚡ ড্যাশবোর্ড', callback_data: 'cb:ops' }, { text: '📋 Pending আবেদন', callback_data: 'cb:pending' }], tgBackRow()], isCb);
    };

    const renderRequestDetails = async (targetChatId, targetMsgId, requestId, adminUid, isCb) => {
      const req = await env.DB.prepare("SELECT id, patient_name, blood_group, units, hospital_name, district, thana, location, contact_phone, urgency, needed_by, note, status, requester_name, requester_current_address, hemoglobin, hemoglobin_unknown, created_at FROM blood_requests WHERE id = ?").bind(requestId).first();
      if (!req) return tgSendOrEdit(token, targetChatId, targetMsgId, tgHeader('❌', 'আবেদনটি পাওয়া যায়নি') + '\n<i>হয়তো এটি মুছে গেছে বা নম্বরটি ভুল।</i>', [[{ text: '📋 Pending আবেদন', callback_data: 'cb:pending' }], tgBackRow()], isCb);
      const claim = await env.DB.prepare("SELECT admin_uid, claimed_at FROM telegram_request_claims WHERE request_id = ?").bind(requestId).first();
      const status = String(req.status || 'Pending');
      const locationParts = [req.hospital_name, req.location, req.thana, req.district].filter(Boolean).map(value => String(value).trim()).filter((value, i, values) => values.indexOf(value) === i);
      const location = locationParts.map(escapeHtml).join(', ');
      const reqPhoneClean = String(req.contact_phone || '').replace(/[^0-9]/g, '');
      const reqWa = `https://wa.me/${reqPhoneClean.startsWith('88') ? reqPhoneClean : '88' + reqPhoneClean}`;
      const text = tgHeader("🧾", `আবেদন #${req.id} — বিস্তারিত`) + `\n` +
        `🩸 <b>রক্তের গ্রুপ: ${escapeHtml(req.blood_group)}</b>  •  💉 ${tgBnNum(req.units || 1)} ব্যাগ  •  ${tgUrgencyBn(req.urgency)}\n` +
        `📌 অবস্থা: <b>${tgStatusBn(status)}</b>   •   🙋 দায়িত্বে: <b>${claim ? `Admin ${escapeHtml(claim.admin_uid)}` : 'কেউ নেননি'}</b>\n${TG_DIVIDER}\n` +
        `👤 <b>রোগী:</b> ${escapeHtml(req.patient_name || 'নাম দেওয়া নেই')}\n` +
        `💁 <b>সমস্যা:</b> ${escapeHtml(req.note || 'উল্লেখ নেই')}\n` +
        `🏥 <b>স্থান:</b> ${location || 'দেওয়া নেই'}\n` +
        `⏰ <b>কখন লাগবে:</b> ${escapeHtml(req.needed_by || 'দেওয়া নেই')}\n` +
        `🧪 <b>হিমোগ্লোবিন:</b> ${req.hemoglobin_unknown ? 'জানা নেই' : escapeHtml(req.hemoglobin || 'তথ্য নেই')}\n${TG_DIVIDER}\n` +
        `☎️ <b>আবেদনকারী:</b> ${escapeHtml(req.requester_name || 'স্বজন')}\n` +
        `📞 <b>মোবাইল:</b> <code>${escapeHtml(req.contact_phone || 'নম্বর নেই')}</code>`;
      const kb = [
        [{ text: '💬 আবেদনকারীকে WhatsApp', url: reqWa }, { text: '🩸 ম্যাচিং ডোনার', callback_data: `cb:req:${req.id}:view` }],
        claim?.admin_uid === String(adminUid) ? [{ text: '🔓 Claim ছেড়ে দিন', callback_data: `cb:req:${req.id}:unclaim` }] : [{ text: claim ? '👤 অন্য Admin দায়িত্বে আছেন' : '🙋 এই আবেদনের দায়িত্ব নিন (Claim)', callback_data: `cb:req:${req.id}:claim` }],
        [{ text: status === 'Pending' ? '✅ ডোনার মিলেছে (Matched)' : '🎉 সম্পন্ন হয়েছে (Fulfilled)', callback_data: `cb:req:${req.id}:${status === 'Pending' ? 'Matched' : 'Fulfilled'}` }, { text: '🚫 বন্ধ করুন (Closed)', callback_data: `cb:req:${req.id}:Closed` }],
        [{ text: '📋 Pending আবেদন', callback_data: 'cb:pending' }, { text: '🏠 মূল মেনু', callback_data: 'cb:menu' }]
      ];
      return tgSendOrEdit(token, targetChatId, targetMsgId, text, kb, isCb);
    };

    const renderGroups = async (targetChatId, targetMsgId, isCb) => {
      const text = tgHeader("🩸", "গ্রুপ অনুযায়ী ডোনার", "<i>কোন গ্রুপের প্রস্তুত ডোনার দেখতে চান?</i>");
      const kb = [
        [
          { text: "🩸 A+", callback_data: "cb:grp:A+" },
          { text: "🩸 A-", callback_data: "cb:grp:A-" },
          { text: "🩸 B+", callback_data: "cb:grp:B+" },
          { text: "🩸 B-", callback_data: "cb:grp:B-" }
        ],
        [
          { text: "🩸 AB+", callback_data: "cb:grp:AB+" },
          { text: "🩸 AB-", callback_data: "cb:grp:AB-" },
          { text: "🩸 O+", callback_data: "cb:grp:O+" },
          { text: "🩸 O-", callback_data: "cb:grp:O-" }
        ],
        tgBackRow()
      ];
      return tgSendOrEdit(token, targetChatId, targetMsgId, text, kb, isCb);
    };

    const renderPending = async (targetChatId, targetMsgId, isCb, adminUid = targetChatId) => {
      const { results } = await env.DB.prepare(
        "SELECT id, patient_name, blood_group, units, hospital_name, district, thana, location, note, needed_by, urgency, status, hemoglobin, hemoglobin_unknown, created_at FROM blood_requests WHERE COALESCE(status_norm, LOWER(TRIM(status))) IN ('pending', 'matched') ORDER BY CASE WHEN LOWER(COALESCE(urgency, 'urgent')) = 'urgent' THEN 0 ELSE 1 END, id DESC LIMIT 8"
      ).all();
      const rows = results || [];
      const claims = rows.length ? await env.DB.prepare(`SELECT request_id, admin_uid FROM telegram_request_claims WHERE request_id IN (${rows.map(() => '?').join(',')})`).bind(...rows.map(r => r.id)).all() : { results: [] };
      const claimMap = new Map((claims.results || []).map(c => [Number(c.request_id), c.admin_uid]));
      let text = tgHeader("📋", "Pending আবেদন", rows.length ? `<i>মোট ${tgBnNum(rows.length)}টি সক্রিয় আবেদন — জরুরিগুলো আগে</i>` : "") + "\n";
      if (!rows.length) text += "🎉 <b>কোনো Pending আবেদন নেই।</b>\n<i>নতুন আবেদন এলে এখানে ও alert-এ জানানো হবে।</i>";
      else text += rows.map((r, i) => `${tgBnNum(i + 1)}. ${tgUrgencyBn(r.urgency)}  •  <b>#${r.id} — 🩸 ${escapeHtml(r.blood_group)}</b> (${tgBnNum(r.units || 1)} ব্যাগ)\n   👤 ${escapeHtml(r.patient_name || 'রোগী')} — ${escapeHtml(r.note || 'সমস্যা উল্লেখ নেই')}\n   🏥 ${escapeHtml(r.location || r.hospital_name || 'স্থান দেওয়া নেই')}${r.district ? `, ${escapeHtml(r.district)}` : ''}  •  🧪 Hb: ${r.hemoglobin_unknown ? 'জানা নেই' : escapeHtml(r.hemoglobin || 'তথ্য নেই')}\n   ⏰ ${escapeHtml(r.needed_by || '')}  •  📌 ${tgStatusBn(r.status)}  •  ${claimMap.has(Number(r.id)) ? `🙋 Admin ${escapeHtml(claimMap.get(Number(r.id)))}` : '⚪ দায়িত্ব নেওয়া হয়নি'}`).join("\n\n");
      const kb = rows.flatMap(r => {
        const claim = claimMap.get(Number(r.id));
        return [[
          { text: `🧾 #${r.id} বিস্তারিত`, callback_data: `cb:req:${r.id}:details` },
          { text: claim ? (claim === String(adminUid) ? '✅ আমার দায়িত্বে' : '👤 অন্য Admin-এর দায়িত্বে') : '🙋 দায়িত্ব নিন', callback_data: claim ? `cb:req:${r.id}:details` : `cb:req:${r.id}:claim` }
        ]];
      });
      kb.push([{ text: "🔄 হালনাগাদ করুন", callback_data: "cb:pending" }, { text: "🏠 মূল মেনু", callback_data: "cb:menu" }]);
      return tgSendOrEdit(token, targetChatId, targetMsgId, text, kb, isCb);
    };

    const renderDonationPrompt = async (targetChatId, targetMsgId, isCb, stateKey = targetChatId) => {
      try {
        await env.DB.prepare("INSERT OR REPLACE INTO bot_admin_states (admin_uid, state, data, updated_at) VALUES (?, 'donation_phone', '', datetime('now'))").bind(String(stateKey)).run();
      } catch (stateError) {
        console.error("Telegram donation state error:", stateError);
        return tgSendOrEdit(token, targetChatId, targetMsgId, tgHeader("⚠️", "সাময়িক সমস্যা হয়েছে") + "\n<i>অনুগ্রহ করে আবার চেষ্টা করুন।</i>", [[{ text: "🔄 আবার চেষ্টা করুন", callback_data: "cb:mark_donation" }], tgBackRow()], isCb);
      }
      const text = tgHeader("💉", "রক্তদান সম্পন্ন করুন", "<i>ধাপ ১/২ — ডোনার শনাক্তকরণ</i>") + "\n📱 ডোনারের নিবন্ধিত <b>১১ ডিজিটের মোবাইল নম্বর</b> পাঠান।\n<i>যেমন: <code>01712345678</code></i>\n\nপরের ধাপে নাম ও গ্রুপ দেখিয়ে নিশ্চিতকরণ চাওয়া হবে।";
      const kb = [[{ text: "❌ বাতিল করুন", callback_data: "cb:don_cancel" }], tgBackRow()];
      return tgSendOrEdit(token, targetChatId, targetMsgId, text, kb, isCb);
    };

    const renderDonorSearch = async (targetChatId, targetMsgId, isCb) => {
      await env.DB.prepare("INSERT OR REPLACE INTO bot_admin_states (admin_uid, state, data, updated_at) VALUES (?, 'donor_search', '', datetime('now'))").bind(String(targetChatId)).run();
      const text = tgHeader("🔍", "ডোনার খুঁজুন") + "\nপরের মেসেজে <b>নাম, মোবাইল নম্বর, জেলা, এলাকা</b> বা <b>রক্তের গ্রুপ</b> লিখে পাঠান।\n<i>যেমন: <code>A+</code>  •  <code>017</code>  •  <code>রংপুর</code></i>";
      const kb = [[{ text: "🩸 গ্রুপ অনুযায়ী তালিকা", callback_data: "cb:groups" }], tgBackRow()];
      return tgSendOrEdit(token, targetChatId, targetMsgId, text, kb, isCb);
    };

    const renderMatches = async (targetChatId, targetMsgId, requestId, isCb, page = 1) => {
      const req = await env.DB.prepare("SELECT patient_name, blood_group, district FROM blood_requests WHERE id = ?").bind(requestId).first();
      if (!req) return tgSendOrEdit(token, targetChatId, targetMsgId, tgHeader("❌", "আবেদনটি পাওয়া যায়নি"), [[{ text: "📋 Pending আবেদন", callback_data: "cb:pending" }], tgBackRow()], isCb);
      const safePage = Math.max(1, Number(page) || 1);
      const limit = 8;
      const offset = (safePage - 1) * limit;
      const match = await compatibleDonorMatch(env, req.blood_group);
      const [countRow, donorRows] = await Promise.all([
        env.DB.prepare(`SELECT COUNT(*) AS c FROM donors WHERE ${match.where}`).bind(...match.whereBinds).first(),
        env.DB.prepare(`SELECT name, blood_group, blood_group_norm, phone, area, thana, district, current_address, total_donations, ${match.isCompatibleSql} AS is_compatible FROM donors WHERE ${match.where} ORDER BY ${match.rankSql} ASC, CASE WHEN district = ? THEN 0 ELSE 1 END, id DESC LIMIT ? OFFSET ?`).bind(match.exact, ...match.whereBinds, ...match.rankBinds, req.district, limit, offset).all()
      ]);
      const total = countRow?.c || 0;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const donors = donorRows.results || [];
      const text = tgHeader("🩸", `ম্যাচিং ডোনার — আবেদন #${requestId}`, `<i>👤 ${escapeHtml(req.patient_name || 'রোগী')}  •  প্রয়োজন <b>${escapeHtml(req.blood_group)}</b>  •  📍 ${escapeHtml(req.district || '')}</i>`) + `\n<i>exact গ্রুপ আগে, তারপর compatible — মোট ${tgBnNum(total)} জন, পৃষ্ঠা ${tgBnNum(safePage)}/${tgBnNum(totalPages)}</i>\n\n` + (donors.length ? donors.map((d, i) => `${formatTelegramDonor(d, offset + i + 1, false, req.blood_group)}\n   🎖️ মোট রক্তদান: ${tgBnNum(Number(d.total_donations) || 0)} বার`).join("\n\n") : "⚠️ <b>এই গ্রুপে এখন কোনো প্রস্তুত ডোনার নেই।</b>");
      const nav = [];
      if (safePage > 1) nav.push({ text: "⬅️ আগের পৃষ্ঠা", callback_data: `cb:req:${requestId}:view:${safePage - 1}` });
      if (safePage < totalPages) nav.push({ text: "পরের পৃষ্ঠা ➡️", callback_data: `cb:req:${requestId}:view:${safePage + 1}` });
      const kb = [];
      if (nav.length) kb.push(nav);
      kb.push([{ text: "🧾 আবেদনের বিস্তারিত", callback_data: `cb:req:${requestId}:details` }, { text: "📋 Pending আবেদন", callback_data: "cb:pending" }], tgBackRow());
      return tgSendOrEdit(token, targetChatId, targetMsgId, text, kb, isCb);
    };

    if (update.callback_query) {
      const cq = update.callback_query;
      const fromId = String(cq.from?.id || "");
      chatId = cq.message?.chat?.id;
      const messageId = cq.message?.message_id;
      const data = cq.data || "";

      if (cq.message?.chat?.type !== "private" || !allowedUids.includes(fromId)) {
        await tgAnswerCallback(token, cq.id);
        return;
      }

      const toastByData = {
        "cb:menu": "🏠 মূল মেনু", "cb:ops": "⚡ ড্যাশবোর্ড খুলছে…", "cb:stats": "📊 পরিসংখ্যান খুলছে…",
        "cb:pending": "📋 Pending আবেদন খুলছে…", "cb:groups": "🩸 গ্রুপ বেছে নিন", "cb:help": "ℹ️ নির্দেশিকা",
        "cb:audit": "🧾 কার্যকলাপ খুলছে…", "cb:mark_donation": "💉 ডোনারের নম্বর পাঠান",
        "cb:donor_search": "🔍 খোঁজার শব্দ পাঠান", "cb:don_cancel": "❌ বাতিল করা হয়েছে"
      };
      const toast = toastByData[data] ||
        (data.includes(":claim") ? "🙋 দায়িত্ব নেওয়া হচ্ছে…" :
         data.includes(":unclaim") ? "🔓 Claim ছাড়া হচ্ছে…" :
         data.includes(":view") ? "🩸 ম্যাচিং ডোনার খুলছে…" :
         data.includes(":details") ? "🧾 বিস্তারিত খুলছে…" :
         data.startsWith("cb:grp:") ? "🩸 ডোনার তালিকা খুলছে…" :
         data.startsWith("cb:don_confirm:") ? "⏳ সংরক্ষণ হচ্ছে…" : null);
      await tgAnswerCallback(token, cq.id, toast);

      if (data === "cb:pending") {
        await renderPending(chatId, messageId, true, fromId);
        return;
      }

      if (data === "cb:ops") {
        await renderOperations(chatId, messageId, true);
        return;
      }

      if (data === "cb:audit") {
        await renderAudit(chatId, messageId, true);
        return;
      }

      if (data === "cb:help") {
        await renderHelp(chatId, messageId, true);
        return;
      }

      if (data === "cb:mark_donation" || data === "mark_donation" || data === "donation_done") {
        await renderDonationPrompt(chatId, messageId, true, fromId);
        return;
      }

      if (data === "cb:donor_search") {
        await renderDonorSearch(chatId, messageId, true);
        return;
      }

      if (data.startsWith("cb:req:")) {
        const parts = data.split(":");
        const requestId = parts[2];
        const action = parts[3];
        const matchPage = parts[4] === undefined ? 1 : Math.max(1, Number(parts[4]) || 1);
        if (action === "view") {
          await renderMatches(chatId, messageId, requestId, true, matchPage);
          return;
        }
        if (action === "details") {
          await renderRequestDetails(chatId, messageId, requestId, fromId, true);
          return;
        }
        if (action === "claim") {
          const claim = await env.DB.prepare("INSERT OR IGNORE INTO telegram_request_claims (request_id, admin_uid) VALUES (?, ?)").bind(requestId, fromId).run();
          if (claim?.meta?.changes > 0) {
            await recordTelegramAudit(env, fromId, 'CLAIM_REQUEST', 'blood_request', requestId, 'Request claimed from Telegram');
            await renderRequestDetails(chatId, messageId, requestId, fromId, true);
          } else {
            await tgSendOrEdit(token, chatId, messageId, tgHeader('👤', 'ইতিমধ্যে দায়িত্ব নেওয়া হয়েছে') + '\n<i>অন্য একজন Admin এই আবেদনটি claim করেছেন। বিস্তারিত দেখে সমন্বয় করুন।</i>', [[{ text: '🧾 বিস্তারিত দেখুন', callback_data: `cb:req:${requestId}:details` }], [{ text: '📋 Pending আবেদন', callback_data: 'cb:pending' }], tgBackRow()], true);
          }
          return;
        }
        if (action === "unclaim") {
          const released = await env.DB.prepare("DELETE FROM telegram_request_claims WHERE request_id = ? AND admin_uid = ?").bind(requestId, fromId).run();
          if (released?.meta?.changes > 0) await recordTelegramAudit(env, fromId, 'RELEASE_REQUEST', 'blood_request', requestId, 'Request claim released');
          await renderRequestDetails(chatId, messageId, requestId, fromId, true);
          return;
        }
        const allowed = new Set(["Matched", "Fulfilled", "Closed"]);
        if (allowed.has(action)) {
          const previous = await env.DB.prepare("SELECT status FROM blood_requests WHERE id = ?").bind(requestId).first();
          await env.DB.prepare("UPDATE blood_requests SET status = ?, status_norm = ? WHERE id = ?").bind(action, normalizeStatus(action), requestId).run();
          await recordTelegramAudit(env, fromId, `STATUS_${action.toUpperCase()}`, 'blood_request', requestId, `${previous?.status || 'unknown'} -> ${action}`);
          if (publicOrigin) invalidatePublicStatsCache(publicOrigin, ctx);
          await tgSendOrEdit(token, chatId, messageId, tgHeader('✅', 'অবস্থা হালনাগাদ হয়েছে') + `\n🧾 আবেদন <b>#${requestId}</b> এখন: <b>${tgStatusBn(action)}</b>`, [[{ text: "🧾 বিস্তারিত দেখুন", callback_data: `cb:req:${requestId}:details` }], [{ text: "📋 Pending আবেদন", callback_data: "cb:pending" }, { text: "🏠 মূল মেনু", callback_data: "cb:menu" }]], true);
          return;
        }
      }

      if (data === "cb:don_cancel") {
        await env.DB.prepare("DELETE FROM bot_admin_states WHERE admin_uid = ?").bind(String(fromId)).run();
        await tgSendOrEdit(token, chatId, messageId, tgHeader("↩️", "বাতিল করা হয়েছে") + "\n<i>কোনো তথ্য বদলানো হয়নি।</i>", [tgBackRow()], true);
        return;
      }

      if (data.startsWith("cb:don_confirm:")) {
        const parts = data.split(":");
        const donorId = parts[2];
        const nonce = parts[3] || "";
        // Atomically consume the one-time confirmation state. A double-tap or
        // an old button (wrong/missing nonce) consumes nothing and changes
        // nothing.
        const consumed = await env.DB.prepare(
          "DELETE FROM bot_admin_states WHERE admin_uid = ? AND state = 'donation_confirm' AND data = ?"
        ).bind(String(fromId), JSON.stringify({ donor_id: Number(donorId), nonce })).run();
        if (!(consumed?.meta?.changes > 0)) {
          await tgSendOrEdit(token, chatId, messageId, tgHeader("ℹ️", "ইতিমধ্যে প্রসেস হয়েছে") + "\n<i>এই নিশ্চিতকরণের মেয়াদ শেষ বা আগেই ব্যবহৃত — ডোনারের তথ্য আবার বদলানো হয়নি।</i>", [tgBackRow()], true);
          return;
        }
        const donor = await env.DB.prepare("SELECT id, name, blood_group, gender, is_available FROM donors WHERE id = ?").bind(donorId).first();
        if (!donor) {
          await tgSendOrEdit(token, chatId, messageId, tgHeader("❌", "ডোনার পাওয়া যায়নি"), [tgBackRow()], true);
          return;
        }
        // Second layer: one donation event per donor per day, enforced by a
        // UNIQUE constraint even if two admins confirm at the same moment.
        const event = await env.DB.prepare(
          "INSERT OR IGNORE INTO donation_events (donor_id, donation_date, admin_uid) VALUES (?, date('now'), ?)"
        ).bind(donor.id, String(fromId)).run();
        if (!(event?.meta?.changes > 0)) {
          await tgSendOrEdit(token, chatId, messageId, tgHeader("ℹ️", "আজকের রক্তদান আগেই সংরক্ষিত") + `\n👤 <b>${escapeHtml(donor.name)}</b> — আবার count করা হয়নি।`, [tgBackRow()], true);
          return;
        }
        const isFemale = /female|মহিলা|নারী|মেয়ে|মেয়ে/i.test(String(donor.gender || ''));
        const months = isFemale ? 4 : 3;
        const nextAvailable = new Date();
        nextAvailable.setMonth(nextAvailable.getMonth() + months);
        const nextDate = nextAvailable.toISOString().slice(0, 10);
        const nextDateBn = nextAvailable.toLocaleDateString('bn-BD', { day: 'numeric', month: 'long', year: 'numeric' });
        await env.DB.prepare("UPDATE donors SET total_donations = COALESCE(total_donations, 0) + 1, last_donation_date = date('now'), next_available_date = ?, is_available = 0, updated_at = datetime('now') WHERE id = ?").bind(nextDate, donorId).run();
        await recordTelegramAudit(env, fromId, 'DONATION_COMPLETE', 'donor', donorId, `${donor.name} • ${donor.blood_group} • ${months} months unavailable`);
        if (publicOrigin) invalidatePublicStatsCache(publicOrigin, ctx);
        await tgSendOrEdit(token, chatId, messageId, tgHeader("🎉", "রক্তদান সম্পন্ন — ধন্যবাদ!") + `\n👤 <b>${escapeHtml(donor.name)}</b>  •  🩸 <b>${escapeHtml(donor.blood_group)}</b>\n✅ আজকের রক্তদান সংরক্ষিত হয়েছে\n⏸️ বিশ্রাম: <b>${tgBnNum(months)} মাস</b>\n🟢 আবার রক্ত দিতে পারবেন: <b>${nextDateBn}</b>`, [[{ text: "💉 আরেকজনের রক্তদান সম্পন্ন করুন", callback_data: "cb:mark_donation" }], tgBackRow()], true);
        return;
      }

      if (data.startsWith("cb:don:")) {
        await renderDonationPrompt(chatId, messageId, true);
        return;
      }
      if (data === "cb:menu") {
        await renderMenu(chatId, messageId, true);
        return;
      }

      if (data === "cb:stats") {
        await renderStats(chatId, messageId, true);
        return;
      }

      if (data === "cb:groups") {
        await renderGroups(chatId, messageId, true);
        return;
      }

      if (data.startsWith("cb:grp:")) {
        const groupData = data.replace("cb:grp:", "").trim();
        const marker = groupData.lastIndexOf(":p:");
        const bg = marker >= 0 ? groupData.slice(0, marker) : groupData;
        const page = marker >= 0 ? Math.max(1, Number(groupData.slice(marker + 3)) || 1) : 1;
        const limit = 10;
        const offset = (page - 1) * limit;
        const where = "COALESCE(blood_group_norm, REPLACE(UPPER(TRIM(blood_group)), ' ', '')) = ? AND deleted_at IS NULL AND ((is_available = 1 OR (next_available_date IS NOT NULL AND next_available_date <= date('now'))) AND is_active = 1)";
        const [countRow, donorRows] = await Promise.all([
          env.DB.prepare(`SELECT COUNT(*) AS c FROM donors WHERE ${where}`).bind(normalizeBloodGroup(bg)).first(),
        env.DB.prepare(`SELECT id, name, phone, district, area, thana, current_address, last_donation_date, total_donations FROM donors WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).bind(normalizeBloodGroup(bg), limit, offset).all()
        ]);
        const total = countRow?.c || 0;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const results = donorRows.results || [];
        let donorText = tgHeader("🩸", `${escapeHtml(bg)} গ্রুপের প্রস্তুত ডোনার`, `<i>মোট ${tgBnNum(total)} জন  •  পৃষ্ঠা ${tgBnNum(page)}/${tgBnNum(totalPages)}</i>`) + "\n\n";
        donorText += results.length ? results.map((d, i) => `${formatTelegramDonor(d, offset + i + 1, false)}\n   🎖️ মোট রক্তদান: ${tgBnNum(Number(d.total_donations) || 0)} বার`).join("\n\n") : "⚠️ <b>এই গ্রুপে এখন কোনো প্রস্তুত ডোনার নেই।</b>";
        const nav = [];
        if (page > 1) nav.push({ text: "⬅️ আগের পৃষ্ঠা", callback_data: `cb:grp:${bg}:p:${page - 1}` });
        if (page < totalPages) nav.push({ text: "পরের পৃষ্ঠা ➡️", callback_data: `cb:grp:${bg}:p:${page + 1}` });
        const inlineKb = [];
        if (nav.length) inlineKb.push(nav);
        inlineKb.push([{ text: "🩸 অন্য গ্রুপ দেখুন", callback_data: "cb:groups" }, { text: "🏠 মূল মেনু", callback_data: "cb:menu" }]);
        await tgSendOrEdit(token, chatId, messageId, donorText, inlineKb, true);
        return;
      }
    }

    if (update.message) {
      const msg = update.message;
      const fromId = String(msg.from?.id || "");
      chatId = msg.chat?.id;
      const text = (msg.text || "").trim();

      if (msg.chat?.type !== "private" || !allowedUids.includes(fromId)) {
        return;
      }

      let stateRow = await env.DB.prepare("SELECT state, data FROM bot_admin_states WHERE admin_uid = ? AND updated_at > datetime('now', '-30 minutes')").bind(String(fromId)).first();
      const isMenuAction = text === '/start' || text === '/menu' || text === '/help' || text === '/stats' || text === '/groups' ||
        text.includes('মেনু') || text.includes('রিফ্রেশ') || text.includes('পরিসংখ্যান') ||
        text.includes('অপারেশন') || text.includes('ড্যাশবোর্ড') || text.includes('পেন্ডিং') ||
        text.includes('গ্রুপভিত্তিক') || text.includes('রক্তদান') || text.includes('ডোনেশন') ||
        text.includes('সার্চ') || text.includes('অ্যাকশন');
      if (isMenuAction && stateRow?.state) {
        await env.DB.prepare("DELETE FROM bot_admin_states WHERE admin_uid = ?").bind(String(fromId)).run();
        stateRow = null;
      }
      if (['donation_phone', 'waiting_for_donation_phone', 'waiting_for_phone'].includes(stateRow?.state) && text && !text.startsWith('/')) {
        const cleanPhone = normalizePhone(text);
        if (!isValidPhone(cleanPhone)) {
          await tgSendMessage(token, chatId, tgHeader("⚠️", "নম্বরটি সঠিক নয়") + "\n📱 <b>১১ ডিজিটের</b> মোবাইল নম্বর পাঠান।\n<i>যেমন: <code>01712345678</code></i>", [[{ text: "❌ বাতিল করুন", callback_data: "cb:don_cancel" }]]);
          return;
        }
        const donor = await env.DB.prepare("SELECT id, name, blood_group, gender, is_available, next_available_date FROM donors WHERE phone = ?").bind(cleanPhone).first();
        if (!donor) {
          await tgSendMessage(token, chatId, tgHeader("❌", "ডোনার পাওয়া যায়নি") + "\n<i>এই নম্বরে কোনো নিবন্ধিত ডোনার নেই। নম্বরটি যাচাই করে আবার পাঠান।</i>", [[{ text: "🔄 আবার চেষ্টা করুন", callback_data: "cb:mark_donation" }], [{ text: "❌ বাতিল করুন", callback_data: "cb:don_cancel" }]]);
          return;
        }
        const confirmNonce = generateRandomToken(8);
        await env.DB.prepare("INSERT OR REPLACE INTO bot_admin_states (admin_uid, state, data, updated_at) VALUES (?, 'donation_confirm', ?, datetime('now'))").bind(String(fromId), JSON.stringify({ donor_id: donor.id, nonce: confirmNonce })).run();
        const genderText = /female|মহিলা|নারী|মেয়ে|মেয়ে/i.test(String(donor.gender || '')) ? 'নারী' : 'পুরুষ';
        await tgSendMessage(token, chatId, tgHeader("🔎", "ডোনার পাওয়া গেছে", "<i>ধাপ ২/২ — নিশ্চিতকরণ</i>") + `\n👤 <b>নাম:</b> ${escapeHtml(donor.name)}\n🩸 <b>গ্রুপ:</b> ${escapeHtml(donor.blood_group)}   •   ⚧ <b>লিঙ্গ:</b> ${genderText}\n📞 <b>মোবাইল:</b> <code>${escapeHtml(cleanPhone)}</code>\n${TG_DIVIDER}\n❓ <b>নিশ্চিত তো — এই ডোনার আজ রক্ত দিয়েছেন?</b>`, [[{ text: "✅ হ্যাঁ, নিশ্চিত করুন", callback_data: `cb:don_confirm:${donor.id}:${confirmNonce}` }, { text: "❌ না, বাতিল", callback_data: "cb:don_cancel" }]]);
        return;
      }

      if (stateRow?.state === 'donor_search' && text && !text.startsWith('/')) {
        await env.DB.prepare("DELETE FROM bot_admin_states WHERE admin_uid = ?").bind(String(fromId)).run();
        const term = text.trim().slice(0, 80);
        const sq = searchQueryNorm(term);
        const phonePrefix = sq.phone.startsWith('01') && sq.phone.length >= 4;
        const searchSql = phonePrefix
          ? "(phone_norm >= ? AND phone_norm < ?)"
          : "(COALESCE(search_norm, lower(name || ' ' || phone || ' ' || district)) LIKE ?)";
        const searchBinds = phonePrefix ? [sq.phone, sq.phone + '~'] : [`%${sq.text}%`];
        const { results } = await env.DB.prepare(`SELECT name, blood_group, phone, district, area, thana, current_address, is_available FROM donors WHERE deleted_at IS NULL AND (${searchSql} OR COALESCE(blood_group_norm, REPLACE(UPPER(TRIM(blood_group)), ' ', '')) = ?) ORDER BY id DESC LIMIT 10`).bind(...searchBinds, normalizeBloodGroup(term)).all();
        const rows = results || [];
        const textOut = rows.length ? tgHeader("🔍", "খোঁজার ফলাফল", `<i>“${escapeHtml(term)}” — ${tgBnNum(rows.length)} জন ডোনার পাওয়া গেছে</i>`) + "\n\n" + rows.map((d, i) => formatTelegramDonor(d, i + 1, false)).join("\n\n") : tgHeader("⚠️", "কোনো ডোনার পাওয়া যায়নি") + `\n<i>“${escapeHtml(term)}” দিয়ে কিছু মেলেনি। বানান বা নম্বর যাচাই করে আবার খুঁজুন।</i>`;
        await tgSendMessage(token, chatId, textOut, [[{ text: "🔍 আবার খুঁজুন", callback_data: "cb:donor_search" }], tgBackRow()]);
        return;
      }

      if (text === "/start" || text === "/menu" || text.includes("মেনু") || text.includes("রিফ্রেশ")) {
        await env.DB.prepare("DELETE FROM bot_admin_states WHERE admin_uid = ?").bind(String(fromId)).run();
        await renderMenu(chatId, null, false);
        return;
      }

      if (text === "/help" || text.includes("ব্যবহার নির্দেশিকা") || text.includes("কীভাবে ব্যবহার")) {
        await renderHelp(chatId, null, false);
        return;
      }

      if (text.includes("অপারেশন") || text.includes("ড্যাশবোর্ড")) {
        await renderOperations(chatId, null, false);
        return;
      }

      if (text === "/stats" || text.includes("পরিসংখ্যান")) {
        await renderStats(chatId, null, false);
        return;
      }

      if (text.includes("পেন্ডিং")) {
        await renderPending(chatId, null, false, fromId);
        return;
      }

      if (text.includes("ডোনেশন") || text.includes("রক্তদান")) {
        await renderDonationPrompt(chatId, null, false, fromId);
        return;
      }

      if (text.includes("সার্চ") || text.includes("অ্যাকশন")) {
        await renderDonorSearch(chatId, null, false);
        return;
      }

      if (text === "/groups" || text.includes("গ্রুপ")) {
        await renderGroups(chatId, null, false);
        return;
      }

      // Unknown command/text: guide the admin instead of staying silent.
      if (text) {
        await tgSendMessage(token, chatId,
          tgHeader("🤔", "বুঝতে পারিনি") + "\n<i>নিচের বাটন ব্যবহার করুন, অথবা কমান্ড লিখুন:</i>\n/start — মূল মেনু  •  /help — নির্দেশিকা\n/stats — পরিসংখ্যান  •  /groups — গ্রুপের ডোনার",
          [[{ text: "🏠 মূল মেনু", callback_data: "cb:menu" }, { text: "ℹ️ নির্দেশিকা", callback_data: "cb:help" }]]);
      }
      return;
    }
  } catch (err) {
    // Rethrow so the webhook receipt is marked failed and Telegram retries,
    // instead of silently losing the update.
    console.error("Telegram bot error:", String(err?.message || err).slice(0, 300));
    throw err;
  }
}

async function hashPasswordPBKDF2(password, salt) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const derivedKey = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: enc.encode(salt),
      iterations: 100000,
      hash: "SHA-256"
    },
    keyMaterial,
    256
  );
  return Array.from(new Uint8Array(derivedKey))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hashPasswordSHA256(password, salt) {
  const enc = new TextEncoder();
  const hashBuffer = await crypto.subtle.digest("SHA-256", enc.encode(password + (salt || "")));
  return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function onRequest(context) {
  const request = context.request;
  const env = context.env;
  const ctx = context;

    try {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method;
      const ip = getClientIP(request);

      if (method === "OPTIONS") return json({ ok: true });

      // Never serve repo internals; only allowlisted assets are published.
      if (/^\/(src|scripts|migrations|cron|functions|android-apk|\.github)\//.test(path) ||
          /\.(sql|toml|md)$/.test(path) || path === "/package.json" || path === "/package-lock.json") {
        return json({ error: "Not found" }, 404);
      }

      if (path.startsWith('/api/')) await ensureOptionalFields(env);

      if (path === "/api/telegram/webhook" && method === "POST") {
        // Preview deployments must never process bot updates.
        if (!isProductionOrigin(url.origin, env)) return json({ ok: false, error: "webhook is production-only" }, 403);
        let updateId = null;
        try {
          const secretRow = await env.DB.prepare("SELECT value FROM admin_settings WHERE key = ?").bind(TELEGRAM_WEBHOOK_SECRET_KEY).first();
          const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET || secretRow?.value || "";
          const suppliedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
          if (!expectedSecret || suppliedSecret !== expectedSecret) return json({ ok: false }, 403);
          const update = await request.json();
          if (update?.update_id !== undefined && update?.update_id !== null) {
            updateId = Number(update.update_id);
            await ensureTelegramTables(env);
            // Atomic claim: only a new, previously-failed, or stale-processing
            // update may proceed. Done updates are duplicates; a fresh
            // processing row gets 503 so Telegram retries instead of the
            // update being lost.
            const claim = await env.DB.prepare(`
              INSERT INTO telegram_update_receipts (update_id, status, attempts, updated_at)
              VALUES (?, 'processing', 1, datetime('now'))
              ON CONFLICT(update_id) DO UPDATE SET
                status = 'processing', attempts = attempts + 1, updated_at = datetime('now')
              WHERE telegram_update_receipts.status = 'failed'
                 OR (telegram_update_receipts.status = 'processing'
                     AND COALESCE(telegram_update_receipts.updated_at, telegram_update_receipts.received_at) < datetime('now', '-2 minutes'))
            `).bind(updateId).run();
            if (!(claim?.meta?.changes > 0)) {
              const row = await env.DB.prepare("SELECT status, attempts FROM telegram_update_receipts WHERE update_id = ?").bind(updateId).first();
              if (row?.status === 'processing') return json({ ok: false, error: "update already processing" }, 503);
              return json({ ok: true, duplicate: true });
            }
            const claimed = await env.DB.prepare("SELECT attempts FROM telegram_update_receipts WHERE update_id = ?").bind(updateId).first();
            if ((claimed?.attempts || 0) > 5) {
              await env.DB.prepare("UPDATE telegram_update_receipts SET status = 'dead', last_error = 'attempt limit exceeded', updated_at = datetime('now') WHERE update_id = ?").bind(updateId).run();
              await recordTelegramAudit(env, 'system', 'WEBHOOK_UPDATE_DEAD', 'telegram_update', updateId, 'Poison update dropped after 5 attempts');
              return json({ ok: true, dead: true });
            }
          }
          // Process inline so Telegram callback updates are not dropped when a Pages
          // invocation ends before a background waitUntil task is scheduled.
          await handleTelegramUpdate(update, env, ctx, url.origin);
          if (updateId !== null) {
            await env.DB.prepare("UPDATE telegram_update_receipts SET status = 'done', processed_at = datetime('now'), updated_at = datetime('now'), last_error = NULL WHERE update_id = ?").bind(updateId).run().catch(() => {});
          }
          return json({ ok: true });
        } catch (e) {
          console.error("Telegram webhook error:", String(e?.message || e).slice(0, 300));
          if (updateId !== null) {
            await env.DB.prepare("UPDATE telegram_update_receipts SET status = 'failed', last_error = ?, updated_at = datetime('now') WHERE update_id = ?")
              .bind(String(e?.message || e).slice(0, 300), updateId).run().catch(() => {});
          }
          return json({ ok: false, error: "webhook processing failed" }, 500);
        }
      }

      if (path === "/api/telegram/setup-webhook" && method === "POST") {
        const admin = await getAuthenticatedAdmin(request, env);
        if (!admin) return json({ error: "অননুমোদিত অ্যাক্সেস" }, 401);
        if (!isProductionOrigin(url.origin, env)) {
          return json({ success: false, error: "Preview থেকে webhook সেট করা যাবে না — এতে production bot-এর webhook সরে যাবে। Production সাইট থেকে করুন।" }, 403);
        }

        const host = url.origin;
        const webhookUrl = `${host}/api/telegram/webhook`;

        const tokenRes = await env.DB.prepare("SELECT value FROM admin_settings WHERE key = 'telegram_bot_token'").first();
        if (!tokenRes || !tokenRes.value) {
          return json({ success: false, error: "টেলিগ্রাম বট টোকেন কনফিগার করা নেই।" });
        }

        const token = tokenRes.value;
        let secretRow = await env.DB.prepare("SELECT value FROM admin_settings WHERE key = ?").bind(TELEGRAM_WEBHOOK_SECRET_KEY).first();
        const webhookSecret = env.TELEGRAM_WEBHOOK_SECRET || secretRow?.value || generateRandomToken(24);
        if (!secretRow?.value && !env.TELEGRAM_WEBHOOK_SECRET) {
          await env.DB.prepare("INSERT OR REPLACE INTO admin_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)").bind(TELEGRAM_WEBHOOK_SECRET_KEY, webhookSecret).run();
        }
        const tgRes = await telegramFetch(`https://api.telegram.org/bot${token}/setWebhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: webhookUrl,
            secret_token: webhookSecret,
            drop_pending_updates: false,
            allowed_updates: ["message", "callback_query"]
          })
        });
        const tgData = await tgRes.json();
        return json({ success: tgData.ok, result: tgData, webhookUrl });
      }

      if (path === "/api/health" && method === "GET") {
        try {
          await env.DB.prepare("SELECT 1 AS ok").first();
          return json({ ok: true, database: "reachable", timestamp: new Date().toISOString() });
        } catch (error) {
          console.error("Health check database error:", error);
          return json({ ok: false, database: "unavailable" }, 503);
        }
      }

      if (path === "/api/captcha" && method === "GET") {
        const captcha = await generateCaptcha(env);
        return json(captcha);
      }

      if (path === "/api/stats" && method === "GET") {
        const bypassEdgeCache = url.searchParams.has('fresh') || request.headers.get('Cache-Control') === 'no-cache';
        if (!bypassEdgeCache) {
          const edgeCachedStats = await readPublicStatsCache(url.origin);
          if (edgeCachedStats) return edgeCachedStats;
        }
        const [donorsRes, availRes, reqRes, distRes, pendingRes, completedRes] = await Promise.all([
          env.DB.prepare("SELECT count(*) as count FROM donors WHERE deleted_at IS NULL").first(),
          env.DB.prepare("SELECT count(*) as count FROM donors WHERE (is_available = 1 OR (next_available_date IS NOT NULL AND next_available_date <= date('now'))) AND is_active = 1").first(),
          env.DB.prepare("SELECT count(*) as count FROM blood_requests").first(),
          env.DB.prepare("SELECT count(DISTINCT district) as count FROM donors WHERE TRIM(district) != ''").first(),
          env.DB.prepare("SELECT count(*) as count FROM blood_requests WHERE COALESCE(status_norm, LOWER(TRIM(status))) IN ('pending', 'matched')").first(),
          env.DB.prepare("SELECT count(*) as count FROM blood_requests WHERE COALESCE(status_norm, LOWER(TRIM(status))) = 'fulfilled'").first()
        ]);
        const total_donors = donorsRes ? donorsRes.count : 0;
        const available_donors = availRes ? availRes.count : 0;
        const total_requests = reqRes ? reqRes.count : 0;

        const statsResponse = json({
          total_donors,
          totalDonors: total_donors,
          available_donors,
          availableDonors: available_donors,
          total_requests,
          totalRequests: total_requests,
          districts_count: distRes?.count || 0,
          districtsCount: distRes?.count || 0,
          completed_requests: completedRes?.count || 0,
          pending_requests: pendingRes?.count || 0
        }, 200, { 'Cache-Control': 'public, max-age=10, s-maxage=10, stale-while-revalidate=30' });
        if (!bypassEdgeCache) writePublicStatsCache(url.origin, ctx, statsResponse);
        return statsResponse;
      }

      if (path === "/api/donors/search") {
        return json({
          success: false,
          error: "রক্তদাতাদের ব্যক্তিগত তথ্যের সুরক্ষা ও গোপনীয়তার স্বার্থে উন্মুক্ত পাবলিক অনুসন্ধান বন্ধ রাখা হয়েছে। জরুরি রক্তের প্রয়োজনে দয়া করে সরাসরি রিকোয়েস্ট সাবমিট করুন।"
        }, 403);
      }

      if (path === "/api/donors/register" && method === "POST") {
        try {
          if (await isRateLimited(env, `donor-register:${ip}`, 5, 60)) return json({ error: "অনেকবার চেষ্টা করা হয়েছে। এক ঘণ্টা পরে আবার চেষ্টা করুন।" }, 429);
          const body = await request.json();
          const {
            name, blood_group, phone, district, thana, area, current_address, age, gender,
            last_donation_date, total_donations, captcha_token, captcha_answer,
            agreed_future_donation, agreed_data_save
          } = body;

          if (!captcha_token || !captcha_answer || !(await verifyCaptcha(env, captcha_token, captcha_answer))) {
            return json({ error: "ক্যাপচা যাচাই ব্যর্থ হয়েছে! অনুগ্রহ করে সঠিক উত্তর দিন।" }, 400);
          }

          if (!name || !blood_group || !phone || !district || !String(current_address || '').trim()) {
            return json({ error: "সকল প্রয়োজনীয় তথ্য সঠিকভাবে পূরণ করুন।" }, 400);
          }
          const normalizedDistrict = String(district).trim();
          const normalizedThana = String(thana || '').trim();
          if (!VALID_SUPPORTED_DISTRICTS.has(normalizedDistrict)) {
            return json({ error: "এই জেলার জন্য নিবন্ধন শিগগিরই চালু হবে।", code: "UNSUPPORTED_DISTRICT" }, 400);
          }
          if (normalizedDistrict === "ঢাকা" && !VALID_DHAKA_THANAS.has(normalizedThana)) {
            return json({ error: "ঢাকা জেলার জন্য শুধু সাভার বা আশুলিয়া নির্বাচন করুন।", code: "UNSUPPORTED_DHAKA_AREA" }, 400);
          }
          if (!agreed_data_save) {
            return json({ error: "রেজিস্ট্রেশন সম্পন্ন করতে সম্মতিতে টিক দিন।", code: "CONSENT_REQUIRED", field: "reg-consent" }, 400);
          }
          if (!['Male', 'Female', 'Other'].includes(gender)) {
            return json({ error: "লিঙ্গ নির্বাচন করুন।", code: "GENDER_REQUIRED", field: "reg-gender" }, 400);
          }

          const normalizedAge = parseInt(age, 10);
          const normalizedGender = gender;
          const normalizedBloodGroup = normalizeBloodGroup(blood_group);
          if (!Number.isInteger(normalizedAge) || normalizedAge < 18 || normalizedAge > 65) {
            return json({ error: "বয়স ১৮ থেকে ৬৫ বছরের মধ্যে দিন।" }, 400);
          }
          if (!VALID_BLOOD_GROUPS.has(normalizedBloodGroup)) {
            return json({ error: "সঠিক ব্লাড গ্রুপ নির্বাচন করুন।", code: "INVALID_BLOOD_GROUP" }, 400);
          }

          const cleanPhone = normalizePhone(phone);
          if (!isValidPhone(cleanPhone)) {
            return json({ error: "সঠিক ১১ ডিজিটের মোবাইল নম্বর দিন (যেমন: 017XXXXXXXX)।", field: "reg-phone" }, 400);
          }
          const parsedLastDonation = parseLastDonationDate(last_donation_date);
          if (parsedLastDonation.error === 'future') {
            return json({ error: "সর্বশেষ রক্তদানের তারিখ ভবিষ্যতের হতে পারে না। উদাহরণ: ০১/০৯/২০২৬", field: "reg-last-date" }, 400);
          }
          if (parsedLastDonation.error) {
            return json({ error: "সর্বশেষ রক্তদানের তারিখ বুঝতে পারিনি। দিন/মাস/বছর এভাবে লিখুন — উদাহরণ: ০১/০৯/২০২৬। জানা না থাকলে খালি রাখুন।", field: "reg-last-date" }, 400);
          }
          const existing = await env.DB.prepare("SELECT id FROM donors WHERE phone = ?").bind(cleanPhone).first();
          if (existing) {
            return json({ error: "এই মোবাইল নম্বরটি দিয়ে ইতিমধ্যে ডোনার হিসেবে রেজিস্ট্রেশন করা আছে।" }, 409);
          }

          const stmt = env.DB.prepare(`
            INSERT INTO donors (
              name, blood_group, blood_group_norm, phone, district, thana, area, current_address, age, gender,
              last_donation_date, total_donations, is_available, is_active,
              agreed_future_donation, agreed_data_save, search_norm, phone_norm
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)
          `);

          const donorInsertRes = await stmt.bind(
            name.trim().slice(0, 120),
            normalizedBloodGroup,
            normalizedBloodGroup,
            cleanPhone,
            normalizedDistrict.slice(0, 120),
            normalizedThana.slice(0, 120),
            (area || "").trim(),
            String(current_address).trim().slice(0, 300),
            normalizedAge,
            normalizedGender,
            parsedLastDonation.normalized,
            Math.max(0, Math.min(1000, parseInt(total_donations || "0", 10) || 0)),
            1, // registering as a donor means willing to donate in future (checkbox removed 2026-12-30); old payloads still accepted
            agreed_data_save ? 1 : 0,
            donorSearchNorm({ name: name.trim(), district: normalizedDistrict, thana: normalizedThana, area: area || "", current_address: String(current_address).trim(), blood_group: normalizedBloodGroup, phone: cleanPhone }),
            cleanPhone
          ).run();

          invalidatePublicStatsCache(url.origin, ctx);
          const donorId = donorInsertRes.meta?.last_row_id || null;
          return json({
            success: true,
            donor_id: donorId,
            id: donorId,
            message: "অভিনন্দন! আপনার রক্তদাতা নিবন্ধন সফলভাবে সম্পন্ন হয়েছে।"
          });
        } catch (err) {
          console.error("Donor registration error:", String(err?.message || err).slice(0, 300));
          return json({ error: "নিবন্ধন সম্পন্ন করা যায়নি। অনুগ্রহ করে আবার চেষ্টা করুন।" }, 500);
        }
      }

      if (path === "/api/requests/create" && method === "POST") {
        try {
          if (await isRateLimited(env, `request-create:${ip}`, 10, 60)) return json({ error: "অনেকবার রিকোয়েস্ট করা হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।" }, 429);
          const body = await request.json();
          const {
            patient_name, blood_group, units, district, thana, needed_by, needed_date, needed_time,
            hospital_name, location, note, contact_phone, urgency,
            requester_name, hemoglobin, hemoglobin_unknown,
            captcha_token, captcha_answer, agreed_future_donation, agreed_data_save
          } = body;

          if (!captcha_token || !captcha_answer || !(await verifyCaptcha(env, captcha_token, captcha_answer))) {
            return json({ error: "ক্যাপচা যাচাই ব্যর্থ হয়েছে! অনুগ্রহ করে সঠিক উত্তর দিন।" }, 400);
          }

          if (!agreed_data_save) {
            return json({ error: "আবেদন সম্পন্ন করতে সম্মতিতে টিক দিন।", code: "CONSENT_REQUIRED", field: "req-consent" }, 400);
          }
          const normalizedHemoglobin = String(hemoglobin || '').trim().slice(0, 30);
          const isHemoglobinUnknown = Number(hemoglobin_unknown) === 1 || hemoglobin_unknown === true;
          const normalizedPatientName = String(patient_name || '').trim().slice(0, 120);
          const parsedNeededBy = parseNeededBy(needed_date, needed_time, needed_by);
          const normalizedNeededBy = parsedNeededBy.normalized || '';
          const normalizedHospital = String(hospital_name || '').trim().slice(0, 180);
          const normalizedLocation = String(location || '').trim().slice(0, 240);
          const normalizedNote = String(note || '').trim().slice(0, 500);
          const normalizedPatientBloodGroup = normalizeBloodGroup(blood_group);
          const parsedUnits = Number(units);
          if (!normalizedPatientName || !blood_group || !district || !(String(needed_by || '').trim() || String(needed_date || '').trim()) || !normalizedHospital || !normalizedLocation || !contact_phone || !String(requester_name || '').trim() || !normalizedNote || (!normalizedHemoglobin && !isHemoglobinUnknown)) {
            return json({ error: "আবেদনের সকল প্রয়োজনীয় তথ্য পূরণ করুন।" }, 400);
          }
          if (parsedNeededBy.error === 'past') {
            return json({ error: "তারিখটি অতীতের হয়ে গেছে। আজ বা আগামী তারিখ লিখুন — উদাহরণ: ৩১/১২/২০২৬", code: "INVALID_NEEDED_DATE", field: "req-needed-date" }, 400);
          }
          if (parsedNeededBy.error === 'date') {
            return json({ error: "তারিখ বুঝতে পারিনি। দিন/মাস/বছর এভাবে লিখুন — উদাহরণ: ৩১/১২/২০২৬ (আজ হলে \"আজ\" লিখলেও হবে)।", code: "INVALID_NEEDED_DATE", field: "req-needed-date" }, 400);
          }
          if (parsedNeededBy.error === 'time') {
            return json({ error: "সময় বুঝতে পারিনি। এভাবে লিখুন — উদাহরণ: সকাল ১০টা, বিকাল ৪টা বা রাত ৯টা।", code: "INVALID_NEEDED_TIME", field: "req-needed-time" }, 400);
          }
          if (!VALID_BLOOD_GROUPS.has(normalizedPatientBloodGroup)) {
            return json({ error: "সঠিক ব্লাড গ্রুপ নির্বাচন করুন।", code: "INVALID_BLOOD_GROUP" }, 400);
          }
          if (!VALID_REQUEST_DISTRICTS.has(String(district || '').trim())) {
            return json({ error: "চিকিৎসাধীন সঠিক জেলা নির্বাচন করুন।", code: "INVALID_DISTRICT" }, 400);
          }
          if (!Number.isInteger(parsedUnits) || parsedUnits < 1 || parsedUnits > 10) {
            return json({ error: "রক্তের পরিমাণ ১ থেকে ১০ ব্যাগের মধ্যে দিন।" }, 400);
          }

          const cleanPhone = normalizePhone(contact_phone);
          if (!isValidPhone(cleanPhone)) {
            return json({ error: "সঠিক ১১ ডিজিটের মোবাইল নম্বর দিন (যেমন: 017XXXXXXXX)।", code: "INVALID_PHONE", field: "req-phone" }, 400);
          }

          const recentRequest = await env.DB.prepare(
            "SELECT id, created_at FROM blood_requests WHERE contact_phone = ? AND created_at >= datetime('now', '-24 hours') ORDER BY created_at DESC LIMIT 1"
          ).bind(cleanPhone).first();
          if (recentRequest) {
            return json({
              error: "এই মোবাইল নম্বর থেকে গত ২৪ ঘণ্টায় একটি রক্তের আবেদন করা হয়েছে। ২৪ ঘণ্টা পূর্ণ হলে আবার আবেদন করতে পারবেন।",
              code: "REQUEST_COOLDOWN",
              last_request_id: recentRequest.id
            }, 429);
          }

          const requesterName = String(requester_name || '').trim().slice(0, 120);

          const insertReqStmt = env.DB.prepare(`
            INSERT INTO blood_requests (
              patient_name, blood_group, blood_group_norm, units, district, thana, hospital_name,
              location, contact_phone, urgency, needed_by, note, requester_name,
              status, status_norm, requester_blood_group, requester_current_address, hemoglobin, hemoglobin_unknown,
              agreed_future_donation, agreed_data_save, search_norm, phone_norm
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
          `);

          const reqInsertRes = await insertReqStmt.bind(
            normalizedPatientName,
            normalizedPatientBloodGroup,
            normalizedPatientBloodGroup,
            parsedUnits,
            (district || "রংপুর").trim(),
            thana ? thana.trim() : "",
            normalizedHospital,
            normalizedLocation,
            cleanPhone,
            urgency || "Urgent",
            normalizedNeededBy,
            normalizedNote,
            requesterName,
            null,
            null,
            isHemoglobinUnknown ? null : normalizedHemoglobin,
            isHemoglobinUnknown ? 1 : 0,
            agreed_future_donation ? 1 : 0,
            agreed_data_save ? 1 : 0,
            requestSearchNorm({ patient_name: normalizedPatientName, requester_name: requesterName, hospital_name: normalizedHospital, location: normalizedLocation, district: (district || "রংপুর").trim(), thana: thana ? thana.trim() : "", blood_group: normalizedPatientBloodGroup, contact_phone: cleanPhone }),
            cleanPhone
          ).run();

          const reqId = reqInsertRes.meta?.last_row_id || 1;

          const reqThana = thana ? thana.trim() : "";
          const reqDist = (district || "রংপুর").trim();

          const match = await compatibleDonorMatch(env, blood_group);
          const { results: matchedDonors } = await env.DB.prepare(`
            SELECT name, blood_group, blood_group_norm, district, thana, area, current_address, phone,
              (CASE
                WHEN district = ? AND thana = ? AND ? != '' THEN 1
                WHEN district = ? THEN 2
                ELSE 3
              END) as proximity_tier,
              ${match.isCompatibleSql} AS is_compatible
            FROM donors
            WHERE ${match.where}
            ORDER BY ${match.rankSql} ASC, proximity_tier ASC, id DESC LIMIT 15
          `).bind(reqDist, reqThana, reqThana, reqDist, match.exact, ...match.whereBinds, ...match.rankBinds).all();

          ctx.waitUntil(sendTelegramAlert(env, {
            id: reqId,
            blood_group: blood_group.trim().toUpperCase(),
            units: parsedUnits,
            patient_name: normalizedPatientName || "রোগী",
            hospital_name: normalizedHospital,
            district: reqDist,
            location: normalizedLocation,
            thana: reqThana,
            needed_by: normalizedNeededBy,
            requester_name: requesterName || "স্বজন",
            contact_phone: cleanPhone,
            note: normalizedNote,
            hemoglobin: isHemoglobinUnknown ? null : normalizedHemoglobin,
            hemoglobin_unknown: isHemoglobinUnknown ? 1 : 0
          }, matchedDonors || []));
          ctx.waitUntil(retryPendingTelegramDeliveries(env));

          invalidatePublicStatsCache(url.origin, ctx);
          return json({
            success: true,
            message: "জরুরি রক্তের আবেদন সফলভাবে গৃহীত হয়েছে! রক্তদাতাদের দ্রুত নোটিফিকেশন পাঠানো হচ্ছে।",
            request_id: reqId
          });
        } catch (err) {
          console.error("Blood request creation error:", String(err?.message || err).slice(0, 300));
          return json({ error: "অনুরোধ পাঠানো যায়নি। অনুগ্রহ করে আবার চেষ্টা করুন।" }, 500);
        }
      }

      if (path === "/api/admin/check-setup" && method === "GET") {
        const count = (await env.DB.prepare("SELECT COUNT(*) as c FROM admins").first())?.c || 0;
        return json({ needsSetup: count === 0 });
      }

      if (path === "/api/admin/setup" && method === "POST") {
        if (await isRateLimited(env, `admin-setup:${ip}`, 3, 60)) {
          return json({ error: "অনেকবার সেটআপ চেষ্টা করা হয়েছে। পরে আবার চেষ্টা করুন।" }, 429);
        }
        const count = (await env.DB.prepare("SELECT COUNT(*) as c FROM admins").first())?.c || 0;
        if (count > 0) {
          return json({ error: "অ্যাডমিন ইতিমধ্যে কনফিগার করা আছে। অনুগ্রহ করে লগইন করুন।" }, 400);
        }
        const { email, password, telegram_token, telegram_uids } = await request.json();
        if (!email || !password || password.length < 8) {
          return json({ error: "সঠিক ইমেইল ও কমপক্ষে ৮ অক্ষরের পাসওয়ার্ড দিন।" }, 400);
        }
        const { salt, stored } = await hashPasswordVersioned(password);
        const setupRes = await env.DB.prepare(
          "INSERT INTO admins (email, password_hash, salt, role) VALUES (?, ?, ?, 'superadmin')"
        ).bind(email.trim().toLowerCase(), stored, salt).run();

        const token = crypto.randomUUID().replace(/-/g, "");
        const expiresAt = sqliteExpiry(7);
        await env.DB.prepare(
          "INSERT INTO sessions (token, admin_email, expires_at) VALUES (?, ?, ?)"
        ).bind(await sha256Hex(token), email.trim().toLowerCase(), expiresAt).run();
        await logAdminAction(env, { adminId: setupRes.meta?.last_row_id || null, adminEmail: email.trim().toLowerCase(), action: "admin_setup", entityType: "admin", entityId: setupRes.meta?.last_row_id || null, ip });
        await env.DB.batch([
          env.DB.prepare("INSERT OR REPLACE INTO admin_settings (key, value) VALUES ('telegram_bot_token', ?)").bind(String(telegram_token || '').trim()),
          env.DB.prepare("INSERT OR REPLACE INTO admin_settings (key, value) VALUES ('telegram_admin_uids', ?)").bind(String(telegram_uids || '').trim()),
          env.DB.prepare("INSERT OR REPLACE INTO admin_settings (key, value) VALUES (?, ?)").bind(TELEGRAM_WEBHOOK_SECRET_KEY, env.TELEGRAM_WEBHOOK_SECRET || generateRandomToken(24))
        ]);

        return json({ success: true, token });
      }

      if (path === "/api/admin/login" && method === "POST") {
        const body = await request.json();
        const emailOrUser = (body.email || body.username || "").trim();
        const password = body.password || "";

        if (!emailOrUser || !password) {
          return json({ error: "ইমেইল এবং পাসওয়ার্ড দিন।" }, 400);
        }

        try {
          const ipLimited = await isRateLimited(env, `admin-login:ip:${getClientIP(request)}`, 10, 15, false);
          const accountLimited = await isRateLimited(env, `admin-login:account:${emailOrUser.toLowerCase()}`, 5, 15, false);
          if (ipLimited || accountLimited) {
            return json({ error: "অনেকবার লগইন চেষ্টা করা হয়েছে। ১৫ মিনিট পরে আবার চেষ্টা করুন।", code: "LOGIN_RATE_LIMITED" }, 429);
          }
        } catch (rateLimitError) {
          console.error("Admin login rate-limit check failed:", rateLimitError);
        }

        const user = await env.DB.prepare(
          "SELECT * FROM admins WHERE LOWER(email) = LOWER(?)"
        ).bind(emailOrUser).first();

        if (!user) {
          await logAdminAction(env, { adminEmail: emailOrUser.toLowerCase(), action: "login_failed", details: { reason: "unknown_account" }, ip });
          await recordRateLimit(env, `admin-login:ip:${getClientIP(request)}`).catch(() => {});
          await recordRateLimit(env, `admin-login:account:${emailOrUser.toLowerCase()}`).catch(() => {});
          return json({ error: "ইমেইল বা পাসওয়ার্ড সঠিক নয়।" }, 401);
        }

        const verify = await verifyAdminPassword(password, user);
        const isMatch = verify.ok;

        if (!isMatch) {
          await logAdminAction(env, { adminId: user.id, adminEmail: user.email, action: "login_failed", details: { reason: "wrong_password" }, ip });
          await recordRateLimit(env, `admin-login:ip:${getClientIP(request)}`).catch(() => {});
          await recordRateLimit(env, `admin-login:account:${emailOrUser.toLowerCase()}`).catch(() => {});
          return json({ error: "ইমেইল বা পাসওয়ার্ড সঠিক নয়।" }, 401);
        }

        // Legacy hash upgraded silently on successful login; the admin's
        // password itself never changes.
        let passwordRehashed = false;
        if (verify.needsRehash) {
          try {
            const upgraded = await hashPasswordVersioned(password);
            await env.DB.prepare("UPDATE admins SET password_hash = ?, salt = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
              .bind(upgraded.stored, upgraded.salt, user.id).run();
            passwordRehashed = true;
          } catch (_) {}
        }

        const token = crypto.randomUUID().replace(/-/g, "");
        const tokenHash = await sha256Hex(token);
        const expiresAt = sqliteExpiry(7);

        try {
          await env.DB.prepare(
            "INSERT OR REPLACE INTO admin_sessions (admin_id, token, expires_at) VALUES (?, ?, ?)"
          ).bind(user.id, tokenHash, expiresAt).run();
        } catch (_) {}
        try {
          await env.DB.prepare(
            "INSERT OR REPLACE INTO sessions (token, admin_email, expires_at) VALUES (?, ?, ?)"
          ).bind(tokenHash, user.email || emailOrUser, expiresAt).run();
        } catch (_) {}
        await logAdminAction(env, { adminId: user.id, adminEmail: user.email, action: "login_success", details: { password_rehashed: passwordRehashed }, ip });

        return json({
          success: true,
          token,
          user: { id: user.id, username: user.email || user.username, email: user.email, role: user.role || "superadmin" }
        }, 200, { 'Set-Cookie': `brybdpf_session=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=604800` });
      }

      if (path === "/api/admin/logout" && method === "POST") {
        const authHeader = request.headers.get("Authorization");
        let token = authHeader && authHeader.startsWith("Bearer ") ? authHeader.substring(7).trim() : "";
        if (!token) {
          const cookie = request.headers.get("Cookie") || "";
          token = cookie.match(/brybdpf_session=([a-f0-9\-]+)/i)?.[1] || "";
        }
        if (token) {
          const who = await getAuthenticatedAdmin(request, env).catch(() => null);
          const tokenHash = await sha256Hex(token);
          await env.DB.prepare("DELETE FROM sessions WHERE token IN (?, ?)").bind(tokenHash, token).run();
          await env.DB.prepare("DELETE FROM admin_sessions WHERE token IN (?, ?)").bind(tokenHash, token).run();
          if (who) await logAdminAction(env, { adminId: who.id, adminEmail: who.email, action: "logout", ip });
        }
        return json({ success: true }, 200, { 'Set-Cookie': 'brybdpf_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0' });
      }

      if (path.startsWith("/api/admin/")) {
        const admin = await getAuthenticatedAdmin(request, env);
        if (!admin) {
          return json({ error: "অননুমোদিত অ্যাক্সেস। অনুগ্রহ করে লগইন করুন।" }, 401);
        }

        if (path === "/api/admin/audit-log" && method === "GET") {
          await ensureAdminAuditLog(env);
          const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10) || 50));
          const { results } = await env.DB.prepare(
            "SELECT id, admin_email, action, entity_type, entity_id, details, created_at FROM admin_audit_log ORDER BY id DESC LIMIT ?"
          ).bind(limit).all();
          return json({ entries: results || [] });
        }

        if (path === "/api/admin/telegram-delivery" && method === "GET") {
          await ensureTelegramTables(env);
          const { results: statusRows } = await env.DB.prepare(
            "SELECT status, COUNT(*) AS count FROM telegram_alert_deliveries GROUP BY status"
          ).all();
          const { results: failures } = await env.DB.prepare(
            "SELECT request_id, admin_uid, status, attempt_count, last_error, last_attempt_at, next_attempt_at FROM telegram_alert_deliveries WHERE status IN ('failed', 'dead') ORDER BY last_attempt_at DESC LIMIT 20"
          ).all();
          const statuses = Object.fromEntries((statusRows || []).map(row => [row.status, row.count]));
          return json({
            statuses,
            dead: statuses.dead || 0,
            failures: failures || []
          });
        }

        if (path === "/api/admin/telegram-delivery/requeue" && method === "POST") {
          await ensureTelegramTables(env);
          const data = await request.json().catch(() => ({}));
          const requestId = Number(data.request_id);
          const adminUid = String(data.admin_uid || "");
          if (!Number.isFinite(requestId) || !adminUid) return json({ error: "request_id ও admin_uid দরকার" }, 400);
          const res = await env.DB.prepare(
            "UPDATE telegram_alert_deliveries SET status = 'pending', attempt_count = 0, alerted_at = NULL, alert_attempts = 0, next_attempt_at = datetime('now') WHERE request_id = ? AND admin_uid = ? AND status IN ('failed', 'dead')"
          ).bind(requestId, adminUid).run();
          if (!(res?.meta?.changes > 0)) return json({ error: "Requeue করার মতো failed/dead delivery পাওয়া যায়নি" }, 404);
          await logAdminAction(env, { adminId: admin.id, adminEmail: admin.email, action: "delivery_requeue", entityType: "blood_request", entityId: requestId, ip });
          ctx.waitUntil(retryPendingTelegramDeliveries(env));
          return json({ success: true, requeued: true });
        }

        if (path === "/api/admin/data" && method === "GET") {
          const [donorsRes, availRes, reqRes, pendingRes, completedRes] = await Promise.all([
            env.DB.prepare("SELECT count(*) as count FROM donors WHERE deleted_at IS NULL").first(),
            env.DB.prepare("SELECT count(*) as count FROM donors WHERE (is_available = 1 OR (next_available_date IS NOT NULL AND next_available_date <= date('now'))) AND is_active = 1").first(),
            env.DB.prepare("SELECT count(*) as count FROM blood_requests").first(),
            env.DB.prepare("SELECT count(*) as count FROM blood_requests WHERE COALESCE(status_norm, LOWER(TRIM(status))) IN ('pending', 'matched')").first(),
            env.DB.prepare("SELECT count(*) as count FROM blood_requests WHERE COALESCE(status_norm, LOWER(TRIM(status))) = 'fulfilled'").first()
          ]);
          const { results: recentRequests } = await env.DB.prepare(
            "SELECT * FROM blood_requests ORDER BY id DESC LIMIT 10"
          ).all();
          const { results: recentDonors } = await env.DB.prepare(
            "SELECT * FROM donors WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 10"
          ).all();

          const total_donors = donorsRes ? donorsRes.count : 0;
          const active_donors = availRes ? availRes.count : 0;
          const total_requests = reqRes ? reqRes.count : 0;
          const pending_requests = pendingRes ? pendingRes.count : 0;
          const completed_requests = completedRes ? completedRes.count : 0;

          return json({
            admin_email: admin.admin_email || admin.email || '',
            total_donors,
            active_donors,
            total_requests,
            pending_requests,
            stats: {
              total_donors,
              totalDonors: total_donors,
              available_donors: active_donors,
              availableDonors: active_donors,
              total_requests,
              totalRequests: total_requests,
              completed_requests,
              pending_requests
            },
            recentRequests: recentRequests || [],
            recentDonors: recentDonors || []
          });
        }

        if (path === "/api/admin/donors" && method === "GET") {
          const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
          const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10) || 20));
          const offset = (page - 1) * limit;

          const bg = url.searchParams.get("blood_group");
          const dist = url.searchParams.get("district");
          const q = url.searchParams.get("search") || url.searchParams.get("q");

          let query = "SELECT * FROM donors WHERE deleted_at IS NULL";
          const params = [];

          if (bg && bg !== "ALL") { query += " AND COALESCE(blood_group_norm, REPLACE(UPPER(TRIM(blood_group)), ' ', '')) = ?"; params.push(normalizeBloodGroup(bg)); }
          if (dist && dist !== "ALL") { query += " AND district = ?"; params.push(dist); }
          if (q) {
            const sq = searchQueryNorm(q);
            // Phone-prefix search uses the phone_norm index (range scan);
            // name/area substring search uses the single search_norm column.
            if (sq.phone.startsWith('01') && sq.phone.length >= 4) { query += " AND phone_norm >= ? AND phone_norm < ?"; params.push(sq.phone, sq.phone + '~'); }
            else { query += " AND COALESCE(search_norm, lower(name || ' ' || phone || ' ' || coalesce(area,''))) LIKE ?"; params.push(`%${sq.text}%`); }
          }

          const countQuery = query.replace("SELECT *", "SELECT COUNT(*) as c");
          const totalCount = (await env.DB.prepare(countQuery).bind(...params).first())?.c || 0;

          query += " ORDER BY id DESC LIMIT ? OFFSET ?";
          params.push(limit, offset);

          const { results: donors } = await env.DB.prepare(query).bind(...params).all();

          return json({
            donors: donors || [],
            total: totalCount,
            page,
            totalPages: Math.ceil(totalCount / limit)
          });
        }

        if (path.startsWith("/api/admin/donors/") && path.endsWith("/toggle") && method === "POST") {
          const donorId = path.split("/")[4];
          if (!/^\d+$/.test(donorId)) return json({ error: "অবৈধ ডোনার আইডি" }, 400);
          const donor = await env.DB.prepare("SELECT is_available, is_active, deleted_at FROM donors WHERE id = ?").bind(donorId).first();
          if (!donor || donor.deleted_at) return json({ error: "ডোনার পাওয়া যায়নি" }, 404);

          const currentStatus = donor.is_active !== undefined ? donor.is_active : donor.is_available;
          const newStatus = currentStatus ? 0 : 1;
          await env.DB.prepare(
            "UPDATE donors SET is_available = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
          ).bind(newStatus, newStatus, donorId).run();
          await logAdminAction(env, { adminId: admin.id, adminEmail: admin.email, action: "donor_toggle", entityType: "donor", entityId: Number(donorId), details: { is_active: newStatus }, ip });
          invalidatePublicStatsCache(url.origin, ctx);
          return json({ success: true, is_active: newStatus, is_available: newStatus });
        }

        if (path.startsWith("/api/admin/donors/") && method === "DELETE") {
          const donorId = path.split("/")[4];
          if (!/^\d+$/.test(donorId)) return json({ error: "অবৈধ ডোনার আইডি" }, 400);
          const donor = await env.DB.prepare("SELECT id, deleted_at FROM donors WHERE id = ?").bind(donorId).first();
          if (!donor) return json({ error: "ডোনার পাওয়া যায়নি" }, 404);
          // Archive instead of deleting: donor data is never destroyed.
          await env.DB.prepare(
            "UPDATE donors SET is_active = 0, is_available = 0, deleted_at = COALESCE(deleted_at, datetime('now')), updated_at = CURRENT_TIMESTAMP WHERE id = ?"
          ).bind(donorId).run();
          await logAdminAction(env, { adminId: admin.id, adminEmail: admin.email, action: "donor_archive", entityType: "donor", entityId: Number(donorId), ip });
          invalidatePublicStatsCache(url.origin, ctx);
          return json({ success: true, archived: true });
        }

        if (path === "/api/admin/requests" && method === "GET") {
          const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
          const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "10", 10) || 10));
          const offset = (page - 1) * limit;

          const days = parseInt(url.searchParams.get("days") || "0", 10);
          const status = url.searchParams.get("status");
          const search = String(url.searchParams.get("search") || "").trim().slice(0, 80);
          const districtFilter = String(url.searchParams.get("district") || "").trim().slice(0, 80);

          let query = "SELECT * FROM blood_requests WHERE 1=1";
          const params = [];

          if (days > 0) {
            query += " AND created_at >= datetime('now', '-' || ? || ' days')";
            params.push(days);
          }

          if (status && status !== "ALL") {
            query += " AND COALESCE(status_norm, LOWER(TRIM(status))) = LOWER(?)";
            params.push(status);
          }
          if (districtFilter && districtFilter !== "ALL") {
            query += " AND district = ?";
            params.push(districtFilter);
          }
          if (search) {
            const sq = searchQueryNorm(search);
            if (sq.phone.startsWith('01') && sq.phone.length >= 4) {
              query += " AND ((phone_norm >= ? AND phone_norm < ?) OR id = ?)";
              params.push(sq.phone, sq.phone + '~', parseInt(sq.phone, 10) || -1);
            } else {
              query += " AND (COALESCE(search_norm, lower(patient_name || ' ' || contact_phone || ' ' || hospital_name)) LIKE ? OR CAST(id AS TEXT) = ?)";
              params.push(`%${sq.text}%`, normalizeDigits(search).replace(/[^0-9]/g, "") || search);
            }
          }

          const countQuery = query.replace("SELECT *", "SELECT COUNT(*) as c");
          const totalCount = (await env.DB.prepare(countQuery).bind(...params).first())?.c || 0;

          query += " ORDER BY id DESC LIMIT ? OFFSET ?";
          params.push(limit, offset);

          const { results: requests } = await env.DB.prepare(query).bind(...params).all();

          return json({
            requests: requests || [],
            total: totalCount,
            page,
            totalPages: Math.ceil(totalCount / limit)
          });
        }

        if (path.startsWith("/api/admin/requests/") && path.endsWith("/match-donors") && method === "GET") {
          const parts = path.split("/");
          const reqId = parts[4];
          if (!/^\d+$/.test(reqId)) return json({ error: "অবৈধ রিকোয়েস্ট আইডি" }, 400);
          const reqItem = await env.DB.prepare("SELECT * FROM blood_requests WHERE id = ?").bind(reqId).first();
          if (!reqItem) return json({ error: "অনুরোধ পাওয়া যায়নি" }, 404);

          const reqThana = reqItem.thana || "";
          const reqDist = (reqItem.district || "রংপুর").trim();

          const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
          const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get("limit") || "15", 10) || 15));
          const offset = (page - 1) * limit;
          const match = await compatibleDonorMatch(env, reqItem.blood_group);
          const count = (await env.DB.prepare(`SELECT COUNT(*) AS c FROM donors WHERE ${match.where}`).bind(...match.whereBinds).first())?.c || 0;
          const { results: donors } = await env.DB.prepare(`
            SELECT id, name, blood_group, blood_group_norm, district, thana, area, current_address, phone, age, last_donation_date, total_donations,
              (CASE WHEN district = ? AND thana = ? AND ? != '' THEN 1 WHEN district = ? THEN 2 ELSE 3 END) as proximity_tier,
              ${match.isCompatibleSql} AS is_compatible
            FROM donors WHERE ${match.where}
            ORDER BY ${match.rankSql} ASC, proximity_tier ASC, id DESC LIMIT ? OFFSET ?
          `).bind(reqDist, reqThana, reqThana, reqDist, match.exact, ...match.whereBinds, ...match.rankBinds, limit, offset).all();

          return json({ request: reqItem, donors: donors || [], total: count, page, totalPages: Math.max(1, Math.ceil(count / limit)) });
        }

        if (path.startsWith("/api/admin/requests/") && path.endsWith("/status") && method === "POST") {
          const reqId = path.split("/")[4];
          if (!/^\d+$/.test(reqId)) return json({ error: "অবৈধ রিকোয়েস্ট আইডি" }, 400);
          const { status } = await request.json();
          const allowedStatuses = new Set(['Pending', 'Matched', 'Fulfilled', 'Closed']);
          if (!allowedStatuses.has(status)) return json({ error: 'অবৈধ স্ট্যাটাস' }, 400);

          const requestExists = await env.DB.prepare("SELECT id, status FROM blood_requests WHERE id = ?").bind(reqId).first();
          if (!requestExists) return json({ error: "রিকোয়েস্ট পাওয়া যায়নি" }, 404);
          await env.DB.prepare(
            "UPDATE blood_requests SET status = ?, status_norm = ? WHERE id = ?"
          ).bind(status, normalizeStatus(status), reqId).run();
          await logAdminAction(env, { adminId: admin.id, adminEmail: admin.email, action: "request_status", entityType: "blood_request", entityId: Number(reqId), details: { from: requestExists.status, to: status }, ip });
          invalidatePublicStatsCache(url.origin, ctx);

          return json({ success: true, status });
        }

        if (path === "/api/admin/settings" && method === "GET") {
          const { results: settings } = await env.DB.prepare("SELECT key, value FROM admin_settings WHERE key IN ('telegram_bot_token', 'telegram_admin_uids')").all();
          const settingsMap = {};
          for (const item of (settings || [])) {
            if (item.key === 'telegram_bot_token') {
              const value = String(item.value || '');
              settingsMap.telegram_bot_token_masked = value ? `${value.slice(0, 6)}…${value.slice(-4)}` : '';
            } else {
              settingsMap[item.key] = item.value;
            }
          }
          return json(settingsMap);
        }

        if (path === "/api/admin/settings" && method === "POST") {
          const data = await request.json();
          const updates = {};
          // Empty values never overwrite a saved token/uid list — an untouched
          // password field in the admin UI must not wipe the bot config.
          if (typeof data.telegram_bot_token === 'string' && data.telegram_bot_token.trim()) {
            const tokenValue = data.telegram_bot_token.trim();
            if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(tokenValue)) {
              return json({ success: false, error: "বট টোকেনের ফরম্যাট ঠিক নেই।" }, 400);
            }
            updates.telegram_bot_token = tokenValue;
          }
          if (typeof data.telegram_admin_uids === 'string' && data.telegram_admin_uids.trim()) {
            if (!parseTelegramAdminUids(data.telegram_admin_uids).length) {
              return json({ success: false, error: "কমপক্ষে একটি বৈধ Telegram admin ID দিন।" }, 400);
            }
            updates.telegram_admin_uids = data.telegram_admin_uids.trim();
          }
          for (const [key, value] of Object.entries(updates)) {
            await env.DB.prepare(
              "INSERT INTO admin_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP"
            ).bind(key, value).run();
          }

          let webhook = { configured: false, skipped: true };
          if (updates.telegram_bot_token) {
            if (!isProductionOrigin(url.origin, env)) {
              // Saved, but never point the production bot at a preview origin.
              webhook = { configured: false, skipped: 'preview' };
            } else {
              try {
                const webhookUrl = `${url.origin}/api/telegram/webhook`;
                const secretRow = await env.DB.prepare("SELECT value FROM admin_settings WHERE key = ?").bind(TELEGRAM_WEBHOOK_SECRET_KEY).first();
                const webhookSecret = env.TELEGRAM_WEBHOOK_SECRET || secretRow?.value || generateRandomToken(24);
                if (!secretRow?.value && !env.TELEGRAM_WEBHOOK_SECRET) {
                  await env.DB.prepare("INSERT OR REPLACE INTO admin_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)").bind(TELEGRAM_WEBHOOK_SECRET_KEY, webhookSecret).run();
                }
                const tgRes = await telegramFetch(`https://api.telegram.org/bot${updates.telegram_bot_token}/setWebhook`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    url: webhookUrl,
                    secret_token: webhookSecret,
                    drop_pending_updates: false,
                    allowed_updates: ["message", "callback_query"]
                  })
                });
                const tgData = await tgRes.json().catch(() => ({}));
                webhook = tgData.ok
                  ? { configured: true }
                  : { configured: false, error: String(tgData.description || `HTTP ${tgRes.status}`).slice(0, 200) };
              } catch (e) {
                console.error('Telegram webhook setup failed', String(e?.message || e).slice(0, 200));
                webhook = { configured: false, error: 'webhook setup request failed' };
              }
            }
          }

          if (Object.keys(updates).length) {
            await logAdminAction(env, { adminId: admin.id, adminEmail: admin.email, action: "settings_update", entityType: "settings", details: { keys: Object.keys(updates), webhook_configured: webhook.configured === true }, ip });
          }
          return json({
            success: true,
            saved: Object.keys(updates),
            webhook,
            message: webhook.configured === false && webhook.error
              ? "সেটিংস সংরক্ষিত হয়েছে, কিন্তু webhook সেট হয়নি।"
              : "সেটিংস সংরক্ষিত হয়েছে!"
          });
        }

        if (path === "/api/admin/change-password" && method === "POST") {
          const { current_password, new_password } = await request.json();
          if (!current_password || !new_password || new_password.length < 8) {
            return json({ error: "কমপক্ষে ৮ অক্ষরের নতুন পাসওয়ার্ড দিন।" }, 400);
          }

          const user = await env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(admin.id).first();
          if (!user) return json({ error: "ব্যবহারকারী পাওয়া যায়নি" }, 404);

          const isCurrentMatch = (await verifyAdminPassword(current_password, user)).ok;

          if (!isCurrentMatch) {
            return json({ error: "বর্তমান পাসওয়ার্ড সঠিক নয়।" }, 400);
          }

          const upgraded = await hashPasswordVersioned(new_password);

          await env.DB.prepare(
            "UPDATE admins SET password_hash = ?, salt = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
          ).bind(upgraded.stored, upgraded.salt, admin.id).run();

          const authHeader = request.headers.get("Authorization") || "";
          const currentToken = authHeader.startsWith("Bearer ")
            ? authHeader.substring(7).trim()
            : (request.headers.get("Cookie") || "").match(/brybdpf_session=([a-f0-9\-]+)/i)?.[1] || "";
          if (currentToken) {
            const currentHash = await sha256Hex(currentToken);
            await env.DB.prepare("DELETE FROM sessions WHERE token NOT IN (?, ?) AND (admin_email = ? OR admin_email = ?)")
              .bind(currentHash, currentToken, user.email, user.admin_email || user.email).run();
            await env.DB.prepare("DELETE FROM admin_sessions WHERE token NOT IN (?, ?) AND admin_id = ?")
              .bind(currentHash, currentToken, admin.id).run();
          }
          await logAdminAction(env, { adminId: admin.id, adminEmail: admin.email, action: "password_change", entityType: "admin", entityId: admin.id, ip });

          return json({ success: true, message: "পাসওয়ার্ড সফলভাবে পরিবর্তন করা হয়েছে!" });
        }

        if (path === "/api/admin/test-telegram" && method === "POST") {
          if (!isProductionOrigin(url.origin, env)) {
            return json({ success: false, error: "Preview থেকে টেস্ট পাঠানো যাবে না — এতে production bot-এর webhook সরে যাবে।" }, 403);
          }
          const tokenRes = await env.DB.prepare("SELECT value FROM admin_settings WHERE key = 'telegram_bot_token'").first();
          if (!tokenRes?.value) return json({ success: false, error: "টেলিগ্রাম বট টোকেন কনফিগার করা নেই।" }, 400);
          const uidRow = await env.DB.prepare("SELECT value FROM admin_settings WHERE key = 'telegram_admin_uids'").first();
          const testUids = parseTelegramAdminUids(uidRow?.value || env.TELEGRAM_ADMIN_IDS || '');
          if (!testUids.length) return json({ success: false, error: "কোনো বৈধ Telegram admin ID কনফিগার করা নেই। উদাহরণ: 7430012162" }, 400);
          const secretRow = await env.DB.prepare("SELECT value FROM admin_settings WHERE key = ?").bind(TELEGRAM_WEBHOOK_SECRET_KEY).first();
          const webhookSecret = env.TELEGRAM_WEBHOOK_SECRET || secretRow?.value || generateRandomToken(24);
          if (!secretRow?.value && !env.TELEGRAM_WEBHOOK_SECRET) {
            await env.DB.prepare("INSERT OR REPLACE INTO admin_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)").bind(TELEGRAM_WEBHOOK_SECRET_KEY, webhookSecret).run();
          }
          const webhookResponse = await telegramFetch(`https://api.telegram.org/bot${tokenRes.value}/setWebhook`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: `${url.origin}/api/telegram/webhook`, secret_token: webhookSecret, drop_pending_updates: false, allowed_updates: ["message", "callback_query"] })
          });
          const webhookData = await webhookResponse.json().catch(() => ({}));
          const testRequestId = -Date.now();
          const testRequest = {
            id: testRequestId,
            patient_name: "পরীক্ষামূলক রোগী",
            blood_group: "O+",
            units: 1,
            hemoglobin: "13.2",
            hemoglobin_unknown: false,
            hospital_name: "রংপুর মেডিকেল কলেজ হাসপাতাল",
            district: "রংপুর",
            thana: "সদর",
            location: "মেডিকেল মোড়",
            contact_phone: "01700000000",
            needed_by: "জরুরি",
            note: "BRYBDPF টেলিগ্রাম বট টেস্ট সফল!",
            requester_name: "BRYBDPF টেস্ট অ্যাডমিন",
            requester_current_address: "রংপুর"
          };
          const sampleDonors = [
            { name: "করিম হোসেন", blood_group: "O+", district: "রংপুর", area: "মেডিকেল মোড়", phone: "01711111111" }
          ];
          let delivery;
          try {
            delivery = await sendTelegramAlert(env, testRequest, sampleDonors);
          } finally {
            await env.DB.prepare("DELETE FROM telegram_alert_deliveries WHERE request_id = ?").bind(testRequestId).run().catch(() => {});
          }
          await logAdminAction(env, { adminId: admin.id, adminEmail: admin.email, action: "telegram_test", details: { recipients: testUids.length, text_sent: delivery?.textSent || 0 }, ip });
          return json({
            success: (delivery?.textSent || 0) > 0,
            recipients: testUids.length,
            text_sent: delivery?.textSent || 0,
            webhook_configured: webhookData.ok === true,
            message: `টেলিগ্রাম টেস্ট মেসেজ ${delivery?.textSent || 0} জন admin-কে পাঠানো হয়েছে।`
          });
        }
      }

      if (path === "/" || path === "/index.html") {
        if (env.ASSETS) {
          const assetPath = path === "/index.html" ? "/index.html" : "/";
          const assetRes = await env.ASSETS.fetch(new Request(`${url.origin}${assetPath}`, request));
          if (assetRes.status === 200) {
            const h = new Headers(assetRes.headers);
            h.set("Content-Type", "text/html; charset=UTF-8");
            h.delete("Access-Control-Allow-Origin");
            h.set("Content-Security-Policy", HTML_CSP);
            return new Response(assetRes.body, { status: 200, headers: h });
          }
        }
        return context.next();
      }

      if (path === "/admin" || path === "/admin/" || path === "/admin.html") {
        if (env.ASSETS) {
          let assetRes = await env.ASSETS.fetch(new Request(`${url.origin}/admin`, request));
          if (assetRes.status >= 300 && assetRes.status < 400) {
            const loc = assetRes.headers.get("Location");
            if (loc) {
              const target = new URL(loc, url.origin);
              if (target.pathname !== "/admin" && target.pathname !== "/admin.html") {
                assetRes = await env.ASSETS.fetch(new Request(target, request));
              }
            }
          }
          if (assetRes.status === 200) {
            const h = new Headers(assetRes.headers);
            h.set("Content-Type", "text/html; charset=UTF-8");
            h.delete("Access-Control-Allow-Origin");
            h.set("Cache-Control", "no-cache, no-store, must-revalidate, max-age=0");
            h.set("Pragma", "no-cache");
            h.set("Expires", "0");
            h.set("Content-Security-Policy", HTML_CSP);
            return new Response(assetRes.body, { status: 200, headers: h });
          }
        }
        return context.next();
      }
      return context.next();
    } catch (uncaughtError) {
      console.error("Uncaught application error:", String(uncaughtError?.stack || uncaughtError?.message || uncaughtError).slice(0, 500));
      return json({ error: "সাময়িক সমস্যা হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।" }, 500);
    }

}
