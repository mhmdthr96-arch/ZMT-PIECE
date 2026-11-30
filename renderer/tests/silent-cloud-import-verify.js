// ZMT PIECE — silent cloud import + two-version gzip rollback regression suite
// Run: node renderer/tests/silent-cloud-import-verify.js
//
// Guards:
//   • exactly two gzip versions (active + fixed previous slot, partition-aware)
//   • server revision / local baseline conflict decision (Option B)
//   • no local overwrite when cloud is newer AND local also changed
//   • import echo suppression, single-flight sync, undo + previous restore UI
//   • four-language labels and non-blocking small notices
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const base = path.join(__dirname, '..', '..') + path.sep;
const read = (rel) => fs.readFileSync(path.join(base, rel), 'utf8');

let pass = 0, fail = 0;
const check = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL ' + m); } };
const eq = (a, b, m) => check(a === b, m + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')');
const has = (src, needle, m) => check(src.indexOf(needle) >= 0, m);
const lacks = (src, needle, m) => check(src.indexOf(needle) < 0, m);

const cloudSrc = read('renderer/js/supabase-service.js');
const dbSrc = read('renderer/js/db.js');
const appSrc = read('renderer/js/app.js');
const connJs = read('renderer/js/pages/connection.js');
const connHtml = read('renderer/pages/connection.html');

// ---------- static: two-version gzip rotation ----------
has(cloudSrc, '_backup_previous.json', 'previous rollback slot uses a fixed name');
has(cloudSrc, '_backup_previous_part', 'partitioned backups have a separate previous prefix');
has(cloudSrc, 'async function _rotatePrevious(path)', 'active object is copied before overwrite');
has(cloudSrc, '_uploadBlobToPath(activeBlob, previousPath)', 'current gzip object is copied verbatim');
has(cloudSrc, '_uploadBlobToPath(cached, previousPath)', 'cached gzip is the offline fallback');
has(cloudSrc, "contentType: 'application/gzip'", 'rollback objects stay gzip-compressed');
has(cloudSrc, '_gcStaleParts(previousPath, parts, prevPartsPrefix)', 'stale previous partitions are collected');
has(cloudSrc, 'async function _gcStaleParts(path, keepParts, prefixOverride)', 'GC accepts the previous prefix');
has(cloudSrc, '_assertGzipBlob(activeBlob)', 'active object is gzip-validated before rotation');
has(cloudSrc, 'head[0] !== 0x1f || head[1] !== 0x8b', 'gzip magic number is checked');
has(cloudSrc, 'if (opts.strict) throw', 'strict reads reject missing/corrupt partitions');
has(cloudSrc, 'const shouldRotate = !!hash && hash !== _lastSyncHash && hash !== persistedHash', 'rotation happens only on a real content change');
lacks(cloudSrc, 'new Date().toISOString(), hash', 'no local timestamp is mistaken for a server revision');

// ---------- static: silent import, revision, conflict policy ----------
has(cloudSrc, 'async function _fetchBackupRevision(path)', 'server revision is read from storage list metadata');
has(cloudSrc, 'file.updated_at || file.last_modified || file.created_at', 'revision supports list() metadata shapes');
has(cloudSrc, 'CLOUD_REV_KEY', 'persisted revision key is used');
has(cloudSrc, 'let _silentSyncPromise = null', 'silent sync is single-flight');
has(cloudSrc, 'if (_silentSyncPromise) return _silentSyncPromise', 'concurrent silent checks share one promise');
has(cloudSrc, 'window.__zmtCloudUploading', 'silent import never overlaps an upload');
has(cloudSrc, 'window.__zmtCloudImporting = true', 'import→upload echo is suppressed');
has(cloudSrc, 'const localChanged =', 'local-change decision is explicit');
has(cloudSrc, "if (localChanged) {", 'conflict branch exists before any import');
has(cloudSrc, "_emitCloudNotice('conflict'", 'conflict is a small notice, not a modal');
has(cloudSrc, "_rememberUndo(snapshot, rev)", 'successful import offers undo');
has(cloudSrc, 'async function undoSilentImport(token)', 'undo is implemented');
has(cloudSrc, 'async function restorePreviousBackup()', 'manual previous restore is implemented');
has(cloudSrc, 'function startSilentImport()', 'boot timer is implemented');
has(cloudSrc, 'SILENT_IMPORT_BOOT_DELAY_MS', 'boot check is delayed so startup stays fast');
lacks(cloudSrc, 'alert(', 'cloud service never opens an alert dialog');
lacks(cloudSrc, 'confirm(', 'cloud service never opens a confirm dialog');
lacks(cloudSrc, 'prompt(', 'cloud service never opens a prompt dialog');

