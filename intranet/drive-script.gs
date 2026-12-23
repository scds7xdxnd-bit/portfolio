// Research log storage. Runs in your own Google account, at script.google.com.
// Deploy > New deployment > Web app. Execute as: Me. Who has access: Anyone.
// Requests without the key below are refused.
// The project also needs intranet/appsscript.json as its manifest: it limits this script to
// spreadsheets and to Drive files it created itself.
const KEY = 'PASTE_KEY_HERE';

const BOOK = 'Research Log';
const COLS = ['ID', 'Date', 'Tag', 'Status', 'Hours', 'Goal / question', 'Search trail', 'Dead ends', 'Sources',
  'Key numbers', 'Findings', 'Quotes', 'What changed', 'Open uncertainties', 'Next action', 'Next done', 'Last edited', 'uid', 'data', 'Level', 'Files'];
const UID = COLS.indexOf('uid') + 1;
const DATA = COLS.indexOf('data') + 1;
const MAP_COLS = ['Level', 'Needs', 'Status', 'Conditions', 'Outcome', 'Completed', 'uid', 'data'];
const FOLDER = 'Research Log files';
const PIECE = 8 * 1024 * 1024; // the most file data sent back in one reply

// Run this from the editor once, and again after replacing the script: it creates or updates
// the spreadsheet and the files folder in your Drive.
function setup() {
  const ss = book_();
  mapSheet_(ss);
  folder_();
  Logger.log('Your log: ' + ss.getUrl());
}

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    if (KEY === 'PASTE_KEY_HERE' || req.key !== KEY) return reply_({ ok: false, error: 'The Drive key does not match.' });
    if (req.action === 'list') return reply_({ ok: true, entries: list_(), map: map_(), sheetUrl: book_().getUrl() });
    if (req.action === 'file') return reply_(Object.assign({ ok: true }, file_(req.id, Number(req.start) || 0, Number(req.length) || PIECE)));
    const lock = LockService.getScriptLock();
    lock.waitLock(15000);
    try {
      if (req.action === 'save') return reply_({ ok: true, entry: save_(req.entry) });
      if (req.action === 'map') return reply_({ ok: true, map: saveMap_(req.map) });
      if (req.action === 'upload') return reply_({ ok: true, upload: upload_(req.file, true) });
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
  if (id) {
    const old = SpreadsheetApp.openById(id);
    if (props.getProperty('columns') !== String(COLS.length)) {
      const sh = old.getSheetByName('Log');
      if (sh.getMaxColumns() < COLS.length) sh.insertColumnsAfter(sh.getMaxColumns(), COLS.length - sh.getMaxColumns());
      sh.getRange(1, 1, 1, COLS.length).setValues([COLS]).setFontWeight('bold');
      props.setProperty('columns', String(COLS.length));
    }
    return old;
  }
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
  props.setProperty('columns', String(COLS.length));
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

// ---- Research map: one row per level in the Map tab ----
function mapSheet_(ss) {
  let sh = ss.getSheetByName('Map');
  if (!sh) {
    sh = ss.insertSheet('Map');
    sh.getRange(1, 1, 1, MAP_COLS.length).setValues([MAP_COLS]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.hideColumns(MAP_COLS.indexOf('uid') + 1, 2);
  }
  return sh;
}

function map_() {
  const sh = mapSheet_(book_()), n = sh.getLastRow() - 1;
  const levels = n < 1 ? [] : sh.getRange(2, MAP_COLS.length, n, 1).getValues().filter(r => r[0]).map(r => JSON.parse(r[0]));
  return { updatedAt: PropertiesService.getScriptProperties().getProperty('mapAt') || '', levels };
}

function saveMap_(map) {
  const ss = book_(), sh = mapSheet_(ss), was = map_();
  if ((map.updatedAt || '') !== was.updatedAt) throw new Error('The map was changed on another device. Reload to see that version, then edit again.');
  const now = new Date().toISOString(), levels = map.levels;
  const next = {};
  levels.forEach(l => { next[l.uid] = JSON.stringify(l); });
  was.levels.forEach(l => {
    const old = JSON.stringify(l);
    if (next[l.uid] !== old) keep_(ss, 'Map: ' + l.title, next[l.uid] ? 'edited' : 'deleted', old);
  });
  const name = uid => (levels.find(l => l.uid === uid) || {}).title || '';
  const rows = levels.map(l => [
    l.title, (l.needs || []).map(name).join('\n'), l.doneAt ? 'Complete' : 'Not complete',
    (l.conditions || []).map(c => (c.done ? '[x] ' : '[ ] ') + c.text).join('\n'), l.outcome, l.doneAt, l.uid, JSON.stringify(l),
  ].map(safe_));
  if (rows.length) sh.getRange(2, 1, rows.length, MAP_COLS.length).setValues(rows).setWrap(true).setVerticalAlignment('top');
  const extra = sh.getLastRow() - 1 - rows.length;
  if (extra > 0) sh.getRange(rows.length + 2, 1, extra, MAP_COLS.length).clearContent();
  PropertiesService.getScriptProperties().setProperty('mapAt', now);
  return { updatedAt: now, levels };
}

// ---- Files: PDFs and images in the "Research Log files" folder ----
function folder_() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty('folder');
  if (!id) {
    id = Drive.Files.create({ name: FOLDER, mimeType: 'application/vnd.google-apps.folder' }).id;
    props.setProperty('folder', id);
  }
  return id;
}

const bearer_ = () => ({ Authorization: 'Bearer ' + ScriptApp.getOAuthToken() });

// Opens an upload and returns its address. The site then sends the file there in pieces.
function upload_(f, again) {
  const r = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: Object.assign({ 'X-Upload-Content-Type': f.type, 'X-Upload-Content-Length': String(f.size) }, bearer_()),
    payload: JSON.stringify({ name: f.name, mimeType: f.type, parents: [folder_()] }),
    muteHttpExceptions: true,
  });
  if (r.getResponseCode() === 404 && again) { // the folder was deleted: make a new one
    PropertiesService.getScriptProperties().deleteProperty('folder');
    return upload_(f, false);
  }
  const h = r.getHeaders(), at = h.Location || h.location;
  if (r.getResponseCode() !== 200 || !at) throw new Error('Google Drive did not accept the file (' + r.getResponseCode() + ').');
  return at;
}

