/*
 * QFL Extension Finder - simple Node.js server (no frameworks, no npm install)
 *
 * Storage : data.json    (the phone + email list - private, served only through /api)
 * Settings: config.json  (admin password - stored encrypted - and email settings)
 * History : logs/data-changes.log  (the old record, each time one is edited or deleted)
 *
 * Run:  node server.js      then open http://localhost:4000
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mailer = require('./mailer');
const xlsx = require('./xlsx');
const { guessDepartment } = require('./departments');

const PORT = process.env.PORT || 4000;
const DIR = __dirname;
const DATA_FILE = path.join(DIR, 'data.json');
const CONFIG_FILE = path.join(DIR, 'config.json');
const DATA_UPLOAD_BACKUP = path.join(DIR, 'data.upload-backup.json');
const LOG_DIR = path.join(DIR, 'logs');
const CHANGE_LOG = path.join(LOG_DIR, 'data-changes.log');

/* =========================================================
   1. FILE STORAGE
   ========================================================= */

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return fallback; }
}

function writeJsonSafely(file, value) {
  // write to a temp file first, then rename - a crash can never leave a half file
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function readData() {
  const arr = readJson(DATA_FILE, []);
  return Array.isArray(arr) ? arr : [];
}
function writeData(list) { writeJsonSafely(DATA_FILE, list); }

/* Change log: one JSON line for every record that was edited or deleted, with
   the time, the fields that changed and the complete old record.
   changes: [{ action, old, now }]   ("now" is null for a delete) */
function logChanges(changes, ip) {
  const d = new Date(), p2 = n => String(n).padStart(2, '0');
  const time = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' +
    p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
  const lines = changes.map(c => {
    const line = { time: time, action: c.action, ip: ip, id: c.old.id, name: c.old.name };
    if (c.now) {
      line.changed = {};
      Object.keys(c.now).forEach(k => {
        if (clean(c.old[k]) !== clean(c.now[k])) line.changed[k] = { old: clean(c.old[k]), new: clean(c.now[k]) };
      });
      if (!Object.keys(line.changed).length) return '';      // saved without changing anything
    }
    line.oldRecord = c.old;
    return JSON.stringify(line) + '\n';
  }).join('');
  if (!lines) return;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(CHANGE_LOG, lines, 'utf8');
  } catch (e) {
    // the data itself is already saved - do not report the save as failed
    console.error('  [log] Could not write ' + CHANGE_LOG + ': ' + e.message);
  }
}

/* The newest entries first, for the admin page. The filters look through the
   whole file, not only the entries that fit on the page.
   from / to: "YYYY-MM-DD", both days included. text: any part of the action,
   computer, old or new value, or the contact's name, extension or email. */
const LOG_VIEW_MAX = 500;
function changeMatches(e, from, to, text) {
  const day = clean(e.time).slice(0, 10);
  if ((from && day < from) || (to && day > to)) return false;
  if (!text) return true;
  const old = e.oldRecord || {};
  let parts = [e.action, e.ip, e.name, old.ext, old.email];
  if (e.changed) Object.keys(e.changed).forEach(k => parts.push(e.changed[k].old, e.changed[k].new));
  else parts = parts.concat(old.designation, old.department, old.status);
  return parts.some(v => clean(v).toLowerCase().indexOf(text) !== -1);
}
function readChanges(from, to, text) {
  let raw = '';
  try { raw = fs.readFileSync(CHANGE_LOG, 'utf8'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }      // no file yet = nothing changed yet
  const all = [];
  raw.split('\n').forEach(l => {
    if (!l.trim()) return;
    try { all.push(JSON.parse(l)); } catch (e) { /* a damaged line is left out */ }
  });
  const found = all.filter(e => changeMatches(e, from, to, text));
  return { total: all.length, found: found.length, entries: found.slice(-LOG_VIEW_MAX).reverse() };
}

function readConfig() { return readJson(CONFIG_FILE, {}); }
function writeConfig(cfg) { writeJsonSafely(CONFIG_FILE, cfg); }

function nextId(list) {
  return list.reduce((max, r) => Math.max(max, Number(r.id) || 0), 0) + 1;
}
function clean(v) { return String(v == null ? '' : v).trim(); }

/* =========================================================
   2. PASSWORD ENCRYPTION  (scrypt + random salt)
   -----------------------------------------------------------
   The password itself is never written to config.json. What is
   stored is a scrypt hash of it plus a random salt. A hash cannot
   be turned back into the password, so even someone who opens
   config.json cannot read it.
   ========================================================= */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(plain), salt, SCRYPT.keylen,
    { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }).toString('hex');
  return {
    algo: 'scrypt',
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: SCRYPT.keylen,
    salt: salt,
    hash: hash,
    changedAt: new Date().toISOString()
  };
}

