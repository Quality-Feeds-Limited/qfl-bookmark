# QFL Extension Finder

Extension-number search for Quality Feeds Limited.
Plain JavaScript only — no login for staff, no database, **no npm packages at all**.
The phone + email list lives in `data.json`, the settings in `config.json`.

---

## 1. How to run

1. Install Node.js (version 14 or newer) from https://nodejs.org
2. Open a terminal / command prompt in this folder
3. Run:

```
node server.js
```

4. Open **http://localhost:4000**

Stop it with `Ctrl + C`.

### For the whole office

Run `node server.js` on one PC, find that PC's IP address (`ipconfig` on
Windows), and everyone else opens `http://THAT-IP:4000`. They all see the
same list.

---

## 2. Two modes

**Normal — what everyone sees.** Search only. No Add, Edit or Delete buttons
anywhere, so the list cannot be changed by accident.

| Action | How |
|---|---|
| Search | Type part of a name, extension, designation or department. Press `/` to jump to the search box. |
| Filter | Pick a department from the dropdown. |
| Copy a number | Click the green extension number. |

**Admin — only the person who manages the list.** Click **Admin** at the
top-right and enter the password. The Add / Edit / Delete buttons appear.
Click **Log out** when finished.

The first password is **`1234`** — change it right away from
**Admin → Change password**.

---

## 3. The password is encrypted

The password is **never stored anywhere in readable form**. The first time the
server starts it is converted with **scrypt** (the algorithm Node.js provides
for exactly this) plus a random salt, and only that result is written into
`config.json`:

```json
"adminPassword": {
  "algo": "scrypt",
  "salt": "6c573c3f90a5772b...",
  "hash": "b3547346109db56a...",
  "changedAt": "2026-08-25T04:57:13.773Z"
}
```

A hash cannot be turned back into the password. Anyone who opens `config.json`
— or copies the whole folder — still cannot log in.

Other protections:

- `config.json`, `otp.log` and everything in `logs/` cannot be downloaded through the browser (403).
- Logging in gives a temporary token that expires after 8 hours. The password
  is never stored in the browser. The token is kept for that tab only, so a
  page refresh keeps you logged in, but closing the tab logs you out.
- Passwords are compared in constant time, so they cannot be guessed by timing.
- 100 wrong tries from one computer = a 60-second wait. Change both numbers
  in `config.json` under `lockout` (`maxWrongTries`, `waitSeconds`); no restart needed.
- Changing or resetting the password logs out every open admin session.

### Changing the password

**Admin → Change password.** You need the current one. You are logged out
afterwards and log back in with the new password.

---

## 4. Forgot the password (email + OTP)

On the login box click **Forgot password?** → **Send code**. A 6-digit
one-time code is emailed to the address in `config.json`
(`recoveryEmail`). Type the code plus your new password and you're back in.

- The code is valid for **10 minutes** and works **once**.
- Five wrong codes cancels it — request a new one.
- The code itself is not saved anywhere; only a hash of it is kept in memory,
  so restarting the server also cancels it.

### Choosing how the email is sent

Open `config.json` and set `mail.mode` to one of three values.

#### a) `"console"` — no email at all (this is the default)

The code is printed in the black server window and appended to `otp.log`.
Nothing to set up. Use this for testing, or if the PC running the app has no
internet.

#### b) `"gmail"` — Gmail or Google Workspace

```json
"mail": {
  "mode": "gmail",
  "from": "QFL Extension Finder <youraddress@gmail.com>",
  "gmail": { "user": "youraddress@gmail.com", "appPassword": "abcd efgh ijkl mnop" }
}
```

The App Password is **not** your normal Gmail password. Get one at
Google Account → Security → 2-Step Verification (must be on) → App passwords.
Google shows 16 letters; paste them in, spaces are fine.

#### c) `"smtp"` — your own company mail server

```json
"mail": {
  "mode": "smtp",
  "from": "QFL Extension Finder <no-reply@yourcompany.com>",
  "smtp": {
    "host": "mail.yourcompany.com",
    "port": 587,
    "secure": false,
    "user": "no-reply@yourcompany.com",
    "password": "your-mail-password",
    "allowSelfSigned": false
  }
}
```

- Port **587** → `"secure": false` (the connection is still encrypted, via STARTTLS)
- Port **465** → `"secure": true`
- If your mail server uses its own certificate and you get a certificate
  error, set `"allowSelfSigned": true`.

Restart the server after editing `config.json`.

### Last resort

If you lose the password *and* email is not set up: open `config.json`,
delete the whole `"adminPassword"` block, save, and restart. The password
goes back to `1234`.

---

## 5. Files

| File | What it is |
|---|---|
| `server.js` | The server + API. Built-in Node modules only. |
| `mailer.js` | Sends the OTP email. A small SMTP client, also zero packages. |
| `index.html` | The whole user interface (HTML + CSS + JavaScript in one file). |
| `config.json` | Encrypted password, recovery email, mail settings. **Keep private.** |
| `data.json` | Your data — every contact, with an extension, an email address, or both. Contains Inactive contacts too, so it **cannot be downloaded through the browser** (403). |
| `data.backup.json` | Untouched copy of the first import, in case you need to restore. |
| `data.upload-backup.json` | Copy of `data.json` taken just before each Excel upload. |
| `logs/data-changes.log` | History of edits and deletes, with the old record (see below). |
| `departments.js` | Guesses a department from an email address (see below). |
| `xlsx.js` | Small Excel (.xlsx) reader/writer for the download/upload. Zero packages. |
| `otp.log` | Only created in `console` mail mode. Safe to delete. |

### Data format

