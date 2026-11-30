/*
 * QFL Extension Finder - simple Node.js server (no frameworks, no npm install)
 *
 * Storage : data.json    (the phone list)
 * Settings: config.json  (admin password - stored encrypted - and email settings)
 *
 * Run:  node server.js      then open http://localhost:4000
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mailer = require('./mailer');
const xlsx = require('./xlsx');

const PORT = process.env.PORT || 4000;
const DIR = __dirname;
const DATA_FILE = path.join(DIR, 'data.json');
const CONFIG_FILE = path.join(DIR, 'config.json');
const EMAILS_FILE = path.join(DIR, 'emails.json');
const EMAILS_BACKUP = path.join(DIR, 'emails.backup.json');
const DATA_UPLOAD_BACKUP = path.join(DIR, 'data.upload-backup.json');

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

function readEmails() {
  const arr = readJson(EMAILS_FILE, []);
  return Array.isArray(arr) ? arr : [];
}
function writeEmails(list) { writeJsonSafely(EMAILS_FILE, list); }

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
// emails.json holds the Inactive addresses too - those must only reach a logged-in admin
const PRIVATE_FILES = ['config.json', 'config.json.tmp', 'otp.log', 'mailer.js', 'server.js',
  'xlsx.js', 'emails.json', 'emails.json.tmp', 'emails.backup.json'];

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
  if (PRIVATE_FILES.indexOf(path.basename(file).toLowerCase()) !== -1) {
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

function validate(body, list, ignoreId) {
  const rec = {
    name: clean(body.name),
    ext: clean(body.ext),
    designation: clean(body.designation),
    department: clean(body.department)
  };
  if (!rec.name) return { error: 'Name is required.' };
  if (!rec.ext) return { error: 'Extension number is required.' };
  if (!/^[0-9/\- ]+$/.test(rec.ext)) return { error: 'Extension may contain only digits, spaces, - and /.' };
  const clash = list.find(r => r.ext === rec.ext && r.id !== ignoreId);
  if (clash) return { warn: 'Extension ' + rec.ext + ' is also used by ' + clash.name + '.', rec: rec };
  return { rec: rec };
}

/* Excel upload for the phone list. Columns are found by their header text.
   A row is matched to an existing record by its ID (our own download has an
   ID column), otherwise by name + extension. Matched records are updated,
   the rest are added. Records that are not in the file are kept. */
function contactKey(name, ext) {
  return (clean(name).replace(/\s+/g, ' ') + '|' + clean(ext).replace(/\s+/g, ' ')).toLowerCase();
}