function verifyPassword(plain, stored) {
  if (!stored || !stored.salt || !stored.hash) return false;
  try {
    const test = crypto.scryptSync(String(plain), stored.salt, stored.keylen || 64,
      { N: stored.N || SCRYPT.N, r: stored.r || SCRYPT.r, p: stored.p || SCRYPT.p });
    const real = Buffer.from(stored.hash, 'hex');
    if (real.length !== test.length) return false;
    return crypto.timingSafeEqual(real, test);   // constant time - no timing guesses
  } catch (e) { return false; }
}

function setPassword(plain) {
  const cfg = readConfig();
  cfg.adminPassword = hashPassword(plain);
  delete cfg.adminPin;          // old plain-text field, gone for good
  writeConfig(cfg);
}

// Turn any old plain-text password into an encrypted one, once, at startup.
function migratePassword() {
  const cfg = readConfig();
  const plain =
    (typeof cfg.adminPassword === 'string' && cfg.adminPassword) ? cfg.adminPassword :
    (typeof cfg.adminPin === 'string' && cfg.adminPin) ? cfg.adminPin : null;

  if (plain !== null) {
    cfg.adminPassword = hashPassword(plain);
    delete cfg.adminPin;
    writeConfig(cfg);
    console.log('  [setup] Password encrypted in config.json (the plain text is now removed).');
    return;
  }
  if (!cfg.adminPassword || !cfg.adminPassword.hash) {
    cfg.adminPassword = hashPassword('1234');
    delete cfg.adminPin;
    writeConfig(cfg);
    console.log('  [setup] No password found - default password "1234" created. Please change it.');
  }
}

function passwordProblem(pw) {
  pw = String(pw == null ? '' : pw);
  if (pw.length < 4) return 'Password must be at least 4 characters.';
  if (pw.length > 72) return 'Password is too long (max 72 characters).';
  return null;
}

/* =========================================================
   3. LOGIN SESSIONS
   ========================================================= */

const SESSION_HOURS = 8;
const sessions = {};          // token -> { expires }

function newSession() {
  const token = crypto.randomBytes(24).toString('hex');
  sessions[token] = { expires: Date.now() + SESSION_HOURS * 3600 * 1000 };
  return token;
}
function sessionOk(token) {
  const s = sessions[String(token || '')];
  if (!s) return false;
  if (Date.now() > s.expires) { delete sessions[token]; return false; }
  s.expires = Date.now() + SESSION_HOURS * 3600 * 1000;   // keep alive while in use
  return true;
}
function dropAllSessions() { Object.keys(sessions).forEach(k => delete sessions[k]); }

/* =========================================================
   4. FORGOT PASSWORD - one-time code (OTP)
   ========================================================= */

const OTP_MINUTES = 10;
const OTP_MAX_TRIES = 5;
let otp = null;               // { hash, salt, expires, tries, to }

