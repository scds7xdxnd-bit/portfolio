// Research log storage. Runs in your own Google account, at script.google.com.
// Deploy > New deployment > Web app. Execute as: Me. Who has access: Anyone.
// Requests without the key below are refused.
const KEY = 'PASTE_KEY_HERE';

const BOOK = 'Research Log';
const COLS = ['ID', 'Date', 'Tag', 'Status', 'Hours', 'Goal / question', 'Search trail', 'Dead ends', 'Sources',
  'Key numbers', 'Findings', 'Quotes', 'What changed', 'Open uncertainties', 'Next action', 'Next done', 'Last edited', 'uid', 'data'];
const UID = COLS.indexOf('uid') + 1;
const DATA = COLS.indexOf('data') + 1;

// Run this once from the editor: it creates the spreadsheet in your Drive.
function setup() { Logger.log('Your log: ' + book_().getUrl()); }

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    if (KEY === 'PASTE_KEY_HERE' || req.key !== KEY) return reply_({ ok: false, error: 'The Drive key does not match.' });
    if (req.action === 'list') return reply_({ ok: true, entries: list_(), sheetUrl: book_().getUrl() });
    const lock = LockService.getScriptLock();
    lock.waitLock(15000);
    try {
      if (req.action === 'save') return reply_({ ok: true, entry: save_(req.entry) });
      if (req.action === 'delete') return reply_({ ok: true, deleted: remove_(req.uid) });
    } finally { lock.releaseLock(); }
    return reply_({ ok: false, error: 'Unknown action.' });
  } catch (err) {
    return reply_({ ok: false, error: 'Drive script: ' + err.message });
  }
}

function reply_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function book_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('book');
  if (id) return SpreadsheetApp.openById(id);
  const ss = SpreadsheetApp.create(BOOK);
  const log = ss.getSheets()[0].setName('Log');
  log.getRange(1, 1, 1, COLS.length).setValues([COLS]).setFontWeight('bold');
  log.setFrozenRows(1);
  log.hideColumns(UID, 2);
  log.getRange(1, 1).setNote('Written by the research log site. Edit entries there: changes typed here are overwritten.');
  const h = ss.insertSheet('History');
  h.getRange(1, 1, 1, 4).setValues([['Replaced at', 'ID', 'Why', 'Earlier version']]).setFontWeight('bold');
  h.setFrozenRows(1);
  props.setProperty('book', ss.getId());
  return ss;
}

function list_() {
  const sh = book_().getSheetByName('Log');
  const n = sh.getLastRow() - 1;
  return n < 1 ? [] : sh.getRange(2, DATA, n, 1).getValues().filter(r => r[0]).map(r => JSON.parse(r[0]));
}

function rowOf_(sh, uid) {
  const n = sh.getLastRow() - 1;
  if (n < 1) return 0;
  const i = sh.getRange(2, UID, n, 1).getValues().findIndex(r => String(r[0]) === uid);
  return i < 0 ? 0 : i + 2;
}

function save_(entry) {
  const ss = book_(), sh = ss.getSheetByName('Log'), now = new Date().toISOString();
  const row = rowOf_(sh, entry.uid);
  if (row) {
    const old = String(sh.getRange(row, DATA).getValue());
    const was = JSON.parse(old);
    if (entry.updatedAt !== was.updatedAt) throw new Error(was.id + ' was changed on another device. Reload to see that version, then edit again.');
    entry.id = was.id;
    entry.createdAt = was.createdAt;
    keep_(ss, was.id, 'edited', old);
  } else {
    // Numbers are never reused, even after a delete.
    const props = PropertiesService.getScriptProperties();
    const n = Number(props.getProperty('last') || 0) + 1;
    props.setProperty('last', String(n));
    entry.id = 'RL-' + ('000' + n).slice(-Math.max(4, String(n).length));
    entry.createdAt = now;
  }
  entry.updatedAt = now;
  sh.getRange(row || sh.getLastRow() + 1, 1, 1, COLS.length).setValues([cells_(entry)]).setWrap(true).setVerticalAlignment('top');
  return entry;
}

function remove_(uid) {
  const ss = book_(), sh = ss.getSheetByName('Log'), row = rowOf_(sh, uid);
  if (!row) return false;
  const old = String(sh.getRange(row, DATA).getValue());
  keep_(ss, JSON.parse(old).id, 'deleted', old);
  sh.deleteRow(row);
  return true;
}

function keep_(ss, id, why, old) { ss.getSheetByName('History').appendRow([new Date(), id, why, old]); }

function cells_(e) {
  const join = (a, f) => (a || []).map(f).join('\n');
  const bits = (...p) => p.filter(Boolean).join(' | ');
  const search = s => bits(s.tool, s.query, s.filters, s.result);
  return [
    e.id, String(e.date || '').replace('T', ' '), e.tag, e.status + (e.supersededBy ? ' by ' + e.supersededBy : ''), e.hours || '', e.goal,
    join((e.searches || []).filter(s => !s.dead), search), join((e.searches || []).filter(s => s.dead), search),
    join(e.sources, s => bits(s.citation, s.link, s.version, s.path)),
    join(e.numbers, n => bits([n.name, n.value].filter(Boolean).join(' = ') + (n.unit ? ' ' + n.unit : ''), n.note)),
    e.findings, e.quotes, e.changed, e.uncertain, e.next, e.nextDone ? 'yes' : '', e.updatedAt, e.uid, JSON.stringify(e),
  ].map(safe_);
}

// Text that starts like a formula is stored as plain text.
function safe_(v) { return typeof v === 'string' && /^[=+\-@']/.test(v) ? "'" + v : (v == null ? '' : v); }
