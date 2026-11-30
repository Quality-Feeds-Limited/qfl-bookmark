# QFL Extension Finder

Extension-number search for Quality Feeds Limited.
Plain JavaScript only — no login for staff, no database, **no npm packages at all**.
The phone list lives in `data.json`, the settings in `config.json`.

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

- `config.json` and `otp.log` cannot be downloaded through the browser (403).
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
| `data.json` | Your data — 288 extensions imported from the QFL IP Phone List PDF. |
| `data.backup.json` | Untouched copy of the first import, in case you need to restore. |
| `emails.json` | The email list (Emails tab). Contains Inactive addresses too, so it **cannot be downloaded through the browser** (403). |
| `emails.backup.json` | Copy of `emails.json` taken just before each Excel upload. |
| `data.upload-backup.json` | Copy of `data.json` taken just before each Extensions Excel upload. |
| `xlsx.js` | Small Excel (.xlsx) reader/writer for the extension and email download/upload. Zero packages. |
| `otp.log` | Only created in `console` mail mode. Safe to delete. |

### Data format

```json
{ "id": 1, "name": "Chairman Sir", "ext": "1001",
  "designation": "Head Office", "department": "DIRECTORS" }
```

`emails.json`:

```json
{ "id": 1, "firstName": "A. K. M. Muktadir", "lastName": "Ahmed",
  "email": "it.software@qfl.com.bd", "status": "Active" }
```

### The Emails tab

The PhoneBook page has two tabs: **Extensions** and **Emails** (link straight
to the second one with `/phonebook#emails`).

On a wide screen (1100px or more) both lists are shown **side by side** by
default, and one search box filters both at once. The **Tabs / Side by side**
button switches between the two views; each browser remembers its choice.
Smaller screens always use tabs.

In the tabs view, switching tabs slides the lists left/right with a fade
(300 ms), the rows ripple in, and the green underline glides to the active
tab. Computers set to "reduce motion" (Windows: Settings → Accessibility →
Visual effects → Animation effects off) switch instantly instead.

Picking a **department** also filters the emails. Emails have no department
field, so the department's name is matched word by word against each name and
address: *GAZIPUR PLANT* finds `admin.gazipur@…`, *ACCOUNTS* finds
`accounts2@…`, *QAL-(Quality Aquabreeds Ltd.)* finds `…@qal.com.bd`. Only
whole words count (so *IT* finds `it.software@` but not "Smith"), and generic
words like Ltd, Quality, Plant, Unit, H/O are ignored. Departments whose words
appear in no address (e.g. DIRECTORS) show an empty email list.

- **Everyone** sees only the emails whose status is **Active**. Inactive ones
  are removed on the server, so they never reach a visitor's browser.
- **Admin** sees Active and Inactive (Inactive rows are greyed out), can
  filter by status, and can Add / Edit / Delete. To hide someone without
  losing the record, edit it and set the status to *Inactive*.
- **Download Emails** (admin only) saves every email, Active and Inactive, as
  an .xlsx file: First Name, Last Name, Email Address, Status.
- **Upload Emails** (admin only) reads an .xlsx file — our own download or the
  Google Workspace user export (`User_Download_….xlsx`) — and **merges by
  email address**: new addresses are added, existing ones get their name and
  status updated, and addresses missing from the file are **kept**, never
  deleted. Status "Active" stays Active; anything else (Suspended, Inactive…)
  becomes Inactive. A copy of the old list is saved to `emails.backup.json`
  first.

### Extensions in Excel

On the Extensions tab (or in the side-by-side view) the admin bar shows
**Download Extensions** and **Upload Extensions**.

- **Download Extensions** saves the whole phone list as an .xlsx file:
  ID, Name, Extension, Designation, Department.
- **Upload Extensions** reads an .xlsx file and **merges** it into the list.
  The easiest way: download, edit in Excel, upload.
  - Columns are found by their header text: a column containing *Name* and
    one containing *Ext* are required; *Designation*, *Department* and *ID*
    are optional.
  - A row with an **ID** updates that record, so you can change someone's
    name or extension. Leave ID empty for new people.
  - A row without an ID is matched by name + extension (if the same person
    appears in two departments, the one with the same department wins).
    Matched rows are updated, the rest are added.
  - Rows without a name or with an invalid extension are skipped and counted.
  - People missing from the file are **kept**, never deleted. Use the
    Delete button to remove someone.
  - A copy of the old list is saved to `data.upload-backup.json` first.
    (`data.backup.json`, the original PDF import, is never touched.)

---

## 6. API

| Method | URL | Purpose | Login needed |
|---|---|---|---|
| GET | `/api/contacts` | list all | no |
| GET | `/api/contacts/:id` | one record | no |
| POST | `/api/contacts` | create | yes |
| PUT | `/api/contacts/:id` | update | yes |
| DELETE | `/api/contacts/:id` | delete | yes |
| GET | `/api/contacts/export` | download all extensions as .xlsx | yes |
| POST | `/api/contacts/import` | upload an .xlsx (raw file as the body) | yes |
| GET | `/api/emails` | Active emails (all emails when logged in) | no |
| POST / PUT / DELETE | `/api/emails`, `/api/emails/:id` | change the email list | yes |
| GET | `/api/emails/export` | download all emails as .xlsx | yes |
| POST | `/api/emails/import` | upload an .xlsx (raw file as the body) | yes |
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