function makeOtp() {
  const code = String(crypto.randomInt(100000, 1000000));   // 6 digits
  const salt = crypto.randomBytes(8).toString('hex');
  otp = {
    salt: salt,
    hash: crypto.createHash('sha256').update(salt + code).digest('hex'),   // the code itself is not kept
    expires: Date.now() + OTP_MINUTES * 60000,
    tries: 0
  };
  return code;
}
function otpOk(given) {
  if (!otp) return { ok: false, error: 'No code has been requested. Click "Forgot password" first.' };
  if (Date.now() > otp.expires) { otp = null; return { ok: false, error: 'That code has expired. Please request a new one.' }; }
  if (otp.tries >= OTP_MAX_TRIES) { otp = null; return { ok: false, error: 'Too many wrong codes. Please request a new one.' }; }
  const test = crypto.createHash('sha256').update(otp.salt + String(given || '').trim()).digest('hex');
  if (test !== otp.hash) { otp.tries++; return { ok: false, error: 'Wrong code. ' + (OTP_MAX_TRIES - otp.tries) + ' tries left.' }; }
  return { ok: true };
}

function maskEmail(addr) {
  addr = String(addr || '');
  const at = addr.indexOf('@');
  if (at < 1) return 'the address in config.json';
  const name = addr.slice(0, at);
  const keep = name.slice(0, Math.min(2, name.length));
  return keep + '*'.repeat(Math.max(3, name.length - keep.length)) + addr.slice(at);
}

