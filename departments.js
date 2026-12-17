/*
 * departments.js - guess a department from an email address.
 *
 *   guessDepartment('accounts11@qfl.com.bd')  -> 'ACCOUNTS'
 *   guessDepartment('adib.it@qfl.com.bd')     -> 'IT'
 *   guessDepartment('purchase@qfl.com.bd')    -> 'PROCUREMENT'
 *
 * Used when a record has an email but no department. The first rule that
 * matches wins; anything unknown becomes OTHERS.
 */

// 1. a plant / site name anywhere in the part before the @
const SITES = [
  ['shahjahanpur', 'SHAHJAHANPUR PLANT'],
  ['gazipur', 'GAZIPUR PLANT'],
  ['nandigram', 'NANDIGRAM PLANT'],
  ['qcenter', 'Q-Center']
];

// 2. a sister company's domain
const DOMAINS = {
  'qbl.com.bd': 'QBL (Quality Breeders Ltd.)',
  'qil.com.bd': 'QIL-( H/O & PLANT)',
  'qppl.com.bd': 'QPL (Quality Printing & Packaging Ltd.)',
  'qll.com.bd': 'QLL (HO & Farm)',
  'qal.com.bd': 'QAL-(Quality Aquabreeds Ltd.) [ H/O & Unit 1 ]'
};

// 3. a keyword in a qfl.com.bd address (trailing digits ignored: accounts11 -> accounts)
const KEYWORDS = [
  [/^depot\./, 'DEPOT'],
  [/^(ric|zic|sic)\./, 'FIELD (RIC / ZIC / SIC)'],
  [/^accounts\b|(^|\.)vat$/, 'ACCOUNTS'],
  [/^audit\b/, 'AUDIT'],
  [/^purchase\b/, 'PROCUREMENT'],
  [/(^|\.)it$|^it\.|^mis$|^system$|^itsupport$/, 'IT'],
  [/^hr$|^career$/, 'HR'],
  [/^admin\b|^frontdesk$/, 'ADMIN'],
  [/^commercial$/, 'COMMERCIAL'],
  [/^sales$/, 'SALES'],
  [/^creditcontrol$/, 'CREDIT CONTROL'],
  [/^mkt\.affairs$|^marketing$/, 'MARKETING AFFAIRS'],
  [/^legalaffairs$/, 'Legal, Licensing & Estate'],
  [/^transport$/, 'Transport']
];

const OTHERS = 'OTHERS';

function guessDepartment(email) {
  const addr = String(email == null ? '' : email).trim().toLowerCase();
  const at = addr.lastIndexOf('@');
  if (at < 1) return '';
  const local = addr.slice(0, at);
  const domain = addr.slice(at + 1);

  for (const [word, dept] of SITES) if (local.indexOf(word) !== -1) return dept;
  if (DOMAINS[domain]) return DOMAINS[domain];
  if (domain !== 'qfl.com.bd') return OTHERS;

  const key = local.replace(/\d+$/, '');
  for (const [re, dept] of KEYWORDS) if (re.test(key)) return dept;
  return OTHERS;
}

module.exports = { guessDepartment };