function file_(id, start, length) {
  const url = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id);
  const m = UrlFetchApp.fetch(url + '?fields=name,mimeType,size,parents', { headers: bearer_(), muteHttpExceptions: true });
  const meta = m.getResponseCode() === 200 ? JSON.parse(m.getContentText()) : {};
  if ((meta.parents || []).indexOf(folder_()) < 0) throw new Error('That file is not in the log folder.');
  const size = Number(meta.size), end = Math.min(start + Math.min(length, PIECE), size) - 1;
  if (start > end) throw new Error('That part of the file does not exist.');
  const r = UrlFetchApp.fetch(url + '?alt=media', { headers: Object.assign({ Range: 'bytes=' + start + '-' + end }, bearer_()), muteHttpExceptions: true });
  if (r.getResponseCode() >= 300) throw new Error('Google Drive could not open the file (' + r.getResponseCode() + ').');
  return { name: meta.name, type: meta.mimeType, size, data: Utilities.base64Encode(r.getContent()) };
}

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
    e.level ? (map_().levels.find(l => l.uid === e.level) || {}).title : '',
    join(e.files, f => f.name + ' | https://drive.google.com/file/d/' + f.id + '/view'),
  ].map(safe_);
}

// Text that starts like a formula is stored as plain text.
function safe_(v) { return typeof v === 'string' && /^[=+\-@']/.test(v) ? "'" + v : (v == null ? '' : v); }