/* =========================================================
   5. SMALL HTTP HELPERS
   ========================================================= */

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 1e6) { req.destroy(); reject(new Error('Body too large')); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); }
      catch (e) { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

// raw bytes of the request body (used for the Excel upload)
function readRaw(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) { req.destroy(); reject(new Error('File is too large.')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon'
};

// never let a browser download these
// data.json holds the Inactive records too - those must only reach a logged-in admin
const PRIVATE_FILES = ['config.json', 'config.json.tmp', 'otp.log', 'mailer.js', 'server.js',
  'xlsx.js', 'departments.js', 'data.json', 'data.json.tmp', 'data.backup.json',
  'data.upload-backup.json'];

/* friendly page addresses -> the real file on disk.
   "/" is the Bookmarks page, the phone list lives at "/phonebook".
   The plain .html names still work, so old links do not break. */
const PAGES = {
  '/': 'bookmark.html',
  '/bookmark': 'bookmark.html',
  '/phonebook': 'index.html'
};

function serveStatic(res, urlPath) {
  const key = urlPath.length > 1 ? urlPath.replace(/[/]+$/, '') : urlPath;
  const rel = PAGES[key.toLowerCase()] || urlPath.replace(/^\/+/, '');
  const file = path.join(DIR, path.normalize(rel).replace(/^(\.\.[\/\\])+/, ''));
  const inLogs = /^logs([^a-z0-9]|$)/i.test(path.relative(DIR, file));   // old records, one-time codes
  if (inLogs || PRIVATE_FILES.indexOf(path.basename(file).toLowerCase()) !== -1) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden');
  }
  if (!file.startsWith(DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'no-store'
  });
  fs.createReadStream(file).pipe(res);
}

/* brute-force slowdown: lockout.maxWrongTries wrong tries from one computer =
   lockout.waitSeconds wait. Both come from config.json, read on every check,
   so an edit there takes effect without a restart. */
function lockoutSettings() {
  const l = readConfig().lockout || {};
  const max = Number(l.maxWrongTries), wait = Number(l.waitSeconds);
  return { max: max > 0 ? max : 100, wait: wait > 0 ? wait : 60 };
}
function waitMessage(prefix) {
  return prefix + ' Please wait ' + lockoutSettings().wait + ' seconds.';
}
const attempts = {};
function lockedOut(ip) {
  const a = attempts[ip];
  if (!a) return false;
  const l = lockoutSettings();
  if (Date.now() - a.at > l.wait * 1000) { delete attempts[ip]; return false; }
  return a.n >= l.max;
}
function noteFail(ip) {
  const a = attempts[ip] || { n: 0, at: Date.now() };
  a.n++; a.at = Date.now();
  attempts[ip] = a;
}

/* =========================================================
   6. RECORD VALIDATION
   ========================================================= */

const EXT_RE = /^[0-9/\- ]+$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normStatus(v) {
  const s = clean(v).toLowerCase();
  return (s === '' || s === 'active') ? 'Active' : 'Inactive';
}

// visitors only ever see the Active records
function isActive(r) { return normStatus(r.status) === 'Active'; }

/* A record needs a name plus an extension, an email address, or both.
   An email with no department gets one guessed from the address. */
function validate(body, list, ignoreId) {
  const rec = {
    name: clean(body.name).replace(/\s+/g, ' '),
    ext: clean(body.ext),
    email: clean(body.email).toLowerCase(),
    designation: clean(body.designation),
    department: clean(body.department),
    status: normStatus(body.status)
  };
  if (!rec.name) return { error: 'Name is required.' };
  if (!rec.ext && !rec.email) return { error: 'An extension number or an email address is required.' };
  if (rec.ext && !EXT_RE.test(rec.ext)) return { error: 'Extension may contain only digits, spaces, - and /.' };
  if (rec.email && !EMAIL_RE.test(rec.email)) return { error: 'That does not look like an email address.' };
  if (!rec.department && rec.email) rec.department = guessDepartment(rec.email);
  const warns = [];
  const extClash = rec.ext && list.find(r => r.ext === rec.ext && r.id !== ignoreId);
  if (extClash) warns.push('Extension ' + rec.ext + ' is also used by ' + extClash.name + '.');
  const mailClash = rec.email && list.find(r => clean(r.email).toLowerCase() === rec.email && r.id !== ignoreId);
  if (mailClash) warns.push(rec.email + ' is also used by ' + mailClash.name + '.');
  return warns.length ? { warn: warns.join(' '), rec: rec } : { rec: rec };
}

/* Excel upload for the phone list. Columns are found by their header text.
   A row is matched to an existing record by its ID (our own download has an
   ID column), otherwise by name + extension, or - for a row without an
   extension - by email address. Matched records are updated, the rest are
   added. Records that are not in the file are kept. */
function contactKey(name, ext) {
  return (clean(name).replace(/\s+/g, ' ') + '|' + clean(ext).replace(/\s+/g, ' ')).toLowerCase();
}

function importContacts(buf, ip) {
  const rows = xlsx.read(buf);
  let h = -1, col = null;
  for (let i = 0; i < Math.min(rows.length, 10) && h === -1; i++) {
    const head = rows[i].map(c => clean(c).toLowerCase());
    const find = test => head.findIndex(test);
    const c = {
      id: find(t => t === 'id'),
      name: find(t => t.indexOf('name') !== -1),
      ext: find(t => t.indexOf('ext') !== -1),
      email: find(t => t.indexOf('email') !== -1 || t.indexOf('e-mail') !== -1),
      designation: find(t => t.indexOf('designation') !== -1 || t === 'title'),
      department: find(t => t.indexOf('department') !== -1 || t === 'dept'),
      status: find(t => t.indexOf('status') !== -1)
    };
    if (c.name !== -1 && (c.ext !== -1 || c.email !== -1)) { h = i; col = c; }
  }
  if (h === -1) throw new Error('No "Name" plus "Extension" or "Email" columns were found at the top of the sheet.');

  const list = readData();
  const byId = {};
  list.forEach(r => { byId[r.id] = r; });
  const used = {};               // each existing record is matched at most once
  const changes = [];            // for the change log
  const out = { added: 0, updated: 0, unchanged: 0, skipped: 0 };

  rows.slice(h + 1).forEach(row => {
    const get = i => (i === -1 ? '' : clean(row[i]));
    const rec = {
      name: get(col.name).replace(/\s+/g, ' '),
      ext: get(col.ext),
      email: get(col.email).toLowerCase(),
      designation: get(col.designation),
      department: get(col.department),
      status: col.status === -1 ? '' : normStatus(get(col.status))
    };
    if (!rec.name && !rec.ext && !rec.email && !rec.designation && !rec.department) return;   // empty line
    if (!rec.name || (rec.ext && !EXT_RE.test(rec.ext)) || (rec.email && !EMAIL_RE.test(rec.email))) {
      out.skipped++; return;
    }

    let old = null;
    const id = Number(get(col.id));
    if (id && byId[id] && !used[id]) old = byId[id];
    if (!old && rec.ext) {
      const key = contactKey(rec.name, rec.ext);
      const same = list.filter(r => !used[r.id] && contactKey(r.name, r.ext) === key);
      old = same.find(r => clean(r.department).toLowerCase() === rec.department.toLowerCase()) || same[0] || null;
    }
    if (!old && !rec.ext && rec.email) {
      old = list.find(r => !used[r.id] && !clean(r.ext) && clean(r.email).toLowerCase() === rec.email) || null;
    }
    // a column that is not in the file keeps the old value
    if (old) {
      if (col.ext === -1) rec.ext = clean(old.ext);
      if (col.email === -1) rec.email = clean(old.email);
      if (col.designation === -1) rec.designation = clean(old.designation);
      if (col.department === -1) rec.department = clean(old.department);
      if (col.status === -1) rec.status = normStatus(old.status);
    }
    if (!rec.status) rec.status = 'Active';
    if (!rec.ext && !rec.email) { out.skipped++; return; }
    if (!rec.department && rec.email) rec.department = guessDepartment(rec.email);

    if (!old) {
      const added = Object.assign({ id: nextId(list) }, rec);
      list.push(added);
      byId[added.id] = added;
      used[added.id] = true;
      out.added++;
      return;
    }
    used[old.id] = true;
    if (old.name === rec.name && old.ext === rec.ext && clean(old.email) === rec.email &&
        old.designation === rec.designation && old.department === rec.department &&
        normStatus(old.status) === rec.status) {
      out.unchanged++;
      return;
    }
    changes.push({ action: 'UPDATE (Excel upload)', old: Object.assign({}, old), now: rec });
    Object.assign(old, rec);
    out.updated++;
  });

  if (out.added || out.updated) {
    if (fs.existsSync(DATA_FILE)) fs.copyFileSync(DATA_FILE, DATA_UPLOAD_BACKUP);
    writeData(list);
    logChanges(changes, ip);
  }
  return out;
}

function sendXlsx(res, file, baseName) {
  const d = new Date();
  const stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': 'attachment; filename="' + baseName + '_' + stamp + '.xlsx"',
    'Content-Length': file.length,
    'Cache-Control': 'no-store'
  });
  res.end(file);
}