// ---------- static: UI + wiring ----------
has(connHtml, 'id="connSilentImport"', 'connection settings has the silent-import toggle');
has(connHtml, 'id="connRestorePreviousBtn"', 'connection settings has the previous-version button');
has(connHtml, 'id="connSilentStatus"', 'connection settings shows the last silent result');
has(connJs, 'function connToggleSilentImport()', 'toggle handler exists');
has(connJs, 'function connRestorePreviousBackup()', 'previous restore handler exists');
has(connJs, 'CloudService.prepareBackupForImport(backup)', 'manual restore uses the shared mapper');
has(connJs, 'CloudService.markCloudBaseline()', 'manual restore acknowledges the cloud revision');
has(appSrc, "window.addEventListener('zmt:cloud-notice'", 'app renders non-blocking cloud notices');
has(appSrc, 'data-cloud-action="import"', 'conflict notice offers cloud import');
has(appSrc, 'data-cloud-action="keep"', 'conflict notice offers keeping local data');
has(appSrc, 'data-cloud-action="previous"', 'conflict notice offers the previous version');
has(appSrc, 'data-cloud-action="undo"', 'success notice offers undo');
has(appSrc, "CloudService.startSilentImport();", 'boot hook starts silent import');
check(appSrc.indexOf('CloudService.startSilentImport();') < appSrc.indexOf('CloudService.startCommandPolling();'),
  'silent import starts before command polling');
has(appSrc, "window.addEventListener('online', onOnline)", 'reconnect retries a missed import');
has(dbSrc, 'window.__zmtCloudImporting) return', 'DB suppresses sync echo during import');
has(dbSrc, "localStorage.setItem('zmt_local_rev'", 'real local edits bump the local revision');

['silentImport', 'restorePreviousBtn', 'silentImported', 'silentConflict', 'importCloud', 'keepLocal'].forEach((k) => {
  has(appSrc, k + ':', 'translation key connection.' + k + ' exists');
});
['silentImport: \'الاستيراد الصامت من السحابة\'', "silentImport: 'Silent cloud import'",
 "silentImport: 'Import silencieux du cloud'", "silentImport: '静默云端导入'"]
  .forEach((n) => has(appSrc, n, 'four-language silent import label: ' + n));

