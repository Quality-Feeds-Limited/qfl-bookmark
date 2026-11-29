/*
 * xlsx.js - a very small Excel (.xlsx) reader and writer.
 * Built-in Node.js modules only (zlib + Buffer), no npm packages.
 *
 *   read(buffer)  -> [[cell, cell, ...], ...]   rows of the first sheet, as strings
 *   write(rows)   -> Buffer                     a one-sheet .xlsx file, row 1 in bold
 *
 * An .xlsx file is a ZIP archive of XML files. Only what a simple table
 * needs is supported: text and number cells. Formulas are read as their
 * last saved value.
 */

const zlib = require('zlib');

/* =========================================================
   ZIP helpers
   ========================================================= */

const CRC_TABLE = (function () {
  const t = new Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function bad() { return new Error('Not a valid .xlsx file.'); }

// returns { "path/in/zip": Buffer }
function unzip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw bad();

  // End Of Central Directory record: signature 0x06054b50, search from the end
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw bad();

  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};

  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw bad();
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;

    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw bad();
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.slice(start, start + csize);
    if (method === 0) files[name] = raw;
    else if (method === 8) files[name] = zlib.inflateRawSync(raw);
    // other methods are not used by Excel - skip them
  }
  return files;
}

function zip(entries) {      // entries: [{ name, data: Buffer }]
  const locals = [], centrals = [];
  let offset = 0;
  entries.forEach(e => {
    const name = Buffer.from(e.name, 'utf8');
    const data = zlib.deflateRawSync(e.data);
    const crc = crc32(e.data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);            // version needed
    lh.writeUInt16LE(0x0800, 6);        // flags: names are UTF-8
    lh.writeUInt16LE(8, 8);             // deflate
    lh.writeUInt16LE(0, 10);            // time
    lh.writeUInt16LE(0x21, 12);         // date 1980-01-01
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);            // version made by
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);

    locals.push(lh, name, data);
    centrals.push(ch, name);
    offset += lh.length + name.length + data.length;
  });

  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat(locals.concat([central, end]));
}

/* =========================================================
   XML helpers
   ========================================================= */

function unescapeXml(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#([0-9]+);/g, (m, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function escapeXml(s) {
  return String(s == null ? '' : s)
    // characters XML 1.0 does not allow at all
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// all <t>...</t> texts inside a piece of XML, joined (handles rich text runs)
function textOf(xml) {
  let out = '';
  const re = /<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g;
  let m;
  while ((m = re.exec(xml))) out += unescapeXml(m[1]);
  return out;
}

function colIndex(letters) {
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
  return n - 1;
}

function colLetters(i) {
  let s = '';
  i++;
  while (i > 0) { const r = (i - 1) % 26; s = String.fromCharCode(65 + r) + s; i = Math.floor((i - 1) / 26); }
  return s;
}

/* =========================================================
   READ
   ========================================================= */

function firstSheetPath(files) {
  try {
    const wb = files['xl/workbook.xml'].toString('utf8');
    const sheet = wb.match(/<(?:\w+:)?sheet\b[^>]*>/);
    const rid = sheet && sheet[0].match(/r:id="([^"]+)"/);
    const rels = files['xl/_rels/workbook.xml.rels'].toString('utf8');
    const rel = rid && rels.match(new RegExp('<Relationship\\b[^>]*Id="' + rid[1] + '"[^>]*>'));
    const target = rel && rel[0].match(/Target="([^"]+)"/);
    if (target) {
      const t = target[1];
      const p = t.charAt(0) === '/' ? t.slice(1) : 'xl/' + t.replace(/^\.\//, '');
      if (files[p]) return p;
    }
  } catch (e) { /* fall through */ }
  if (files['xl/worksheets/sheet1.xml']) return 'xl/worksheets/sheet1.xml';
  const any = Object.keys(files).filter(k => /^xl\/worksheets\/[^/]+\.xml$/.test(k)).sort()[0];
  if (any) return any;
  throw bad();
}