/* =========================================================
   7. ROUTES
   ========================================================= */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = url.pathname;
  const ip = req.socket.remoteAddress || '?';
  const token = req.headers['x-admin-token'];

  try {

    /* ---- log in ---- */
    if (p === '/api/login' && req.method === 'POST') {
      if (lockedOut(ip)) return sendJson(res, 429, { error: waitMessage('Too many wrong tries.') });
      const body = await readBody(req);
      if (!verifyPassword(body.password, readConfig().adminPassword)) {
        noteFail(ip);
        return sendJson(res, 401, { error: 'Wrong password.' });
      }
      delete attempts[ip];
      return sendJson(res, 200, { ok: true, token: newSession() });
    }

    /* ---- log out ---- */
    if (p === '/api/logout' && req.method === 'POST') {
      delete sessions[String(token || '')];
      return sendJson(res, 200, { ok: true });
    }

    /* ---- is my login still valid? (used after a page refresh) ---- */
    if (p === '/api/session' && req.method === 'GET') {
      const ok = sessionOk(token);
      return sendJson(res, ok ? 200 : 401, { ok: ok });
    }

    /* ---- change password (must be logged in) ---- */
    if (p === '/api/change-password' && req.method === 'POST') {
      if (!sessionOk(token)) return sendJson(res, 401, { error: 'Please log in again.' });
      if (lockedOut(ip)) return sendJson(res, 429, { error: waitMessage('Too many wrong tries.') });
      const body = await readBody(req);
      if (!verifyPassword(body.currentPassword, readConfig().adminPassword)) {
        noteFail(ip);
        return sendJson(res, 401, { error: 'Your current password is not correct.' });
      }
      const bad = passwordProblem(body.newPassword);
      if (bad) return sendJson(res, 400, { error: bad });
      if (String(body.newPassword) === String(body.currentPassword)) {
        return sendJson(res, 400, { error: 'The new password must be different from the old one.' });
      }
      setPassword(body.newPassword);
      dropAllSessions();                       // everybody must log in again
      delete attempts[ip];
      return sendJson(res, 200, { ok: true });
    }

    /* ---- forgot password: send a one-time code ---- */
    if (p === '/api/forgot' && req.method === 'POST') {
      if (lockedOut(ip)) return sendJson(res, 429, { error: waitMessage('Too many tries.') });
      const cfg = readConfig();
      const to = clean(cfg.recoveryEmail);
      if (!to) {
        return sendJson(res, 400, { error: 'No recovery email is set. Open config.json and fill in "recoveryEmail".' });
      }
      const code = makeOtp();
      const result = await mailer.send({
        mail: cfg.mail,
        dir: DIR,
        to: to,
        subject: 'QFL Extension Finder - password reset code',
        text:
          'Someone asked to reset the admin password of the QFL Extension Finder.\n\n' +
          '    Your one-time code is:   ' + code + '\n\n' +
          'The code is valid for ' + OTP_MINUTES + ' minutes and can be used once.\n' +
          'If this was not you, ignore this message - nothing has changed yet.\n'
      });

      if (!result.ok) {
        otp = null;
        return sendJson(res, 500, { error: 'Could not send the email. ' + (result.error || '') });
      }
      return sendJson(res, 200, {
        ok: true,
        mode: result.mode,
        sentTo: result.mode === 'console' ? null : maskEmail(to),
        note: result.mode === 'console'
          ? 'Mail is set to "console" mode - the code is printed in the server window (and in otp.log).'
          : null,
        minutes: OTP_MINUTES
      });
    }

    /* ---- forgot password: check the code and set a new password ---- */
    if (p === '/api/reset' && req.method === 'POST') {
      if (lockedOut(ip)) return sendJson(res, 429, { error: waitMessage('Too many wrong tries.') });
      const body = await readBody(req);
      const check = otpOk(body.otp);
      if (!check.ok) { noteFail(ip); return sendJson(res, 401, { error: check.error }); }
      const bad = passwordProblem(body.newPassword);
      if (bad) return sendJson(res, 400, { error: bad });
      setPassword(body.newPassword);
      otp = null;
      dropAllSessions();
      delete attempts[ip];
      return sendJson(res, 200, { ok: true });
    }

    /* ---- change log (view only) ---- */
    if (p === '/api/changes' && req.method === 'GET') {
      if (!sessionOk(token)) return sendJson(res, 401, { error: 'Please log in as admin first.' });
      return sendJson(res, 200, readChanges(clean(url.searchParams.get('from')),
        clean(url.searchParams.get('to')), clean(url.searchParams.get('q')).toLowerCase()));
    }

    /* ---- the phone list ---- */
    if (p === '/api/contacts/export' && req.method === 'GET') {
      if (!sessionOk(token)) return sendJson(res, 401, { error: 'Please log in as admin first.' });
      const rows = [['ID', 'Name', 'Extension', 'Email', 'Designation', 'Department', 'Status']].concat(
        readData().map(r => [r.id, r.name, r.ext, r.email || '', r.designation, r.department, normStatus(r.status)]));
      return sendXlsx(res, xlsx.write(rows, 'Extensions'), 'QFL_Extensions');
    }

    if (p === '/api/contacts/import' && req.method === 'POST') {
      if (!sessionOk(token)) return sendJson(res, 401, { error: 'Please log in as admin first.' });
      const buf = await readRaw(req, 5 * 1024 * 1024);
      if (!buf.length) return sendJson(res, 400, { error: 'No file was received.' });
      try {
        return sendJson(res, 200, Object.assign({ ok: true }, importContacts(buf, ip)));
      } catch (e) {
        return sendJson(res, 400, { error: e.message || 'Could not read the Excel file.' });
      }
    }

    if (p === '/api/contacts' || p.startsWith('/api/contacts/')) {
      const idPart = p.startsWith('/api/contacts/') ? p.slice('/api/contacts/'.length) : '';
      const id = idPart ? Number(idPart) : null;

      // anyone may read the Active records; only a logged-in admin sees the
      // Inactive ones or may change anything
      const admin = sessionOk(token);
      if (req.method !== 'GET' && !admin) {
        return sendJson(res, 401, { error: 'Please log in as admin first.' });
      }

      const list = readData();

      if (req.method === 'GET' && !id) return sendJson(res, 200, admin ? list : list.filter(isActive));

      if (req.method === 'GET' && id) {
        const found = list.find(r => r.id === id && (admin || isActive(r)));
        if (!found) return sendJson(res, 404, { error: 'Not found' });
        return sendJson(res, 200, found);
      }

      if (req.method === 'POST' && !id) {
        const body = await readBody(req);
        const v = validate(body, list, null);
        if (v.error) return sendJson(res, 400, { error: v.error });
        const rec = Object.assign({ id: nextId(list) }, v.rec);
        list.push(rec);
        writeData(list);
        return sendJson(res, 201, { record: rec, warn: v.warn || null });
      }

      if ((req.method === 'PUT' || req.method === 'PATCH') && id) {
        const body = await readBody(req);
        const i = list.findIndex(r => r.id === id);
        if (i === -1) return sendJson(res, 404, { error: 'Not found' });
        const old = list[i];
        // a field that was not sent keeps its old value (an outdated page sends no email)
        const v = validate(Object.assign({}, old, body), list, id);
        if (v.error) return sendJson(res, 400, { error: v.error });
        list[i] = Object.assign({ id: id }, v.rec);
        writeData(list);
        logChanges([{ action: 'UPDATE', old: old, now: list[i] }], ip);
        return sendJson(res, 200, { record: list[i], warn: v.warn || null });
      }

      if (req.method === 'DELETE' && id) {
        const i = list.findIndex(r => r.id === id);
        if (i === -1) return sendJson(res, 404, { error: 'Not found' });
        const removed = list.splice(i, 1)[0];
        writeData(list);
        logChanges([{ action: 'DELETE', old: removed, now: null }], ip);
        return sendJson(res, 200, { record: removed });
      }

      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    /* ---- the web page ---- */
    if (req.method === 'GET') return serveStatic(res, p);

    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('Method not allowed');

  } catch (err) {
    return sendJson(res, 400, { error: err.message });
  }
});

/* =========================================================
   8. START
   ========================================================= */

if (!fs.existsSync(DATA_FILE)) writeData([]);
if (!fs.existsSync(CONFIG_FILE)) writeConfig({});

const bak = path.join(DIR, 'data.backup.json');
if (!fs.existsSync(bak)) fs.copyFileSync(DATA_FILE, bak);

migratePassword();

server.listen(PORT, () => {
  const cfg = readConfig();
  const mode = (cfg.mail && cfg.mail.mode) || 'console';
  console.log('');
  console.log('  QFL Extension Finder is running');
  console.log('  ------------------------------------');
  console.log('  Open:      http://localhost:' + PORT);
  console.log('  Data:      ' + DATA_FILE + '  (' + readData().length + ' records)');
  console.log('  Admin:     click "Admin" on the page');
  console.log('  Password:  encrypted in config.json (scrypt)');
  console.log('  Reset mail: mode "' + mode + '"' +
    (cfg.recoveryEmail ? ' -> ' + cfg.recoveryEmail : ' -> no recoveryEmail set yet'));
  console.log('  Stop:      press Ctrl + C');
  console.log('');
});