```json
{ "id": 1, "ext": "1001", "name": "Chairman Sir", "email": "kaiser@qfl.com.bd",
  "designation": "Head Office", "department": "DIRECTORS", "status": "Active" }
```

A contact needs a **name** plus an **extension**, an **email**, or both.
People who only have an email address have `"ext": ""`. `status` is
`Active` or `Inactive`.

### Change log

Every time a contact is edited, deleted, or updated by an Excel upload, one
line is added to `logs/data-changes.log`: the time, the action, the computer's
IP address, what changed (old and new value), and the complete old record.

```json
{"time":"2026-12-29 15:04:05","action":"UPDATE","ip":"192.168.1.20","id":2,"name":"Sadequr Rahman",
 "changed":{"ext":{"old":"2007","new":"2010"}},"oldRecord":{"id":2,"ext":"2007","...":"..."}}
```

**Admin → View log** opens a panel from the right side (view only).
Filter by **From date**, **To date** (both days included) and **text**: name,
extension, email, action, IP address, or any old / new value. The filters search
the whole file; the panel shows the newest 500 matches.

(Each entry is a single line in the file.) To undo a change, copy the values
from `oldRecord` back into the contact. New contacts are not logged, since they
have no old record. The file is never trimmed, and it is not committed to git.

### The list

The PhoneBook page shows one list: **Ext., Name, Email, Designation,
Department**. One search box searches all of them; the department filter
works on every contact. Contacts with an extension come first (by
extension), email-only contacts after them (by name). Click an extension or
an email address to copy it; the envelope icon opens a new email.

- **Everyone** sees only the **Active** contacts. Inactive ones are removed
  on the server, so they never reach a visitor's browser.
- **Admin** sees Active and Inactive (Inactive rows are greyed out), gets a
  Status column and filter, and can Add / Edit / Delete. To hide someone
  without losing the record, edit it and set the status to *Inactive*.

### Department from the email address

When a contact has an email but the department is left empty, the server
fills it in from the address (`departments.js`). The first rule that
matches wins:

1. A plant / site in the address: `…gazipur…` → GAZIPUR PLANT,
   `…shahjahanpur…` → SHAHJAHANPUR PLANT, `…nandigram…` → NANDIGRAM PLANT,
   `…qcenter…` → Q-Center.
2. A sister company's domain: `@qbl`, `@qil`, `@qppl`, `@qll`, `@qal` → that
   company's department.
3. A word in a `@qfl.com.bd` address (trailing numbers ignored):
   `accounts11@` → ACCOUNTS, `adib.it@` → IT, `purchase@` → PROCUREMENT,
   `audit@`, `hr@`, `admin@`, `commercial@`, `sales@`, `creditcontrol@`,
   `mkt.affairs@`, `legalaffairs@`, `transport@`, `depot.…@` → DEPOT,
   `ric.… / zic.… / sic.…@` → FIELD (RIC / ZIC / SIC).
4. Anything else → OTHERS.

### Excel download / upload

The admin bar has **Download** and **Upload**.

- **Download** saves the whole list as an .xlsx file:
  ID, Name, Extension, Email, Designation, Department, Status.
- **Upload** reads an .xlsx file and **merges** it into the list.
  The easiest way: download, edit in Excel, upload.
  - Columns are found by their header text: a column containing *Name* plus
    one containing *Ext* or *Email* are required; *Designation*,
    *Department*, *Status* and *ID* are optional. A column that is not in the
    file keeps its old value.
  - A row with an **ID** updates that record, so you can change someone's
    name, extension or email. Leave ID empty for new people.
  - A row without an ID is matched by name + extension (if the same person
    appears in two departments, the one with the same department wins); a
    row without an extension is matched by email address. Matched rows are
    updated, the rest are added.
  - Rows without a name, with neither an extension nor an email, or with an
    invalid extension / email are skipped and counted.
  - An empty department is filled in from the email address (see above).
  - People missing from the file are **kept**, never deleted. Use the
    Delete button to remove someone.
  - A copy of the old list is saved to `data.upload-backup.json` first.
    (`data.backup.json`, the original PDF import, is never touched.)

---

## 6. API

| Method | URL | Purpose | Login needed |
|---|---|---|---|
| GET | `/api/contacts` | Active contacts (all contacts when logged in) | no |
| GET | `/api/contacts/:id` | one record (Active only unless logged in) | no |
| POST | `/api/contacts` | create | yes |
| PUT | `/api/contacts/:id` | update | yes |
| DELETE | `/api/contacts/:id` | delete | yes |
| GET | `/api/contacts/export` | download all contacts as .xlsx | yes |
| POST | `/api/contacts/import` | upload an .xlsx (raw file as the body) | yes |
| GET | `/api/changes` | the change log, newest 500 matches (`?from=YYYY-MM-DD&to=YYYY-MM-DD&q=text`) | yes |
| POST | `/api/login` | password in, token out | — |
| POST | `/api/logout` | end the session | — |
| GET | `/api/session` | is the token still valid? | — |
| POST | `/api/change-password` | current + new password | yes |
| POST | `/api/forgot` | email a one-time code | — |
| POST | `/api/reset` | code + new password | — |

Requests that change data must carry the header `X-Admin-Token: <token>`.

---

## 7. Notes

- Change the port with `PORT=9090 node server.js` (avoid ports browsers block, such as 6000)
- Duplicate extension numbers are allowed (a few people appear in two
  departments in the original list) but you get a warning when saving one.
- `data.json` and `config.json` are written to a temp file and then renamed,
  so a crash or power cut cannot corrupt them.
- This is meant for your **office network**. It is not hardened for the open
  internet — don't expose port 4000 to the outside world.