function read(buf) {
  const files = unzip(buf);
  if (!files['xl/workbook.xml']) throw bad();

  const shared = [];
  if (files['xl/sharedStrings.xml']) {
    const sst = files['xl/sharedStrings.xml'].toString('utf8');
    const re = /<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>|<(?:\w+:)?si\b[^>]*\/>/g;
    let m;
    while ((m = re.exec(sst))) shared.push(m[1] ? textOf(m[1]) : '');
  }

  const xml = files[firstSheetPath(files)].toString('utf8');
  const rows = [];
  const rowRe = /<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g;
  let rm, nextRow = 0;
  while ((rm = rowRe.exec(xml))) {
    const rAttr = rm[1].match(/\br="(\d+)"/);
    const rIdx = rAttr ? Number(rAttr[1]) - 1 : nextRow;
    nextRow = rIdx + 1;
    const row = [];
    const cellRe = /<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g;
    let cm, nextCol = 0;
    while ((cm = cellRe.exec(rm[2] || ''))) {
      const attrs = cm[1], inner = cm[2] || '';
      const ref = attrs.match(/\br="([A-Z]+)\d+"/);
      const cIdx = ref ? colIndex(ref[1]) : nextCol;
      nextCol = cIdx + 1;
      const type = (attrs.match(/\bt="([^"]+)"/) || [])[1];
      const v = inner.match(/<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/);
      let val = '';
      if (type === 's') val = v ? (shared[Number(v[1])] || '') : '';
      else if (type === 'inlineStr') val = textOf(inner);
      else if (v) val = unescapeXml(v[1]);
      row[cIdx] = val;
    }
    for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = '';
    rows[rIdx] = row;
  }
  for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
  return rows;
}

/* =========================================================
   WRITE
   ========================================================= */

function write(rows, sheetName) {
  sheetName = escapeXml(String(sheetName || 'Sheet1').replace(/[\\/?*\[\]:]/g, ' ').slice(0, 31));
  const widths = [];
  rows.forEach(r => r.forEach((v, i) => {
    widths[i] = Math.min(60, Math.max(widths[i] || 10, String(v == null ? '' : v).length + 2));
  }));

  const cols = widths.length
    ? '<cols>' + widths.map((w, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>').join('') + '</cols>'
    : '';

  const body = rows.map((r, ri) =>
    '<row r="' + (ri + 1) + '">' +
    r.map((v, ci) =>
      '<c r="' + colLetters(ci) + (ri + 1) + '" t="inlineStr"' + (ri === 0 ? ' s="1"' : '') + '>' +
      '<is><t xml:space="preserve">' + escapeXml(v) + '</t></is></c>'
    ).join('') +
    '</row>'
  ).join('');

  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const RNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const PNS = 'http://schemas.openxmlformats.org/package/2006/relationships';

  const parts = [
    ['[Content_Types].xml',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '</Types>'],
    ['_rels/.rels',
      '<Relationships xmlns="' + PNS + '">' +
      '<Relationship Id="rId1" Type="' + RNS + '/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>'],
    ['xl/workbook.xml',
      '<workbook xmlns="' + NS + '" xmlns:r="' + RNS + '">' +
      '<sheets><sheet name="' + sheetName + '" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels',
      '<Relationships xmlns="' + PNS + '">' +
      '<Relationship Id="rId1" Type="' + RNS + '/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="' + RNS + '/styles" Target="styles.xml"/>' +
      '</Relationships>'],
    ['xl/styles.xml',
      '<styleSheet xmlns="' + NS + '">' +
      '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>' +
      '<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '</styleSheet>'],
    ['xl/worksheets/sheet1.xml',
      '<worksheet xmlns="' + NS + '" xmlns:r="' + RNS + '">' +
      (rows.length ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : '') +
      cols + '<sheetData>' + body + '</sheetData></worksheet>']
  ];

  return zip(parts.map(p => ({ name: p[0], data: Buffer.from(head + p[1], 'utf8') })));
}

module.exports = { read: read, write: write };