// ---------- behavioural harness: execute the real module ----------
const store = {};
const sandbox = {
  console, Math, JSON, String, Number, Object, Array, Date, RegExp, Error,
  parseFloat, parseInt, isFinite, Uint8Array, ArrayBuffer, Blob, Promise,
  setTimeout, clearTimeout, setInterval, clearInterval,
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts && opts.detail; } },
  fetch: () => Promise.reject(new Error('no network in harness')),
  localStorage: {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  },
  DB: {
    getSummary: () => ({ products: 2, invoices: 1, customers: 0, suppliers: 0, orders: 0 }),
    exportAll: () => ({
      products: [], invoices: [], orders: [], customers: [], suppliers: [],
      payments: [], returns: [], supplierReturns: [], transfers: [], discounts: [],
      companies: [], employees: [], attendance: [], auditLogs: [], meta: {},
    }),
    waitForReady: () => Promise.resolve(),
    importAll: () => Promise.resolve(),
  },
  Auth: {
    isLoggedIn: () => true,
    getUserCode: () => '1234567890',
    getStoreType: () => 'main',
    getParentCode: () => '',
    getCompanyId: () => '',
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(cloudSrc + '\nthis.__CloudService = CloudService;', sandbox, { filename: 'supabase-service.js' });
const C = sandbox.__CloudService;
const I = C && C._internals;
check(!!C && !!I, 'cloud service exposes its pure helpers for verification');

['silentSync', 'startSilentImport', 'stopSilentImport', 'resolveCloudConflict',
 'undoSilentImport', 'restorePreviousBackup', 'markCloudBaseline', 'getPreviousBackupPath']
  .forEach((fn) => eq(typeof C[fn], 'function', 'CloudService.' + fn + ' is exported'));

// ---- path helpers: exactly two logical versions, partition-aware ----
store.zmt_store_code = '1234567890';
store.zmt_store_type = 'main';
eq(I.getBackupPath(), '1234567890/1234567890_backup.json', 'active path is unchanged');
eq(I.getPreviousBackupPath(), '1234567890/1234567890_backup_previous.json', 'previous path is the fixed second version');
eq(I.previousPartPrefix(I.getPreviousBackupPath()), '1234567890/1234567890_backup_previous_part',
  'previous partitions use their own prefix');
eq(C.getPreviousBackupPath(), I.getPreviousBackupPath(), 'exported helper matches the internal path');

sandbox.Auth.getStoreType = () => 'branch';
sandbox.Auth.getParentCode = () => '9999999999';
store.zmt_parent_code = '9999999999';
eq(I.getBackupPath(), '9999999999/1234567890_backup.json', 'branch active path keeps store isolation');
eq(I.getPreviousBackupPath(), '9999999999/1234567890_backup_previous.json', 'branch previous path stays in the parent folder');
sandbox.Auth.getStoreType = () => 'main';
sandbox.Auth.getParentCode = () => '';
store.zmt_parent_code = '';

// ---- conflict decision (Option B) ----
eq(I.localChangedSinceBaseline('r1', 'r1', 'h1', 'h1', true), false, 'same server revision means nothing to do');
eq(I.localChangedSinceBaseline('r1', 'r2', 'h1', 'h1', true), false, 'cloud changed while local is untouched → safe silent import');
eq(I.localChangedSinceBaseline('r1', 'r2', 'h1', 'h2', true), true, 'cloud AND local changed → conflict, never overwrite');
eq(I.localChangedSinceBaseline('', 'r1', '', 'h1', true), true, 'fresh install with local rows treats cloud as a conflict');
eq(I.localChangedSinceBaseline('', 'r1', '', 'h1', false), false, 'empty local store can safely bootstrap from cloud');
eq(I.localChangedSinceBaseline('', 'r1', 'h1', 'h2', true), true, 'hash change without a revision baseline is still a conflict');

// ---- identity guard (company/store isolation) ----
const own = { storeCode: '1234567890', storeType: 'main', parentCode: '', data: { zmt_db: {} } };
eq(!!I.validateBackupIdentity(own), true, 'own-store backup is accepted');
let threw = false;
try { I.validateBackupIdentity(Object.assign({}, own, { storeCode: '0000000000' })); } catch (e) { threw = true; }
eq(threw, true, 'a backup from another store is rejected before import');
threw = false;
sandbox.Auth.getStoreType = () => 'branch';
sandbox.Auth.getParentCode = () => '9999999999';
store.zmt_parent_code = '9999999999';
try { I.validateBackupIdentity(Object.assign({}, own, { storeType: 'branch', parentCode: '1111111111' })); } catch (e) { threw = true; }
eq(threw, true, 'a backup from a different parent is rejected');
sandbox.Auth.getStoreType = () => 'main';
sandbox.Auth.getParentCode = () => '';
store.zmt_parent_code = '';

// ---- shared backup → DB mapper ----
const mapped = I.prepareBackupForImport({
  storeCode: '1234567890',
  data: {
    zmt_db: { products: [{ id: 'p1' }], invoices: [], orders: [{ id: 'o1' }], nextBarcode: 222, nextInvoiceCounter: 7 },
    zmt_customers: [{ id: 'c1' }], zmt_companies: [{ id: 'co1' }],
    zmt_users_1234567890: [{ id: 'u1' }], meta: { foo: 'bar' },
  },
});
eq(mapped.products.length, 1, 'products are mapped from zmt_db');
eq(mapped.orders[0].id, 'o1', 'website orders are preserved');
eq(mapped.meta.nextBarcode, 222, 'barcode counter is preserved');
eq(mapped.meta.nextInvoiceCounter, 7, 'invoice counter is preserved');
eq(mapped.meta.foo, 'bar', 'extra meta is merged, not replaced');
eq(mapped.customers[0].id, 'c1', 'customers are mapped');
eq(mapped.companies[0].id, 'co1', 'companies are mapped (isolation guard)');

// ---- baseline keys never travel inside a backup ----
['zmt_cloud_rev', 'zmt_cloud_synced_hash', 'zmt_cloud_silent_import', 'zmt_local_rev']
  .forEach(k => check(I.excludedSettingKeys.indexOf(k) >= 0, 'sync state key ' + k + ' is excluded from backups'));
eq(C.isSilentImportEnabled(), true, 'silent import defaults to enabled');
eq(C.setSilentImportEnabled(false), false, 'toggle can disable silent import');
eq(C.isSilentImportEnabled(), false, 'disabled state persists');

console.log('\n============================================');
if (fail === 0) console.log('كل فحوص الاستيراد الصامت والنسخ السابقة نجحت — pass=' + pass + ' fail=0');
else { console.log('FAILED — pass=' + pass + ' fail=' + fail); process.exit(1); }