function importContacts(buf) {
  const rows = xlsx.read(buf);
  let h = -1, col = null;
  for (let i = 0; i < Math.min(rows.length, 10) && h === -1; i++) {
    const head = rows[i].map(c => clean(c).toLowerCase());
    const find = test => head.findIndex(test);
    const c = {
      id: find(t => t === 'id'),
      name: find(t => t.indexOf('name') !== -1),
      ext: find(t => t.indexOf('ext') !== -1),
      designation: find(t => t.indexOf('designation') !== -1 || t === 'title'),
      department: find(t => t.indexOf('department') !== -1 || t === 'dept')
    };
    if (c.name !== -1 && c.ext !== -1) { h = i; col = c; }
  }
  if (h === -1) throw new Error('No "Name" and "Extension" columns were found at the top of the sheet.');

  const list = readData();
  const byId = {};
  list.forEach(r => { byId[r.id] = r; });
  const used = {};               // each existing record is matched at most once
  const out = { added: 0, updated: 0, unchanged: 0, skipped: 0 };

  rows.slice(h + 1).forEach(row => {
    const get = i => (i === -1 ? '' : clean(row[i]));
    const rec = {
      name: get(col.name).replace(/\s+/g, ' '),
      ext: get(col.ext),
      designation: get(col.designation),
      department: get(col.department)
    };
    if (!rec.name && !rec.ext && !rec.designation && !rec.department) return;   // empty line
    if (!rec.name || !rec.ext || !/^[0-9/\- ]+$/.test(rec.ext)) { out.skipped++; return; }

    let old = null;
    const id = Number(get(col.id));
    if (id && byId[id] && !used[id]) old = byId[id];
    if (!old) {
      const key = contactKey(rec.name, rec.ext);
      const same = list.filter(r => !used[r.id] && contactKey(r.name, r.ext) === key);
      old = same.find(r => clean(r.department).toLowerCase() === rec.department.toLowerCase()) || same[0] || null;
    }
    if (col.designation === -1 && old) rec.designation = old.designation;
    if (col.department === -1 && old) rec.department = old.department;

    if (!old) {
      const added = Object.assign({ id: nextId(list) }, rec);
      list.push(added);
      byId[added.id] = added;
      used[added.id] = true;
      out.added++;
      return;
    }
    used[old.id] = true;
    if (old.name === rec.name && old.ext === rec.ext &&
        old.designation === rec.designation && old.department === rec.department) {
      out.unchanged++;
      return;
    }
    Object.assign(old, rec);
    out.updated++;
  });

  if (out.added || out.updated) {
    if (fs.existsSync(DATA_FILE)) fs.copyFileSync(DATA_FILE, DATA_UPLOAD_BACKUP);
    writeData(list);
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

/* ---- email list ---- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normStatus(v) {
  const s = clean(v).toLowerCase();
  return (s === '' || s === 'active') ? 'Active' : 'Inactive';
}

function validateEmail(body, list, ignoreId) {
  const rec = {
    firstName: clean(body.firstName),
    lastName: clean(body.lastName),
    email: clean(body.email).toLowerCase(),
    status: normStatus(body.status)
  };
  if (!rec.firstName) return { error: 'First name is required.' };
  if (!rec.email) return { error: 'Email address is required.' };
  if (!EMAIL_RE.test(rec.email)) return { error: 'That does not look like an email address.' };
  const clash = list.find(r => String(r.email).toLowerCase() === rec.email && r.id !== ignoreId);
  if (clash) return { error: rec.email + ' is already in the list (' + clash.firstName + ' ' + clash.lastName + ').' };
  return { rec: rec };
}

function byName(a, b) {
  return (a.firstName + ' ' + a.lastName).toLowerCase()
    .localeCompare((b.firstName + ' ' + b.lastName).toLowerCase());
}

/* Excel upload: find the columns by their header text, then merge by email
   address. Addresses that are not in the file are kept - nothing is deleted. */
function importEmails(buf) {
  const rows = xlsx.read(buf);
  let h = -1, col = null;
  for (let i = 0; i < Math.min(rows.length, 10) && h === -1; i++) {
    const head = rows[i].map(c => clean(c).toLowerCase());
    const find = test => head.findIndex(test);
    const c = {
      first: find(t => t.indexOf('first') !== -1),
      last: find(t => t.indexOf('last') !== -1),
      email: find(t => t.indexOf('email') !== -1 || t.indexOf('e-mail') !== -1),
      status: find(t => t.indexOf('status') !== -1)
    };
    if (c.email !== -1) { h = i; col = c; }
  }
  if (h === -1) throw new Error('No "Email Address" column was found at the top of the sheet.');

  const list = readEmails();
  const byEmail = {};
  list.forEach(r => { byEmail[String(r.email).toLowerCase()] = r; });
  const seen = {};
  const out = { added: 0, updated: 0, unchanged: 0, skipped: 0 };

  rows.slice(h + 1).forEach(row => {
    const get = i => (i === -1 ? '' : clean(row[i]));
    const email = get(col.email).toLowerCase();
    if (!email && !get(col.first) && !get(col.last)) return;          // empty line
    if (!EMAIL_RE.test(email) || seen[email]) { out.skipped++; return; }
    seen[email] = true;
    const rec = {
      firstName: get(col.first) || email.split('@')[0],
      lastName: get(col.last),
      email: email,
      status: col.status === -1 ? null : normStatus(get(col.status))
    };
    const old = byEmail[email];
    if (!old) {
      if (!rec.status) rec.status = 'Active';
      const added = Object.assign({ id: nextId(list) }, rec);
      list.push(added);
      byEmail[email] = added;
      out.added++;
      return;
    }
    if (!rec.status) rec.status = old.status;
    if (old.firstName === rec.firstName && old.lastName === rec.lastName && old.status === rec.status) {
      out.unchanged++;
      return;
    }
    Object.assign(old, rec);
    out.updated++;
  });

  if (out.added || out.updated) {
    if (fs.existsSync(EMAILS_FILE)) fs.copyFileSync(EMAILS_FILE, EMAILS_BACKUP);
    writeEmails(list);
  }
  return out;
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

    /* ---- the phone list ---- */
    if (p === '/api/contacts/export' && req.method === 'GET') {
      if (!sessionOk(token)) return sendJson(res, 401, { error: 'Please log in as admin first.' });
      const rows = [['ID', 'Name', 'Extension', 'Designation', 'Department']].concat(
        readData().map(r => [r.id, r.name, r.ext, r.designation, r.department]));
      return sendXlsx(res, xlsx.write(rows, 'Extensions'), 'QFL_Extensions');
    }

    if (p === '/api/contacts/import' && req.method === 'POST') {
      if (!sessionOk(token)) return sendJson(res, 401, { error: 'Please log in as admin first.' });
      const buf = await readRaw(req, 5 * 1024 * 1024);
      if (!buf.length) return sendJson(res, 400, { error: 'No file was received.' });
      try {
        return sendJson(res, 200, Object.assign({ ok: true }, importContacts(buf)));
      } catch (e) {
        return sendJson(res, 400, { error: e.message || 'Could not read the Excel file.' });
      }
    }

    if (p === '/api/contacts' || p.startsWith('/api/contacts/')) {
      const idPart = p.startsWith('/api/contacts/') ? p.slice('/api/contacts/'.length) : '';
      const id = idPart ? Number(idPart) : null;

      // anyone may read; only a logged-in admin may change anything
      if (req.method !== 'GET' && !sessionOk(token)) {
        return sendJson(res, 401, { error: 'Please log in as admin first.' });
      }

      const list = readData();

      if (req.method === 'GET' && !id) return sendJson(res, 200, list);

      if (req.method === 'GET' && id) {
        const found = list.find(r => r.id === id);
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
        const v = validate(body, list, id);
        if (v.error) return sendJson(res, 400, { error: v.error });
        list[i] = Object.assign({ id: id }, v.rec);
        writeData(list);
        return sendJson(res, 200, { record: list[i], warn: v.warn || null });
      }

      if (req.method === 'DELETE' && id) {
        const i = list.findIndex(r => r.id === id);
        if (i === -1) return sendJson(res, 404, { error: 'Not found' });
        const removed = list.splice(i, 1)[0];
        writeData(list);
        return sendJson(res, 200, { record: removed });
      }

      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    /* ---- the email list ----
       everyone sees the Active addresses; a logged-in admin sees all of them */
    if (p === '/api/emails/export' && req.method === 'GET') {
      if (!sessionOk(token)) return sendJson(res, 401, { error: 'Please log in as admin first.' });
      const rows = [['First Name', 'Last Name', 'Email Address', 'Status']].concat(
        readEmails().slice().sort(byName).map(r => [r.firstName, r.lastName, r.email, r.status]));
      return sendXlsx(res, xlsx.write(rows, 'Emails'), 'QFL_Emails');
    }

    if (p === '/api/emails/import' && req.method === 'POST') {
      if (!sessionOk(token)) return sendJson(res, 401, { error: 'Please log in as admin first.' });
      const buf = await readRaw(req, 5 * 1024 * 1024);
      if (!buf.length) return sendJson(res, 400, { error: 'No file was received.' });
      try {
        return sendJson(res, 200, Object.assign({ ok: true }, importEmails(buf)));
      } catch (e) {
        return sendJson(res, 400, { error: e.message || 'Could not read the Excel file.' });
      }
    }

    if (p === '/api/emails' || p.startsWith('/api/emails/')) {
      const idPart = p.startsWith('/api/emails/') ? p.slice('/api/emails/'.length) : '';
      const id = idPart ? Number(idPart) : null;
      const admin = sessionOk(token);

      if (req.method !== 'GET' && !admin) {
        return sendJson(res, 401, { error: 'Please log in as admin first.' });
      }

      const list = readEmails();

      if (req.method === 'GET' && !id) {
        const shown = admin ? list : list.filter(r => r.status === 'Active');
        return sendJson(res, 200, shown.slice().sort(byName));
      }

      if (req.method === 'GET' && id) {
        const found = list.find(r => r.id === id && (admin || r.status === 'Active'));
        if (!found) return sendJson(res, 404, { error: 'Not found' });
        return sendJson(res, 200, found);
      }

      if (req.method === 'POST' && !id) {
        const body = await readBody(req);
        const v = validateEmail(body, list, null);
        if (v.error) return sendJson(res, 400, { error: v.error });
        const rec = Object.assign({ id: nextId(list) }, v.rec);
        list.push(rec);
        writeEmails(list);
        return sendJson(res, 201, { record: rec });
      }

      if ((req.method === 'PUT' || req.method === 'PATCH') && id) {
        const body = await readBody(req);
        const i = list.findIndex(r => r.id === id);
        if (i === -1) return sendJson(res, 404, { error: 'Not found' });
        const v = validateEmail(body, list, id);
        if (v.error) return sendJson(res, 400, { error: v.error });
        list[i] = Object.assign({ id: id }, v.rec);
        writeEmails(list);
        return sendJson(res, 200, { record: list[i] });
      }

      if (req.method === 'DELETE' && id) {
        const i = list.findIndex(r => r.id === id);
        if (i === -1) return sendJson(res, 404, { error: 'Not found' });
        const removed = list.splice(i, 1)[0];
        writeEmails(list);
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
if (!fs.existsSync(EMAILS_FILE)) writeEmails([]);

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
  console.log('  Emails:    ' + EMAILS_FILE + '  (' + readEmails().length + ' addresses)');
  console.log('  Admin:     click "Admin" on the page');
  console.log('  Password:  encrypted in config.json (scrypt)');
  console.log('  Reset mail: mode "' + mode + '"' +
    (cfg.recoveryEmail ? ' -> ' + cfg.recoveryEmail : ' -> no recoveryEmail set yet'));
  console.log('  Stop:      press Ctrl + C');
  console.log('');
});
