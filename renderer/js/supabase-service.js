// ============================================================
// ZMT Cloud Service - Supabase Integration
// ============================================================

const CloudService = (() => {
  // An isolated company process owns only its local IndexedDB profile. The
  // shared main instance is the single writer to the cloud/LAN, otherwise two
  // processes would upload different companies into the same store path and
  // silently overwrite each other.
  function _isIsolatedCompany() {
    return typeof window !== 'undefined' && !!window.__zmtCompanyIsolated;
  }

  let client = null;
  const BUCKET = 'zmt-backups';
  let _syncTimer = null;
  let _commandTimer = null;
  let _silentImportTimer = null;
  let _silentBootTimer = null;
  let _silentSyncPromise = null;
  let _lastSyncHash = '';
  let _tokenFailReason = '';
  // Pending silent-import conflicts. A small in-app notice (never alert/confirm)
  // offers the three explicit choices; the record is discarded once chosen.
  const _conflicts = {};
  const _undos = {};
  let _noticeSeq = 0;
  const COMMAND_POLL_MS = 12000;
  // A store that has never received a website command has no commands.json, and
  // asking for it every 12 s spams the console with HTTP 400s ("Failed to load
  // resource") for no benefit. Back off progressively instead: real errors use
  // 12s → 30s → 1m → 2m → 5m, a confirmed missing file uses 1m → 2m → 5m.
  const COMMAND_RETRY_STEPS = [12000, 30000, 60000, 120000, 300000];
  const COMMAND_MISSING_STEPS = [60000, 120000, 300000];
  let _commandFailStreak = 0;
  let _commandMissingStreak = 0;
  let _commandNextAt = 0;
  let _commandPath = '';
  let _lastCommandsFetch = ''; // '' | 'ok' | 'missing' | 'error'
  // Full cloud-backup reconciliation (download + merge website orders) runs on
  // every tick where local data changed, and otherwise only every N-th tick.
  // At the default 120s auto-sync interval that is a safety-net pass every 20 min
  // instead of one every two minutes while the app sits idle.
  let _cloudReconcileTick = 0;
  const CLOUD_RECONCILE_TICKS = 10;

  // Very large stores can't ride in a single upserted Blob: the bucket is capped
  // per-file and the old 30s timeout fails on multi-hundred-megabyte gzip builds.
  // When a backup's raw JSON exceeds this budget it is split into a FIXED set of
  // overwritten-in-place parts (`*_backup_partK.json`) plus a tiny manifest at the
  // main path (`*_backup.json`). Same names => every re-upload replaces the old
  // parts in place: no accumulation, no quota waste — a constant, bounded file
  // set, exactly the model the user asked for.
  const CLOUD_RAW_PART_BUDGET = 30 * 1024 * 1024;   // raw JSON per part (~8MB gzip)
  const UPLOAD_TIMEOUT_MS = 180000;                  // full backup / parts / manifest
  const INV_UPLOAD_TIMEOUT_MS = 120000;              // inventory view object
  // Silent import polls independently of the upload timer. Website commands keep
  // their 12s channel; a full-backup revision check every minute is enough and
  // never downloads/parses the whole backup unless the revision really moved.
  const SILENT_IMPORT_MS = 60000;
  const SILENT_IMPORT_BOOT_DELAY_MS = 9000;
  const REVISION_TIMEOUT_MS = 20000;
  // Exactly two compressed cloud versions are kept:
  //   <code>/<code>_backup.json            (active — manifest or single gzip)
  //   <code>/<code>_backup_previous.json   (previous — replaced on every change)
  // Partitions use the same two prefixes so the footprint never accumulates.
  const CLOUD_REV_KEY = 'zmt_cloud_rev';
  const CLOUD_HASH_KEY = 'zmt_cloud_synced_hash';
  const CLOUD_LOCAL_REV_KEY = 'zmt_cloud_synced_local_rev';
  const SILENT_IMPORT_KEY = 'zmt_cloud_silent_import';

  function _estimateChunkBytes(item) {
    let n = 48;
    if (!item || typeof item !== 'object') return n;
    for (const k of ['name', 'barcode', 'reference', 'storageLocation', 'mark', 'countryOfOrigin']) {
      if (typeof item[k] === 'string') n += item[k].length;
    }
    if (item.brandId) n += String(item.brandId).length;
    return n;
  }

  // Split an array into chunks whose cumulative estimated raw size stays under
  // budget. Returns [] for empty input so interleaving stays trivial.
  function _chunkByBudget(items, budget) {
    if (!Array.isArray(items) || !items.length) return [];
    const chunks = [];
    let cur = [];
    let curBytes = 0;
    for (const it of items) {
      const b = _estimateChunkBytes(it);
      if (cur.length && curBytes + b > budget) {
        chunks.push(cur);
        cur = [];
        curBytes = 0;
      }
      cur.push(it);
      curBytes += b;
    }
    if (cur.length) chunks.push(cur);
    return chunks;
  }

  // ===== TIMEOUT HELPER =====
  // Every network call is wrapped so a stalled request can never freeze the UI
  // indefinitely.  The timeout rejects with a clear Arabic error message.
  function withTimeout(promise, ms, label) {
    return Promise.race([
      promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(label || 'انتهت مهلة الاتصال (' + (ms / 1000) + ' ثوانٍ)')), ms)
      ),
    ]);
  }

  // All HTTP goes through main.js in Electron. The direct fetch path exists
  // only for the offline regression harness, which has no electronAPI.
  function _cloudFetch(url, init) {
    if (_bridge() && typeof window.zmtCloudFetch === 'function') {
      return window.zmtCloudFetch(url, Object.assign({}, init || {}, { siteBase: _getSiteBase() }));
    }
    return fetch(url, init);
  }

  // ===== IPC FETCH ADAPTER (renderer side) =====
  // supabase-js hands `fetch` a real `Headers` object and, for storage writes,
  // a real `FormData` object. Electron's contextBridge cannot carry those Web
  // API objects intact: the `x-upsert` header vanishes (Supabase then answers
  // "The resource already exists" on every re-upload) and the gzip Blob body
  // becomes the literal string "[object FormData]". Convert BOTH here, in the
  // renderer, before anything crosses the bridge. The plain-object body is
  // decoded back to bytes by preload.js.
  const ZMT_BINARY_KEY = '__zmtBinaryBase64';

  function _plainHeaders(headers) {
    const out = {};
    if (!headers) return out;
    if (typeof headers.forEach === 'function') {
      headers.forEach((v, k) => { out[String(k)] = String(v); });
    } else if (Array.isArray(headers)) {
      for (const pair of headers) {
        if (Array.isArray(pair)) out[String(pair[0])] = String(pair[1]);
      }
    } else {
      Object.keys(headers).forEach((k) => { out[String(k)] = String(headers[k]); });
    }
    return out;
  }

  function _bytesToBase64(bytes) {
    const view = (bytes instanceof Uint8Array) ? bytes : new Uint8Array(bytes);
    const chunk = 0x8000;
    let binary = '';
    for (let i = 0; i < view.length; i += chunk) {
      binary += String.fromCharCode.apply(null, view.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function _cleanHeaderValue(value) {
    return String(value == null ? '' : value).replace(/["\r\n]/g, '');
  }

  // Rebuild exactly the multipart body supabase-js intended: `cacheControl`
  // (and optional metadata) fields plus the gzip file under the empty name.
  async function _formDataToDescriptor(fd) {
    const boundary = '----zmt-' + Date.now().toString(16) + '-' + Math.random().toString(16).slice(2);
    const enc = new TextEncoder();
    const entries = [];
    if (typeof fd.entries === 'function') {
      for (const pair of fd.entries()) entries.push(pair);
    } else if (typeof fd.forEach === 'function') {
      fd.forEach((v, k) => { entries.push([k, v]); });
    }
    const chunks = [];
    for (const [name, value] of entries) {
      const lines = ['--' + boundary + '\r\n'];
      if ((typeof Blob !== 'undefined' && value instanceof Blob) ||
          (value && typeof value.arrayBuffer === 'function')) {
        const bytes = new Uint8Array(await value.arrayBuffer());
        lines.push('Content-Disposition: form-data; name="' + _cleanHeaderValue(name) +
          '"; filename="' + _cleanHeaderValue(value.name || 'blob') + '"\r\n');
        if (value.type) lines.push('Content-Type: ' + _cleanHeaderValue(value.type) + '\r\n');
        lines.push('\r\n');
        chunks.push(enc.encode(lines.join('')));
        chunks.push(bytes);
        chunks.push(enc.encode('\r\n'));
      } else {
        lines.push('Content-Disposition: form-data; name="' + _cleanHeaderValue(name) + '"\r\n\r\n');
        chunks.push(enc.encode(lines.join('')));
        chunks.push(enc.encode(String(value == null ? '' : value)));
        chunks.push(enc.encode('\r\n'));
      }
    }
    chunks.push(enc.encode('--' + boundary + '--\r\n'));
    let total = 0;
    for (const c of chunks) total += c.length;
    const body = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { body.set(c, offset); offset += c.length; }
    return {
      contentType: 'multipart/form-data; boundary=' + boundary,
      body: { [ZMT_BINARY_KEY]: _bytesToBase64(body) },
    };
  }

  async function _bridgeFetch(url, init) {
    const options = init || {};
    const headers = _plainHeaders(options.headers);
    let body = options.body;
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const converted = await _formDataToDescriptor(body);
      headers['Content-Type'] = converted.contentType;
      body = converted.body;
    } else if (body != null && typeof body !== 'string' &&
               (typeof ArrayBuffer !== 'undefined' &&
                (body instanceof ArrayBuffer || ArrayBuffer.isView(body)))) {
      body = { [ZMT_BINARY_KEY]: _bytesToBase64(body) };
    }
    // Storage writes build a gzip Blob and can legitimately take minutes.
    // main.js defaults to 30 s unless we pass an explicit budget.
    return window.zmtCloudFetch(String(url), {
      method: options.method || 'GET',
      headers,
      body,
      timeoutMs: 180000,
    });
  }

  // ===== CLOUD CREDENTIALS (main process only) =====
  // The real URL/key and the RLS token live in cloud-bridge.js in the main
  // process. The renderer only uses a local placeholder origin; every request
  // is rewritten, authenticated and counted by main.js.
  const SUPABASE_URL = 'https://cloud.zmt.local';
  const SUPABASE_KEY = 'managed-by-main-process';

  function _bridge() {
    return (typeof window !== 'undefined' && window.electronAPI &&
      typeof window.electronAPI.cloudTokenStatus === 'function') ? window.electronAPI : null;
  }

  // No credential is exposed here. getConfig() is kept for API compatibility.
  function getConfig() {
    return { url: _bridge() ? 'cloud-bridge' : SUPABASE_URL, key: _bridge() ? 'managed-by-main-process' : SUPABASE_KEY };
  }

  function saveConfig(cfg) {
    // No-op: credentials are hardcoded
  }

  // ===== DESKTOP ACCESS TOKEN (RLS) =====
  // The publishable key alone is useless once RLS is locked: every Supabase
  // call needs a JWT minted by the website's /api/push-trigger (action 'token',
  // proving the store password) carrying `store_code` / `parent_code` claims.
  // store password) carrying `store_code` / `parent_code` claims. The token is
  // cached locally and refreshed transparently.
  const SITE_URL_DEFAULT = 'https://zmt-website.vercel.app';

  function _getSiteBase() {
    const url = localStorage.getItem('zmt_push_site_url') || SITE_URL_DEFAULT;
    return url.replace(/\/+$/, '');
  }

  function _getStorePassword() {
    if (typeof Auth !== 'undefined' && typeof Auth.getStorePassword === 'function') {
      const p = Auth.getStorePassword();
      if (p) return p;
    }
    return localStorage.getItem('zmt_store_password') || '';
  }

  let _tokenValidCache = false;
  if (_bridge()) {
    try {
      _bridge().cloudTokenStatus().then((r) => { _tokenValidCache = !!(r && r.valid); }).catch(() => {});
    } catch (e) {}
  }

  // In Electron the token never reaches this process. Local storage is kept
  // only as the fallback for the non-Electron regression harness.
  function _readCloudToken() {
    if (_bridge()) return null;
    try {
      const raw = localStorage.getItem('zmt_cloud_token');
      if (!raw) return null;
      const t = JSON.parse(raw);
      if (t && t.token && t.expiresAt > Date.now() + 60 * 1000) return t.token;
      return null;
    } catch { return null; }
  }

  function _storeCloudToken(token, expiresAt) {
    if (_bridge()) {
      _tokenValidCache = true;
      try { _bridge().cloudTokenStore(token, expiresAt).catch(() => {}); } catch (e) {}
      return;
    }
    localStorage.setItem('zmt_cloud_token', JSON.stringify({ token, expiresAt }));
  }

  function _clearCloudToken() {
    if (_bridge()) {
      _tokenValidCache = false;
      try { _bridge().cloudTokenClear().catch(() => {}); } catch (e) {}
      return;
    }
    localStorage.removeItem('zmt_cloud_token');
  }

  // True when a non-expired cloud token is present (i.e. the user is already
  // authenticated to the cloud). Used by the UI to skip redundant password prompts.
  function hasValidCloudToken() {
    if (_bridge()) return _tokenValidCache;
    const t = _readCloudToken();
    return !!(t && t.token && t.expiresAt > Date.now() + 60 * 1000);
  }

  // ===== License revocation + clock-tamper enforcement (online only) =====
  // These run ONLY while the device is actually connected to the server, so they
  // never block offline operation. A revoked key (set from admin-tool) takes effect
  // on the next successful cloud call; a wildly-off local clock is treated as
  // tampering. The verdict is cached locally (signed) so it also sticks across an
  // offline restart until the next online contact re-confirms it.
  const _REVOKED_FLAG = 'zmt_license_revoked';
  const _REVOKED_SIG = 'zmt_license_revoked_sig';
  const _REVOKED_SALT = 'zmt-revoked-2026';
  const _ONLINE_POLICY_MS = 5 * 60 * 1000;
  let _lastOnlinePolicyCheck = 0;

  function _cheapHash(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
    return h;
  }
  function _setLocalRevoked(on) {
    try {
      if (on) {
        const v = '1';
        localStorage.setItem(_REVOKED_FLAG, v);
        localStorage.setItem(_REVOKED_SIG, String(_cheapHash(v + _REVOKED_SALT)));
      } else {
        localStorage.removeItem(_REVOKED_FLAG);
        localStorage.removeItem(_REVOKED_SIG);
      }
    } catch (e) {}
  }
  function isLicenseRevokedLocally() {
    try {
      const v = localStorage.getItem(_REVOKED_FLAG);
      const s = localStorage.getItem(_REVOKED_SIG);
      if (v !== '1') return false;
      return s === String(_cheapHash(v + _REVOKED_SALT));
    } catch (e) { return false; }
  }

  // Calls /api/push-trigger action 'license_status' (throttled). Never throws and
  // never blocks: on any failure (offline/transient) it simply returns.
  async function checkCloudLicenseAndClock() {
    const now = Date.now();
    if (now - _lastOnlinePolicyCheck < _ONLINE_POLICY_MS) return;
    _lastOnlinePolicyCheck = now;
    try {
      const code = getStoreCode();
      const password = _getStorePassword();
      if (!code || !password) return;
      const resp = await withTimeout(
        _cloudFetch(_getSiteBase() + '/api/push-trigger', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'license_status', code, password }),
        }),
        15000,
        'انتهت مهلة التحقق من الترخيص'
      );
      if (!resp.ok) return;
      const d = await resp.json();
      const status = d && d.data && d.data.status;
      if (status === 'revoked') {
        _setLocalRevoked(true);
        window.dispatchEvent(new CustomEvent('zmt:license-revoked'));
        return;
      }
      // Q10: server-time drift check (catches both clock-forward and clock-back
      // tampering beyond a 10-minute tolerance). The event carries the SIGNED
      // drift in minutes so the freeze overlay can tell the owner exactly how
      // far off — and in which direction — the system clock is. Most of these
      // "تم رصد تعديل بالوقت" reports are a drifting Win7 clock, not an attack.
      const serverTime = d && d.data && d.data.serverTime ? new Date(d.data.serverTime).getTime() : 0;
      if (serverTime) {
        const driftMs = serverTime - Date.now();
        if (Math.abs(driftMs) > 10 * 60 * 1000) {
          window.dispatchEvent(new CustomEvent('zmt:license-clock', {
            detail: {
              driftMinutes: Math.round(driftMs / 60000),
              serverTime,
              localTime: Date.now(),
            },
          }));
        }
      }
    } catch (e) { /* offline or transient — ignore, next cycle re-checks */ }
  }

  // With the bridge present the JWT itself never enters this process: main.js
  // stores it encrypted and injects it into every cloud request. The sentinel
  // simply tells the rest of this module that a valid token is available.
  const MAIN_TOKEN = 'main-process-managed';

  async function _obtainCloudToken() {
    if (_bridge()) {
      try {
        const status = await withTimeout(_bridge().cloudTokenStatus(), 5000, 'تعذر قراءة حالة رمز السحابة');
        _tokenValidCache = !!(status && status.valid);
        if (_tokenValidCache) return MAIN_TOKEN;
      } catch (e) { _tokenValidCache = false; }

      const code = getStoreCode();
      const password = _getStorePassword();
      const parent = getParentCode();
      if (!code || !password) {
        _tokenFailReason = password ? 'رمز المحل غير متوفر' : 'كلمة مرور المحل غير محفوظة في هذا الجهاز';
        return null;
      }
      try {
        const result = await withTimeout(
          _bridge().cloudTokenObtain({ siteBase: _getSiteBase(), code, password, parentCode: parent }),
          15000,
          'انتهت مهلة الاتصال بخادم المصادقة (15 ثانية)'
        );
        if (result && result.ok) {
          _tokenFailReason = '';
          _tokenValidCache = true;
          return MAIN_TOKEN;
        }
        _tokenFailReason = (result && result.reason) || 'الخادم لم يمنح رمز وصول';
        return null;
      } catch (e) {
        _tokenFailReason = 'تعذر الوصول لخادم المصادقة: ' + (e && e.message ? e.message : e);
        console.warn('[Cloud] token acquisition failed:', e && e.message);
        return null;
      }
    }

    // Non-Electron regression harness only.
    const cached = _readCloudToken();
    if (cached) return cached;
    const code = getStoreCode();
    const password = _getStorePassword();
    const parent = getParentCode();
    if (!code || !password) {
      _tokenFailReason = password ? 'رمز المحل غير متوفر' : 'كلمة مرور المحل غير محفوظة في هذا الجهاز';
      return null;
    }
    try {
      const resp = await withTimeout(
        _cloudFetch(_getSiteBase() + '/api/push-trigger', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'token', mode: 'auth', code, password, parentCode: parent || undefined }),
        }),
        15000,
        'انتهت مهلة الاتصال بخادم المصادقة (15 ثانية)'
      );
      if (!resp.ok) {
        let reason = 'الخادم رفض الطلب (' + resp.status + ')';
        try {
          const d = await resp.json();
          if (d && d.error) reason = d.error;
        } catch (e) {}
        _tokenFailReason = reason;
        return null;
      }
      const data = await resp.json();
      if (!data || !data.token) {
        _tokenFailReason = 'الخادم لم يمنح رمز وصول';
        return null;
      }
      _tokenFailReason = '';
      _storeCloudToken(data.token, data.expiresAt);
      return data.token;
    } catch (e) {
      _tokenFailReason = 'تعذر الوصول لخادم المصادقة: ' + (e && e.message ? e.message : e);
      console.warn('[Cloud] token acquisition failed:', e && e.message);
      return null;
    }
  }

  // Storage WRITES are gated on a real store token. Without it the request goes
  // out with the publishable anon key, which RLS now blocks — surfacing a cryptic
  // "new row violates row-level security policy" instead of the real problem.
  // Fail fast with the actual reason so the user knows to sign in again.
  async function requireCloudToken() {
    const token = await _obtainCloudToken();
    if (token) return token;
    throw new Error('فشل التحقق من السحابة (' + (_tokenFailReason || 'بدون إذن وصول') + '). أعد تسجيل الدخول بكلمة مرور المحل.');
  }

  function getClient() {
    const token = _bridge() ? MAIN_TOKEN : _readCloudToken();
    if (client && client._zmtToken === token) return client;
    try {
      const globalOpts = {};
      if (_bridge()) {
        // supabase-js must use the IPC fetch bridge: no real URL/key exists in
        // this process and the Network tab shows only the local placeholder.
        if (typeof window.zmtCloudFetch !== 'function') return null;
        // _bridgeFetch normalises Headers/FormData inside THIS realm first.
        // Passing window.zmtCloudFetch straight to supabase-js loses x-upsert.
        globalOpts.fetch = _bridgeFetch;
      } else if (token) {
        globalOpts.headers = { Authorization: 'Bearer ' + token };
      }
      const opts = {
        auth: { persistSession: false, autoRefreshToken: false },
        global: globalOpts,
      };
      client = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, opts);
      client._zmtToken = token;
      client._url = SUPABASE_URL;
      return client;
    } catch (e) {
      console.error('[Cloud] Supabase init error:', e);
      return null;
    }
  }

  // Supabase serves objects with `Cache-Control: public, max-age=3600` by
  // default, and Chromium's HTTP cache honors it for up to an hour. That made
  // the desktop poll a stale command/backup file and miss website changes
  // (e.g. an order deleted on the website kept showing in the program). This
  // helper bypasses the HTTP cache with a unique cache-busting query string so
  // every poll/merge reads the live object.
  async function _downloadFresh(path) {
    // Reject traversal / query injection from any caller (including a tampered
    // store code) before it ever reaches the cloud bridge.
    const safePath = String(path || '');
    if (!safePath || /[\\\?\#\0]/.test(safePath) || safePath.split('/').some(p => p === '..' || p === '.')) {
      throw new Error('مسار السحابة غير صالح');
    }
    const token = await _obtainCloudToken();
    const url = SUPABASE_URL + '/storage/v1/object/' + BUCKET + '/' + safePath + '?ts=' + Date.now();
    const init = { cache: 'no-store' };
    // In Electron the key + token are supplied by main.js only.
    if (!_bridge()) {
      const auth = token || SUPABASE_KEY;
      init.headers = { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + auth };
    }
    const resp = await withTimeout(
      _cloudFetch(url, init),
      30000,
      'انتهت مهلة تحميل البيانات من السحابة (30 ثانية)'
    );
    // 404/400 (object not found) is normal on first run or when commands/backup
    // don't exist yet — return null so callers can skip gracefully instead of
    // treating it as a hard failure.
    if (resp.status === 404 || resp.status === 400) {
      if (resp.status === 404) return null;
      // A 400 on a GET object usually means "not found" in this storage tier:
      // inspect the body once; if it's an object-not-found style message, treat
      // as missing, otherwise fall through to the generic error.
      let bodyText = '';
      try { bodyText = await resp.text(); } catch (e) {}
      if (
        !bodyText ||
        bodyText.toLowerCase().includes('not found') ||
        bodyText.toLowerCase().includes('object') && bodyText.toLowerCase().includes('not')
      ) {
        return null;
      }
      throw new Error('storage download failed: ' + resp.status + ' ' + path);
    }
    if (!resp.ok) throw new Error('storage download failed: ' + resp.status + ' ' + path);
    return await resp.blob();
  }

  function getStoreCode() {
    if (typeof Auth !== 'undefined' && Auth.isLoggedIn()) {
      return Auth.getUserCode() || '';
    }
    return localStorage.getItem('zmt_store_code') || '';
  }

  function getStoreType() {
    if (typeof Auth !== 'undefined' && Auth.isLoggedIn()) {
      return Auth.getStoreType();
    }
    return localStorage.getItem('zmt_store_type') || 'main';
  }

  function getParentCode() {
    if (typeof Auth !== 'undefined' && Auth.isLoggedIn()) {
      return Auth.getParentCode();
    }
    return localStorage.getItem('zmt_parent_code') || '';
  }

  function generateStoreCode() {
    let code = '';
    for (let i = 0; i < 10; i++) code += Math.floor(Math.random() * 10);
    return code;
  }

  function getBackupPath() {
    const type = getStoreType();
    const code = getStoreCode();
    if (type === 'branch') {
      const parent = getParentCode() || code;
      return `${parent}/${code}_backup.json`;
    }
    return `${code}/${code}_backup.json`;
  }

  // The rollback slot uses a fixed name — it is always overwritten, never
  // accumulated. Keeping the same folder preserves the store's RLS scope.
  function getPreviousBackupPath() {
    return getBackupPath().replace(/_backup\.json$/, '_backup_previous.json');
  }

  function _partPrefix(path) {
    return String(path || '').replace(/_backup\.json$/, '_backup_part');
  }

  function _previousPartPrefix(path) {
    return String(path || '').replace(/_backup_previous\.json$/, '_backup_previous_part');
  }

  function _pathDir(path) { return String(path || '').split('/').slice(0, -1).join('/'); }
  function _pathName(path) { return String(path || '').split('/').pop() || ''; }

  // Inventory-only object (products, no orders/returns). Every network member may
  // read it (see the storage SELECT RLS policy's `%_inventory.json` branch) so a
  // branch can see sibling / main-store stock without exposing others' backups.
  function getInventoryPath() {
    const type = getStoreType();
    const code = getStoreCode();
    if (type === 'branch') {
      const parent = getParentCode() || code;
      return `${parent}/${code}_inventory.json`;
    }
    return `${code}/${code}_inventory.json`;
  }

  // A device configured as a LAN sub server never sends data to the cloud:
  // only the location's LAN main server uploads (the sub reaches the cloud
  // through the main server's backups after LAN sync).
  function isLanSubDevice() {
    return localStorage.getItem('zmt_lan_role') === 'sub';
  }

  function getMainBackupPath() {
    const code = getStoreCode();
    return `${code}/${code}_backup.json`;
  }

  function getCommandsPath() {
    const type = getStoreType();
    const code = getStoreCode();
    if (type === 'branch') {
      const parent = getParentCode() || code;
      return `${parent}/${code}_commands.json`;
    }
    return `${code}/${code}_commands.json`;
  }

  // Delta-push file: the desktop appends order / supplier-return changes here so
  // the website can merge them into its read responses within seconds — without
  // waiting for (or triggering) a full backup upload.
  function getDesktopCommandsPath() {
    const type = getStoreType();
    const code = getStoreCode();
    if (type === 'branch') {
      const parent = getParentCode() || code;
      return `${parent}/${code}_desktop_commands.json`;
    }
    return `${code}/${code}_desktop_commands.json`;
  }

  function isStoreConfigured() {
    return !!getStoreCode();
  }

  function isCloudConnected() {
    if (typeof Auth !== 'undefined') {
      return Auth.isLoggedIn();
    }
    return !!getStoreCode();
  }

  const _EXCLUDE_KEYS = [
    'zmt_auth_user', 'zmt_store_code', 'zmt_store_type', 'zmt_parent_code',
    'zmt_store_password', 'zmt_cloud_token', 'zmt_cloud_autosync',
    'zmt_cloud_autosync_interval', 'zmt_cloud_last_sync',
    CLOUD_REV_KEY, CLOUD_HASH_KEY, CLOUD_LOCAL_REV_KEY, SILENT_IMPORT_KEY,
    'zmt_local_rev', 'zmt_lan_role', 'zmt_cloud_silent_status', 'zmt_cloud_silent_last',
    'zmt_cloud_silent_detail',
  ];

  function collectAllData() {
    const sid = getStoreCode();
    const dbExport = DB.exportAll();
    const data = {};
    let products = dbExport.products;
    let invoices = dbExport.invoices;
    let orders = dbExport.orders;
    if (sid) {
      products = products.filter(p => !p.storeId || p.storeId === sid);
      invoices = invoices.filter(inv => !inv.storeId || inv.storeId === sid);
      orders = (orders || []).filter(o => !o.storeId || o.storeId === sid);
    }
    data.zmt_db = {
      products,
      invoices,
      orders,
      nextBarcode: dbExport.meta.nextBarcode || 100000,
      nextInvoiceCounter: dbExport.meta.nextInvoiceCounter || 0,
      nextPaymentCounter: dbExport.meta.nextPaymentCounter || 0,
    };
    data.zmt_customers = dbExport.customers;
    data.zmt_suppliers = dbExport.suppliers;
    data.zmt_payments = dbExport.payments;
    data.zmt_returns = dbExport.returns;
    data.zmt_supplierReturns = dbExport.supplierReturns;
    data.zmt_transfers = dbExport.transfers;
    data.zmt_discounts = dbExport.discounts;
    data.zmt_orders = orders;
    data.zmt_companies = dbExport.companies || [];
    data.zmt_employees = dbExport.employees || [];
    data.zmt_attendance = dbExport.attendance || [];
    data.zmt_audit_logs = dbExport.auditLogs;
    const settingsKeys = [
      'zmt_store_name', 'zmt_store_address', 'zmt_store_phone',
      'zmt_company_name', 'zmt_tva_rate', 'zmt_timbre_enabled', 'zmt_timbre_rate',
      'zmt_invoice_prefix', 'zmt_next_invoice', 'zmt_low_stock_threshold',
      'zmt_expiry_enabled', 'zmt_expiry_required', 'zmt_expiry_warn_days',
      'zmt_pharmacy_mode',
      'zmt_debt_alerts',
      'zmt_product_qr_enabled',
    ];
    for (const k of settingsKeys) {
      const v = localStorage.getItem(k);
      if (v !== null) {
        try { data[k] = JSON.parse(v); } catch { data[k] = v; }
      }
    }
    const storeCode = getStoreCode();
    if (storeCode) {
      const usersKey = 'zmt_users_' + storeCode;
      const metaKey = 'zmt_users_meta_' + storeCode;
      const users = localStorage.getItem(usersKey);
      const meta = localStorage.getItem(metaKey);
      if (users) { try { data[usersKey] = JSON.parse(users); } catch { data[usersKey] = users; } }
      if (meta) { try { data[metaKey] = JSON.parse(meta); } catch { data[metaKey] = meta; } }
    }
    return data;
  }

  function hasData() {
    const summary = DB.getSummary();
    return summary.products > 0 || summary.invoices > 0 || summary.customers > 0 || summary.suppliers > 0 || summary.orders > 0;
  }

  function dataHash(data) {
    // Cheap order-independent digest (no JSON.stringify): any record change bumps
    // its updatedAt/createdAt, which flips the XOR below, so "skip unchanged"
    // still works over million-row stores without serializing them every sync.
    try {
      function recHash(v) {
        if (Array.isArray(v)) {
          let h = v.length;
          for (const r of v) {
            if (!r || typeof r !== 'object') continue;
            h = ((h * 31) + (typeof r.id === 'string' ? r.id.length : 0)) | 0;
            let ts = 0;
            const u = r.updatedAt;
            if (typeof u === 'number') ts = u;
            else if (u) ts = Date.parse(u);
            else if (typeof r.createdAt === 'number') ts = r.createdAt;
            h = (h ^ ts) | 0;
          }
          return h;
        }
        if (v && typeof v === 'object') {
          // Recurse instead of String(v[k]).length: stringifying a nested array
          // of records yields "[object Object],[object Object]…", so updatedAt
          // edits inside zmt_db.products/invoices/orders would flip nothing and
          // an edited-only store would be wrongly skipped as "unchanged".
          let h = 0;
          for (const k of Object.keys(v)) h = ((h * 31) + recHash(v[k])) | 0;
          return h;
        }
        return String(v == null ? '' : v).length;
      }
      let h = 0;
      for (const k of Object.keys(data || {})) h = ((h * 31) + recHash(data[k])) | 0;
      return String(h);
    } catch { return ''; }
  }

  // ===== SILENT IMPORT / ROLLBACK HELPERS =====

  function _currentLocalRev() {
    try { return parseInt(localStorage.getItem('zmt_local_rev') || '0', 10) || 0; } catch (e) { return 0; }
  }

  function isSilentImportEnabled() {
    try { return localStorage.getItem(SILENT_IMPORT_KEY) !== '0'; } catch (e) { return true; }
  }

  function setSilentImportEnabled(enabled) {
    try { localStorage.setItem(SILENT_IMPORT_KEY, enabled ? '1' : '0'); } catch (e) {}
    if (enabled) startSilentImport(); else stopSilentImport();
    return !!enabled;
  }

  function _setSilentStatus(status, extra) {
    try {
      localStorage.setItem('zmt_cloud_silent_status', String(status || ''));
      localStorage.setItem('zmt_cloud_silent_last', new Date().toISOString());
      if (extra) localStorage.setItem('zmt_cloud_silent_detail', String(extra));
      window.dispatchEvent(new CustomEvent('zmt:cloud-silent-status', {
        detail: { status: String(status || ''), extra: extra || '' },
      }));
    } catch (e) { /* status is cosmetic */ }
  }

  function _emitCloudNotice(kind, message, opts) {
    try {
      const o = opts || {};
      window.dispatchEvent(new CustomEvent('zmt:cloud-notice', {
        detail: {
          id: 'zmt-cloud-' + (++_noticeSeq),
          kind: String(kind || 'info'),
          message: String(message || ''),
          undoToken: o.undoToken || '',
          conflictToken: o.conflictToken || '',
        },
      }));
    } catch (e) { /* a missing UI listener must never break the sync */ }
  }

  function _setBaseline(rev, hash) {
    try {
      if (rev) localStorage.setItem(CLOUD_REV_KEY, String(rev));
      if (hash) localStorage.setItem(CLOUD_HASH_KEY, String(hash));
      localStorage.setItem(CLOUD_LOCAL_REV_KEY, String(_currentLocalRev()));
    } catch (e) {}
    if (hash) _lastSyncHash = String(hash);
  }

  // Pure decision helper (also used by the offline regression harness):
  // a remote revision change is safe only when this device has not changed its
  // own data since the last acknowledged baseline. Missing baseline on a fresh
  // install treats a non-empty local store as changed — never overwrite it.
  function _localChangedSinceBaseline(storedRev, rev, baselineHash, localHash, hasLocalRows) {
    if (!rev || rev === storedRev) return false;
    if (!baselineHash) return !!hasLocalRows;
    return String(baselineHash) !== String(localHash);
  }

  async function _assertGzipBlob(blob) {
    if (!blob || (typeof blob.size === 'number' && blob.size < 2)) {
      throw new Error('نسخة السحابة فارغة أو تالفة');
    }
    try {
      const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
      if (head[0] !== 0x1f || head[1] !== 0x8b) throw new Error('bad gzip magic');
    } catch (e) {
      if (e && String(e.message).indexOf('bad gzip') >= 0) throw e;
      // Older Blob implementations without slice().arrayBuffer(): let the
      // parser decide instead of rejecting a valid backup.
    }
  }

  function _validateBackupIdentity(backup) {
    if (!backup || !backup.data || typeof backup.data !== 'object') {
      throw new Error('نسخة السحابة غير صالحة');
    }
    const code = String(getStoreCode() || '');
    const remoteCode = String(backup.storeCode || '');
    if (code && remoteCode && remoteCode !== code) {
      throw new Error('هذه النسخة الاحتياطية تخص متجراً آخر');
    }
    if (getStoreType() === 'branch') {
      const parent = String(getParentCode() || '');
      const remoteParent = String(backup.parentCode || '');
      if (parent && remoteParent && remoteParent !== parent) {
        throw new Error('هذه النسخة الاحتياطية تخص فرعاً آخر');
      }
    }
    return backup;
  }

  async function ensureBucket() {
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');

    try {
      const { data: buckets, error: listErr } = await withTimeout(
        supabase.storage.listBuckets(),
        10000,
        'انتهت مهلة الاتصال بالسحابة (10 ثوانٍ)'
      );
      if (listErr) {
        console.warn('[Cloud] listBuckets error:', listErr.message);
      }
      const exists = buckets?.some(b => b.name === BUCKET);
      if (exists) return;

      const { error } = await supabase.storage.createBucket(BUCKET, {
        public: false,
        fileSizeLimit: 10 * 1024 * 1024,
        allowedMimeTypes: ['application/json', 'application/gzip', 'application/octet-stream'],
      });
      if (error && !error.message?.includes('already exists')) {
        console.warn('[Cloud] createBucket:', error.message);
      }
    } catch (e) {
      console.warn('[Cloud] ensureBucket error:', e.message);
    }
  }

  function _isAuthError(msg) {
    return (
      msg.includes('row-level security') ||
      msg.includes('فشل التحقق من السحابة') ||
      msg.includes('Unauthorized') ||
      msg.includes('Forbidden') ||
      msg.includes('new row violates') ||
      msg.includes('401') ||
      msg.includes('403') ||
      msg.includes('407')
    );
  }

  // Silent self-heal wrapper: if a cached cloud token became stale/invalid,
  // clear it and retry exactly once. No UI, no prompts — this is what keeps
  // manual AND scheduled backups working without asking for the password.
  async function uploadBackup(data, options) {
    if (_isIsolatedCompany()) return { success: true, skipped: true, reason: 'company_profile' };
    // Silent import must never interleave with an upload — otherwise it could
    // import a snapshot that this very upload is about to replace.
    window.__zmtCloudUploading = true;
    try {
      try {
        return await _uploadBackupOnce(data, options);
      } catch (e) {
        const msg = (e && e.message) ? e.message : String(e);
        if (_isAuthError(msg)) {
          _clearCloudToken();
          return await _uploadBackupOnce(data, options);
        }
        throw e;
      }
    } finally {
      window.__zmtCloudUploading = false;
    }
  }

  async function _uploadBackupOnce(data, options) {
    await requireCloudToken();
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');

    // ===== Apply website commands (create/update/delete) issued via the site =====
    // The website writes orders to the same cloud backup file AND to a small
    // per-store commands file. Applying the commands first guarantees website
    // deletes are honored and that the upload below never resurrects them.
    // Run before the no-data early return so website orders still reach the
    // desktop even when the local DB is (still) empty.
    try {
      await applyRemoteCommands();
    } catch (e) {
      console.warn('[Cloud] apply website commands skipped:', e.message);
    }

    if (!hasData()) return { success: true, skipped: true, reason: 'no_data' };

    // ===== Idle short-circuit =====
    // Website orders reach the desktop through the small commands file applied
    // above, so the full cloud-backup download below is a redundant safety net.
    // Running it on EVERY 120s tick meant a download + gunzip + JSON.parse of
    // the whole dataset (~4.4 MB after a legacy import) even when nothing had
    // changed — a couple of hundred milliseconds of frozen UI every two minutes.
    // While local data is untouched the tick now stops here; every
    // CLOUD_RECONCILE_TICKS-th tick still performs the full reconciliation so
    // the safety net keeps its guarantee with bounded staleness.
    const force = !!(options && options.force);
    const preHash = dataHash(data || collectAllData());
    _cloudReconcileTick = (_cloudReconcileTick || 0) + 1;
    const reconcileDue = _cloudReconcileTick % CLOUD_RECONCILE_TICKS === 0;
    if (!force && preHash === _lastSyncHash && !reconcileDue) {
      return { success: true, skipped: true, reason: 'idle' };
    }

    // ===== Merge website orders into the local DB before uploading =====
    // Safety net for orders created/updated on the website: pull the cloud copy
    // back in first so the desktop and the website stay in sync.
    try {
      const own = await downloadBackup();
      const remoteOrders =
        (own && own.data && (own.data.zmt_orders || (own.data.zmt_db && own.data.zmt_db.orders))) || [];
      if (Array.isArray(remoteOrders) && remoteOrders.length && typeof DB.mergeOrders === 'function') {
        DB.mergeOrders(remoteOrders);
      }
    } catch (e) {
      // No backup yet or network hiccup: keep uploading local data as-is.
      console.warn('[Cloud] merge website orders skipped:', e.message);
    }

    if (!data) data = collectAllData();

    const hash = dataHash(data);
    if (!force && hash === _lastSyncHash) return { success: true, skipped: true };

    // LAN sub devices still pull website commands/orders (above) but never
    // upload: only the location's LAN main server writes to the cloud.
    if (isLanSubDevice()) return { success: true, skipped: true, reason: 'lan_sub' };

    await ensureBucket();

    const path = getBackupPath();
    const payload = {
      version: 2,
      storeCode: getStoreCode(),
      storeType: getStoreType(),
      parentCode: getParentCode(),
      createdAt: new Date().toISOString(),
      storeName: localStorage.getItem('zmt_store_name') || '',
      data,
    };

    // Re-apply the website command queue one last time, immediately before the
    // write. The website appends a command BEFORE rewriting its backup, so any
    // change committed during this sync is already reflected here and the blind
    // full-file upload below never resurrects deleted orders or drops updates.
    try {
      await applyRemoteCommands();
    } catch (e) {
      console.warn('[Cloud] final applyRemoteCommands skipped:', e.message);
    }

    // Keep exactly two gzip versions. On a REAL change (not an idle forced
    // re-upload), copy the current active object into the fixed previous slot
    // before the new payload replaces it. Failure here is non-fatal: the active
    // backup still uploads, and the local cache/download fallback is retried on
    // the next change.
    let persistedHash = '';
    try { persistedHash = localStorage.getItem(CLOUD_HASH_KEY) || ''; } catch (e) {}
    const shouldRotate = !!hash && hash !== _lastSyncHash && hash !== persistedHash;
    if (shouldRotate) {
      try {
        const rotated = await _rotatePrevious(path);
        if (rotated && rotated.rotated) console.log('[Cloud] previous gzip version saved');
      } catch (e) {
        console.warn('[Cloud] previous-version rotation skipped:', e.message);
      }
    }

    // Backups are gzip-compressed to keep the free Supabase tier under quota.
    // Huge datasets are transparently split into a fixed set of overwritten-in-
    // place parts (manifest + `*_backup_partK.json`) so a full store never breaks
    // the per-file size limit or the upload timeout.
    await _uploadPayload(path, payload);

    // Publish an inventory-only object (products, no orders/returns) so other
    // network members can see this store's stock through the storage RLS
    // `%_inventory.json` rule — without exposing the full backup. Non-fatal.
    try {
      const invPayload = {
        version: 2,
        storeCode: getStoreCode(),
        storeType: getStoreType(),
        updatedAt: new Date().toISOString(),
        products: (payload.data && payload.data.zmt_db && payload.data.zmt_db.products) || [],
        meta: (payload.data && payload.data.meta) || {},
      };
      const invBlob = await _gzipBlob(invPayload);
      const invRes = await withTimeout(
        supabase.storage.from(BUCKET).upload(getInventoryPath(), invBlob, {
          contentType: 'application/gzip',
          upsert: true,
          cacheControl: 'no-cache',
        }),
        INV_UPLOAD_TIMEOUT_MS,
        'انتهت مهلة رفع المخزون إلى السحابة'
      );
      if (invRes.error) console.warn('[Cloud] inventory upload skipped:', invRes.error.message);
    } catch (e) {
      console.warn('[Cloud] inventory upload skipped:', e.message);
    }

    _lastSyncHash = hash;
    // Server-side revision + local baseline: the silent importer can now tell
    // "website changed the file" from "this desktop wrote the file itself".
    let serverRev = '';
    try {
      serverRev = await withTimeout(_fetchBackupRevision(path), REVISION_TIMEOUT_MS, 'انتهت مهلة قراءة مراجعة السحابة');
    } catch (e) { /* baseline still works with the hash */ }
    _setBaseline(serverRev, hash);
    localStorage.setItem('zmt_cloud_last_sync', new Date().toISOString());

    // Online license/clock verification (throttled, never blocks). A revoked key
    // or a wildly-off local clock takes effect on the next successful cloud call.
    checkCloudLicenseAndClock();

    return { success: true, path };
  }

  // ===== INBOUND COMMAND GUARD =====
  // A poisoned commands.json (or a compromised website response) must never be
  // able to overwrite business data with arbitrary ops, put an unlimited number
  // of records into IndexedDB, or push the desktop into an upload storm that
  // drains the free Supabase quota. Everything is validated before DB.apply.
  const MAX_COMMANDS_FILE_CHARS = 2 * 1024 * 1024;
  const MAX_COMMANDS_PER_POLL = 100;
  const MAX_COMMAND_JSON_CHARS = 512 * 1024;
  const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
  let _seenCommandKeys = new Set();
  let _seenCommandStore = '';

  function _commandTimestamp(cmd) {
    if (cmd.ts == null) return 1; // legacy commands without a timestamp
    if (typeof cmd.ts !== 'number' || !Number.isFinite(cmd.ts) || cmd.ts <= 0) return -1;
    return cmd.ts;
  }

  function _isValidRemoteCommand(cmd, code, now, ts, seen) {
    if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) return false;
    if (cmd.op !== 'create' && cmd.op !== 'update' && cmd.op !== 'delete') return false;
    if (ts < 0 || ts > now + MAX_FUTURE_SKEW_MS) return false;
    if (cmd.kind != null && (typeof cmd.kind !== 'string' || cmd.kind.length > 64)) return false;
    if (cmd.storeCode != null && (typeof cmd.storeCode !== 'string' || cmd.storeCode !== code)) return false;
    if (cmd.recordId != null && (typeof cmd.recordId !== 'string' || cmd.recordId.length > 256)) return false;
    let size;
    try { size = JSON.stringify(cmd).length; } catch (e) { return false; }
    if (size > MAX_COMMAND_JSON_CHARS) return false;
    const orderId = (cmd.order && cmd.order.id) || cmd.orderId || cmd.recordId || '';
    if (typeof orderId !== 'string' || orderId.length > 256) return false;
    const key = ts + '|' + cmd.op + '|' + (cmd.kind || 'order') + '|' + orderId;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }

  // Download the website's command file for THIS store and apply each command
  // (create/update/delete) to the local DB. Returns the number of commands that
  // actually changed local data. Commands are idempotent, so re-scanning the
  // whole file on every poll is safe.
  async function applyRemoteCommands() {
    if (_isIsolatedCompany()) return 0;
    const supabase = getClient();
    if (!supabase) return 0;
    const code = getStoreCode();
    if (!code) return 0;

    let file;
    try {
      const data = await _downloadFresh(getCommandsPath());
      if (!data) { _lastCommandsFetch = 'missing'; return 0; }
      const text = await data.text();
      if (text.length > MAX_COMMANDS_FILE_CHARS) {
        throw new Error('command file exceeds the safety limit');
      }
      file = JSON.parse(text);
      _lastCommandsFetch = 'ok';
    } catch (e) {
      _lastCommandsFetch = 'error';
      return 0;
    }

    if (!Array.isArray(file) || !file.length) return 0;

    // Watermark: commands carry a monotonic ts from the website. Skipping every
    // command already seen on an earlier poll keeps the append-only command file
    // from being re-applied forever, which used to resurrect orders the desktop
    // user had deleted. Stored locally, so the desktop never races the website's
    // append while clearing the file.
    const watermarkKey = 'zmt_applied_commands_ts_' + code;
    let watermark = 0;
    try { watermark = parseInt(localStorage.getItem(watermarkKey) || '0', 10) || 0; } catch (e) { watermark = 0; }

    if (_seenCommandStore !== code) {
      _seenCommandStore = code;
      _seenCommandKeys = new Set();
    }
    if (_seenCommandKeys.size > 2000) _seenCommandKeys = new Set();

    const now = Date.now();
    let applied = 0;
    let maxTs = watermark;
    let processed = 0;
    for (const cmd of file) {
      if (processed >= MAX_COMMANDS_PER_POLL) break;
      const ts = _commandTimestamp(cmd);
      if (ts <= watermark) continue;
      if (!_isValidRemoteCommand(cmd, code, now, ts, _seenCommandKeys)) continue;
      processed++;
      if (ts > maxTs) maxTs = ts;
      if (typeof DB.applyOrderCommand === 'function' && DB.applyOrderCommand(cmd.op, cmd)) {
        applied++;
      }
    }
    try {
      if (maxTs > watermark) localStorage.setItem(watermarkKey, String(maxTs));
    } catch (e) {}
    return applied;
  }

  // Poll the website's command file every ~12s so orders created/updated/deleted
  // on the website reach the desktop quickly, independent of the full sync.
  // Requests are throttled internally: a missing file (normal for a store that
  // has no website commands yet) is retried after 1/2/5 minutes, and real
  // failures back off 12s → 30s → 1m → 2m → 5m. This keeps the console quiet
  // without delaying the first command after the website starts writing them.
  async function pollCommands(force) {
    if (!isCloudConnected()) return;
    const now = Date.now();
    if (!force && now < _commandNextAt) return;
    const path = getCommandsPath();
    if (path !== _commandPath) {
      // Store switched (login/logout/branch): forget the old backoff.
      _commandPath = path;
      _commandFailStreak = 0;
      _commandMissingStreak = 0;
      _commandNextAt = 0;
    }
    // Online license/clock verification (throttled, never blocks). Runs for every
    // cloud-connected client — including download-only ones — so revocation and
    // clock-tamper enforcement don't depend on a successful upload.
    checkCloudLicenseAndClock();
    try {
      const applied = await applyRemoteCommands();
      if (_lastCommandsFetch === 'missing') {
        _commandFailStreak = 0;
        _commandMissingStreak = Math.min(_commandMissingStreak + 1, COMMAND_MISSING_STEPS.length);
        _commandNextAt = now + COMMAND_MISSING_STEPS[_commandMissingStreak - 1];
      } else if (_lastCommandsFetch === 'error') {
        _commandMissingStreak = 0;
        _commandFailStreak = Math.min(_commandFailStreak + 1, COMMAND_RETRY_STEPS.length - 1);
        _commandNextAt = now + COMMAND_RETRY_STEPS[_commandFailStreak];
      } else {
        _commandFailStreak = 0;
        _commandMissingStreak = 0;
        _commandNextAt = now + COMMAND_POLL_MS;
      }
      if (applied > 0) {
        console.log('[Cloud] Applied website commands:', applied);
        if (typeof window.refreshCurrentPageApp === 'function') {
          try { window.refreshCurrentPageApp('orders'); } catch (e) {}
        }
      }
    } catch (e) {
      _commandMissingStreak = 0;
      _commandFailStreak = Math.min(_commandFailStreak + 1, COMMAND_RETRY_STEPS.length - 1);
      _commandNextAt = Date.now() + COMMAND_RETRY_STEPS[_commandFailStreak];
    }
  }

  // ===== DESKTOP → WEBSITE DELTA PUSH =====
  // Orders and supplier returns created/updated/deleted on the desktop are pushed
  // immediately to a small per-store desktop_commands.json file. The website
  // merges these into its read responses, so website users see desktop changes
  // within seconds — independent of the (much heavier) full backup uploads.
  const COMMANDS_KEEP = 500;
  let _pushQueue = [];
  let _pushTimer = null;
  let _pushFlushing = false;

  // ===== LIVE BROADCAST (Supabase Realtime) =====
  // Used to give the PWA an instant (sub-second) in-app notification when an order
  // or spoiled-goods return is created on the desktop — without waiting for the
  // polling loop. The PWA subscribes to `zmt-live-<parentCode>` and shows a toast.
  let _liveChannel = null;
  let _liveChannelName = null;

  function getLiveChannel() {
    const parent = getParentCode() || getStoreCode();
    const name = 'zmt-live-' + (parent || 'global');
    if (_liveChannel && _liveChannelName === name) return _liveChannel;

    if (_bridge()) {
      // Realtime WebSocket cannot be opened from the renderer anymore: doing so
      // would expose the placeholder URL/key and bypass the bridge. The main
      // process owns one best-effort connection and sends broadcasts for us.
      const stub = {
        send: (message) => {
          const payload = (message && typeof message.payload === 'object' && message.payload) || {};
          const api = _bridge();
          return api ? api.cloudBroadcast(Object.assign({ channel: name }, payload)) : Promise.resolve();
        },
        subscribe: () => {},
        unsubscribe: () => {
          if (_liveChannel === stub) { _liveChannel = null; _liveChannelName = null; }
        },
      };
      _liveChannel = stub;
      _liveChannelName = name;
      return _liveChannel;
    }

    // Non-Electron harness path only.
    if (!window.supabase || typeof window.supabase.createClient !== 'function') return null;
    try {
      const supabase = getClient();
      if (!supabase || !supabase.channel) return null;
      _liveChannel = supabase.channel(name, { config: { broadcast: { self: false } } });
      _liveChannel.subscribe((status) => {
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          _liveChannel = null;
          _liveChannelName = null;
        }
      });
      _liveChannelName = name;
      return _liveChannel;
    } catch (e) {
      return null;
    }
  }

  function broadcastDesktopChange(payload) {
    try {
      let safePayload = payload;
      // A malformed record must never be able to flood the realtime channel.
      if (safePayload && safePayload.record) {
        const size = JSON.stringify(safePayload.record).length;
        if (size > 200 * 1024) safePayload = Object.assign({}, safePayload, { record: undefined });
      }
      const ch = getLiveChannel();
      if (!ch || typeof ch.send !== 'function') return;
      const p = ch.send({ type: 'broadcast', event: 'desktop-change', payload: safePayload });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* realtime is best-effort */ }
  }

  // LAN sub devices never write to the cloud directly — only the location's LAN
  // main server does (their changes arrive via the full backup after LAN sync).
  function pushLocalChange(kind, op, record) {
    if (_isIsolatedCompany()) return;
    if (typeof kind !== 'string' || typeof op !== 'string') return;
    if (!isCloudConnected()) return;
    if (isLanSubDevice()) return;
    const code = getStoreCode();
    if (!code) return;
    const cmd = {
      op,
      kind,
      recordId: (record && record.id) || '',
      record: op === 'delete' ? undefined : record,
      storeCode: code,
      src: 'desktop',
      ts: Date.now(),
    };
    _pushQueue.push(cmd);
    if (_pushQueue.length > 1000) _pushQueue.splice(0, _pushQueue.length - 1000);
    _schedulePushFlush();
    // Instant PWA notification (orders + spoiled-goods returns only).
    if (kind === 'order' || kind === 'supplierReturn') {
      broadcastDesktopChange({
        kind,
        op,
        recordId: cmd.recordId,
        storeCode: code,
        src: 'desktop',
        ts: cmd.ts,
        record: cmd.record,
      });
    }
  }

  function _schedulePushFlush() {
    if (_pushTimer) return;
    _pushTimer = setTimeout(_flushPushQueue, 500);
  }

  async function _flushPushQueue() {
    if (_pushFlushing) return;
    _pushFlushing = true;
    _pushTimer = null;
    const pending = _pushQueue.splice(0, _pushQueue.length);
    if (!pending.length) { _pushFlushing = false; return; }

    await requireCloudToken();
    const supabase = getClient();
    if (!supabase) {
      _pushQueue.unshift(...pending);
      _schedulePushFlush();
      _pushFlushing = false;
      return;
    }

    try {
      let existing = [];
      try {
        const data = await _downloadFresh(getDesktopCommandsPath());
        const parsed = JSON.parse(await data.text());
        if (Array.isArray(parsed)) existing = parsed;
      } catch (e) { /* first push: no file yet */ }

      const merged = existing.concat(pending);
      const trimmed = merged.slice(-COMMANDS_KEEP);
      const blob = new Blob([JSON.stringify(trimmed)], { type: 'application/json' });
      const { error } = await withTimeout(
        supabase.storage.from(BUCKET).upload(getDesktopCommandsPath(), blob, {
          contentType: 'application/json',
          upsert: true,
          cacheControl: 'no-cache',
        }),
        15000,
        'انتهت مهلة رفع الأوامر الفورية (15 ثانية)'
      );
      if (error) throw error;
    } catch (e) {
      console.warn('[Cloud] pushLocalChanges failed:', e.message);
      // A stale cached token can't recover on its own — clear it so the next
      // flush re-mints silently instead of looping forever on the same error.
      if (_isAuthError((e && e.message) ? e.message : String(e))) _clearCloudToken();
      _pushQueue.unshift(...pending);
      _schedulePushFlush();
    } finally {
      _pushFlushing = false;
    }
  }

  async function downloadBackup(storeCode) {
    if (_isIsolatedCompany()) return { success: false, skipped: true, reason: 'company_profile', data: null };
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');

    const code = storeCode || getStoreCode();
    const type = getStoreType();
    const parent = getParentCode() || code;

    let paths;
    if (type === 'branch') {
      paths = [`${parent}/${code}_backup.json`];
    } else {
      paths = [`${code}/${code}_backup.json`];
    }

    for (const path of paths) {
      try {
        const data = await _readBackupFile(path);
        if (data) return data;
      } catch (e) { /* try the next path */ }
    }

    throw new Error('لم يتم العثور على نسخة احتياطية لهذا الرمز');
  }

  // Pull ONLY the main store's company list into this branch device. No products,
  // invoices, orders, customers, suppliers, payments, returns or any other
  // operational data are ever touched — the main backup is read and only its
  // `zmt_companies` array is merged (company-preserving) via DB.importAll. This is
  // what lets a freshly-installed branch show exactly the companies its parent
  // bound it to (then filtered by getCompaniesForStore), mirroring the website's
  // behavior in me.ts/data.ts without granting access to any parent data.
  async function pullCompaniesFromMain() {
    if (_isIsolatedCompany()) return { companies: 0, error: null, skipped: true };
    const parent = getParentCode();
    if (!parent) return { companies: 0, error: null };
    if (getStoreType() !== 'branch') return { companies: 0, error: null };
    const path = `${parent}/${parent}_backup.json`;
    let backup;
    try {
      backup = await _readBackupFile(path);
    } catch (e) {
      return { companies: 0, error: 'download_failed' };
    }
    if (!backup || !backup.data) return { companies: 0, error: null };

    let companies = Array.isArray(backup.data.zmt_companies) ? backup.data.zmt_companies : [];
    if (!companies.length && backup.data.zmt_db && Array.isArray(backup.data.zmt_db.companies)) {
      companies = backup.data.zmt_db.companies;
    }
    if (companies.length) {
      await DB.importAll({ companies });
    }
    return { companies: companies.length, error: null };
  }

  async function requestStoreCode() {
    await _obtainCloudToken();
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');

    const code = generateStoreCode();

    const { data: existing } = await supabase.storage.from(BUCKET).list('');
    const folders = existing?.map(f => f.name) || [];

    if (folders.some(f => f === code)) {
      return requestStoreCode();
    }

    const placeholder = { type: 'store_registry', code, createdAt: new Date().toISOString() };
    const blob = new Blob([JSON.stringify(placeholder)], { type: 'application/json' });

    await ensureBucket();

    const { error } = await supabase.storage.from(BUCKET).upload(`${code}/.registry.json`, blob, {
      contentType: 'application/json',
      upsert: true,
    });

    if (error) throw error;

    localStorage.setItem('zmt_store_code', code);
    localStorage.setItem('zmt_store_type', 'main');

    return code;
  }

  async function registerBranch(mainCode) {
    await _obtainCloudToken();
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');

    const { data } = await supabase.storage.from(BUCKET).list(mainCode);
    if (!data || data.length === 0) throw new Error('الرمز الرئيسي غير موجود');

    const branchCode = generateStoreCode();
    const placeholder = {
      type: 'branch_registry',
      code: branchCode,
      parentCode: mainCode,
      createdAt: new Date().toISOString(),
    };
    const blob = new Blob([JSON.stringify(placeholder)], { type: 'application/json' });

    const { error } = await supabase.storage.from(BUCKET).upload(`${mainCode}/${branchCode}_registry.json`, blob, {
      contentType: 'application/json',
      upsert: true,
    });

    if (error) throw error;

    return branchCode;
  }

  async function listBranches(mainCode) {
    await _obtainCloudToken();
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');

    const code = mainCode || getStoreCode();
    const { data, error } = await supabase.storage.from(BUCKET).list(code);
    if (error) throw error;

    const branches = (data || [])
      .filter(f => f.name.endsWith('_registry.json') && f.name !== '.registry.json')
      .map(f => {
        const parts = f.name.replace('_registry.json', '');
        return parts;
      });

    return branches;
  }

  async function downloadBranchInventory(branchCode) {
    await _obtainCloudToken();
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');

    if (!(await _canViewInventory(branchCode))) {
      throw new Error('لا تملك صلاحية الوصول لهذا المحل');
    }

    // Read the inventory-only object (products), not the full backup — this is what
    // the storage RLS permits any network member to read (the `%_inventory.json`
    // rule). Missing inventory file (e.g. not yet uploaded) is treated as empty.
    const parentCode = getParentCode() || getStoreCode();
    const data = await _downloadFresh(`${parentCode}/${branchCode}_inventory.json`);
    if (!data) return [];
    try {
      const inv = await window._zmtParseBlob(data);
      return (inv && inv.products) || [];
    } catch { return []; }
  }

  // Inventory-viewing access: a main store sees its branches; a branch sees its
  // own store + the main store it belongs to + sibling branches (same network).
  // Other networks are never accessible. This is VIEW-ONLY (products only) —
  // full backups remain gated by _canAccessStore.
  async function _canViewInventory(targetCode) {
    const myCode = getStoreCode();
    const type = getStoreType();

    if (targetCode === myCode) return true;

    try {
      if (type === 'main') {
        const branches = await Auth.listBranchesFull(myCode);
        return (branches || []).some(b => b.code === targetCode);
      }
      if (type === 'branch') {
        const parent = getParentCode();
        if (!parent) return false;
        if (targetCode === parent) return true;
        const branches = await Auth.listBranchesFull(parent);
        return (branches || []).some(b => b.code === targetCode);
      }
    } catch (e) {
      return false;
    }
    return false;
  }

  // Download ONLY the inventory (products) of another store for viewing.
  // Never exposes invoices/payments/orders — transaction data stays isolated.
  // Reads the inventory-only object (`%_inventory.json`), which the storage RLS
  // lets any network member read; a missing file is treated as empty stock.
  async function downloadStoreInventory(targetCode) {
    await _obtainCloudToken();
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');

    if (!(await _canViewInventory(targetCode))) {
      throw new Error('لا تملك صلاحية الوصول لهذا المحل');
    }

    let folder = targetCode;
    try {
      const { data: branchData } = await supabase.from('branches').select('code, stores(code)').eq('code', targetCode).single();
      if (branchData && branchData.stores?.code) folder = branchData.stores.code;
    } catch (e) { /* target is a main store: folder == its own code */ }

    const data = await _downloadFresh(`${folder}/${targetCode}_inventory.json`);
    if (!data) return [];
    try {
      const inv = await window._zmtParseBlob(data);
      return (inv && inv.products) || [];
    } catch { return []; }
  }

  async function _canAccessStore(targetCode) {
    const myCode = getStoreCode();
    const type = getStoreType();

    if (targetCode === myCode) return true;

    if (type !== 'main') return false;

    try {
      const branches = await Auth.listBranchesFull(myCode);
      return (branches || []).some(b => b.code === targetCode);
    } catch (e) {
      return false;
    }
  }

  async function downloadStoreBackup(targetCode) {
    await _obtainCloudToken();
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');

    if (!(await _canAccessStore(targetCode))) {
      throw new Error('لا تملك صلاحية الوصول لهذا المحل');
    }

    const { data: branchData } = await supabase.from('branches').select('code, store_id, stores(code)').eq('code', targetCode).single().catch(e => {
      console.warn('[supabase-service] branches lookup failed (406?), falling back:', e && e.message);
      return { data: null };
    });

    if (branchData) {
      const parentCode = branchData.stores?.code;
      if (!parentCode) throw new Error('لا يمكن تحديد المحل الرئيسي');
      if (targetCode !== getStoreCode() && parentCode !== getStoreCode()) throw new Error('لا تملك صلاحية الوصول لهذا المحل');

      const backup = await _readBackupFile(`${parentCode}/${targetCode}_backup.json`);
      if (!backup) throw new Error('لم يتم العثور على نسخة احتياطية');
      return backup;
    }

    const { data: files } = await supabase.storage.from(BUCKET).list(targetCode);
    if (!files) throw new Error('لا توجد بيانات لهذا الرمز');

    const backupFile = files.find(f => f.name.endsWith('_backup.json') && !f.name.includes('registry'));
    if (!backupFile) throw new Error('لم يتم العثور على نسخة احتياطية');

    const { data, error } = await supabase.storage.from(BUCKET).download(`${targetCode}/${backupFile.name}`);
    if (error) throw error;

    return await window._zmtParseBlob(data);
  }

  // Codes of the branches explicitly attached to the ACTIVE company. Empty when
  // no company is active → no company-based restriction on store lists. Used to
  // scope which sibling/main stores appear for monitoring/orders/returns.
  function _cloudCompanyStoreCodes() {
    try {
      const cid = (typeof Auth !== 'undefined' && Auth.getCompanyId) ? (Auth.getCompanyId() || '') : '';
      if (!cid) return [];
      const c = (typeof DB !== 'undefined' && DB.getCompany) ? DB.getCompany(cid) : null;
      if (!c || !Array.isArray(c.storeCodes)) return [];
      return c.storeCodes.map(String);
    } catch (e) {
      return [];
    }
  }

  function _cloudVisibleBranch(code, isMainLike) {
    const set = _cloudCompanyStoreCodes();
    if (!set.length) return true; // no active company → unrestricted
    if (isMainLike) return true;  // the family's main store is always visible
    return set.indexOf(String(code)) !== -1;
  }

  async function listAccessibleStores() {
    await _obtainCloudToken();
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');

    const myCode = getStoreCode();
    const type = getStoreType();
    const parent = getParentCode();
    const active = _cloudCompanyStoreCodes().length > 0;

    if (type === 'main') {
      const branches = await Auth.listBranchesFull(myCode);
      const result = [{ code: myCode, name: 'المحل الرئيسي', type: 'main' }];
      for (const b of branches) {
        // Main store keeps only the branches attached to the active company
        // when one is chosen; otherwise all branches (legacy).
        if (active && !_cloudVisibleBranch(b.code, false)) continue;
        result.push({ code: b.code, name: b.name, type: 'branch' });
      }
      return result;
    }

    if (type === 'branch') {
      const result = [];
      if (parent) {
        result.push({ code: parent, name: 'المحل الرئيسي', type: 'main' });
        const branches = await Auth.listBranchesFull(parent);
        for (const b of branches) {
          if (b.code !== myCode && _cloudVisibleBranch(b.code, false)) {
            result.push({ code: b.code, name: b.name, type: 'branch' });
          }
        }
      }
      return result;
    }

    return [];
  }

  function startAutoSync(intervalMs) {
    if (_isIsolatedCompany()) return;
    const ms = intervalMs || 120000;
    // Login also calls this function, so starting the silent import here (in
    // addition to the boot hook) guarantees a device connected mid-session is
    // covered. The timer is idempotent and respects the user's toggle.
    if (isSilentImportEnabled()) startSilentImport();
    if (_syncTimer) { clearInterval(_syncTimer); _syncTimer = null; }
    _syncTimer = setInterval(async () => {
      if (window.__zmtCloudImporting || window.__zmtCloudUploading) return;
      if (!isCloudConnected() || !hasData()) return;
      try {
        await uploadBackup();
        console.log('[Cloud] Auto-sync completed');
      } catch (e) {
        console.error('[Cloud] Auto-sync error:', e.message);
      }
    }, ms);
    startCommandPolling();
    localStorage.setItem('zmt_cloud_autosync_interval', String(ms));
  }

  // Command polling runs INDEPENDENT of the full-backup auto-sync setting: the
  // website's order commands must reach the desktop every 12s even when
  // zmt_cloud_autosync is off. Started at boot and kept running across toggles.
  function startCommandPolling() {
    if (_isIsolatedCompany()) return;
    if (_commandTimer) return;
    if (!isCloudConnected()) return;
    // Fresh session/store: clear any backoff inherited from a previous login.
    _commandPath = getCommandsPath();
    _commandFailStreak = 0;
    _commandMissingStreak = 0;
    _commandNextAt = 0;
    _commandTimer = setInterval(pollCommands, COMMAND_POLL_MS);
    // First poll immediately so a long-open session picks up website changes fast.
    pollCommands(true);
  }

  function stopCommandPolling() {
    if (_commandTimer) { clearInterval(_commandTimer); _commandTimer = null; }
  }

  function stopAutoSync() {
    if (_syncTimer) { clearInterval(_syncTimer); _syncTimer = null; }
  }

  function getAutoSyncInterval() {
    return parseInt(localStorage.getItem('zmt_cloud_autosync_interval') || '120000');
  }

  function triggerSync() {
    if (_isIsolatedCompany()) return;
    if (window.__zmtCloudImporting || window.__zmtCloudUploading) return;
    if (_syncTimer) return;
    if (!isCloudConnected() || !hasData()) return;
    clearTimeout(window._zmt_syncDebounce);
    window._zmt_syncDebounce = setTimeout(async () => {
      try {
        await uploadBackup();
        console.log('[Cloud] Data sync triggered');
      } catch (e) {
        console.error('[Cloud] Sync trigger error:', e.message);
      }
    }, 3000);
  }

  // Upload a backup payload to a single `path`, transparently switching to a
  // fixed set of overwritten-in-place parts when the raw JSON would exceed the
  // per-file budget. Returns { success, path, parts }. Every upload upserts the
  // same names, so old content is always replaced (never accumulated).
  // Prefer the off-main-thread compressor (CompressionStream) when available and
  // fall back to the synchronous pako path on old runtimes. Returns a Promise so
  // callers can uniformly `await` it.
  function _gzipBlob(obj) {
    if (typeof window._zmtGzipBlobAsync === 'function') return window._zmtGzipBlobAsync(obj);
    return Promise.resolve(window._zmtGzipBlob(obj));
  }

  // Remove stale partition files so a store's cloud footprint stays exactly the
  // intended file set. Two shrink cases leave orphans otherwise:
  //   - a store that was partitioned (N parts) and later fits in a single file:
  //     parts 0..N-1 must all go (keepParts = 0),
  //   - a store that shrank from N parts to M parts: parts M..N-1 must go.
  // Best-effort: never throws, never blocks the upload path.
  async function _gcStaleParts(path, keepParts, prefixOverride) {
    try {
      const supabase = getClient();
      if (!supabase) return;
      const dir = _pathDir(path);
      const prefix = prefixOverride || _partPrefix(path);
      const { data: files } = await supabase.storage.from(BUCKET).list(dir);
      for (const f of (files || [])) {
        const m = f && f.name ? f.name.match(/^(.+_backup_part)(\d+)\.json$/) : null;
        if (m && m[1] === prefix) {
          const idx = parseInt(m[2], 10);
          if (idx >= keepParts) {
            try { await supabase.storage.from(BUCKET).remove([`${dir}/${f.name}`]); } catch (e) {}
          }
        }
      }
    } catch (e) { /* cleanup is best-effort */ }
  }

  async function _uploadPayload(path, payload) {
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');

    const data = payload.data || {};
    const prod = (data.zmt_db && data.zmt_db.products) || [];
    const inv = (data.zmt_db && data.zmt_db.invoices) || [];
    let prodBytes = 0, invBytes = 0;
    for (const p of prod) prodBytes += _estimateChunkBytes(p);
    for (const i of inv) invBytes += _estimateChunkBytes(i);
    const totalBytes = prodBytes + invBytes;

    const baseData = Object.assign({}, data);
    if (baseData.zmt_db) {
      baseData.zmt_db = Object.assign({}, baseData.zmt_db, { products: [], invoices: [] });
    }
    const basePayload = Object.assign({}, payload, { data: baseData });

    if (totalBytes <= CLOUD_RAW_PART_BUDGET) {
      const blob = await _gzipBlob(payload);
      const { error } = await withTimeout(
        supabase.storage.from(BUCKET).upload(path, blob, {
          contentType: 'application/gzip',
          upsert: true,
          cacheControl: 'no-cache',
        }),
        UPLOAD_TIMEOUT_MS,
        'انتهت مهلة رفع البيانات إلى السحابة'
      );
      if (error) throw error;
      // A single-file upload must leave no partition leftovers behind (the store
      // may have shrunk below the partition budget since the last upload).
      await _gcStaleParts(path, 0);
      return { success: true, path, parts: 1 };
    }

    // ---- Partitioned (fixed part count, each part upserted in place) ----
    const prodParts = _chunkByBudget(prod, CLOUD_RAW_PART_BUDGET);
    const invParts = _chunkByBudget(inv, CLOUD_RAW_PART_BUDGET);
    const parts = Math.max(prodParts.length, invParts.length, 1);
    const basePath = path.replace(/_backup\.json$/, '_backup_part');

    for (let k = 0; k < parts; k++) {
      let partData = Object.assign({}, baseData);
      if (k === 0) {
        partData.zmt_db = Object.assign({}, baseData.zmt_db || {}, {
          products: prodParts[k] || [],
          invoices: invParts[k] || [],
        });
      } else {
        // Part k>0 carries products/invoices only; every other dataset rides in
        // part 0 so nothing is duplicated across parts.
        for (const key of Object.keys(partData)) {
          if (Array.isArray(partData[key]) && key !== 'zmt_db') partData[key] = [];
        }
        partData.zmt_db = {
          products: prodParts[k] || [],
          invoices: invParts[k] || [],
        };
      }
      const partPayload = Object.assign({}, payload, { data: partData, createdAt: new Date().toISOString() });
      const blob = await _gzipBlob(partPayload);
      const partPath = basePath + k + '.json';
      const { error } = await withTimeout(
        supabase.storage.from(BUCKET).upload(partPath, blob, {
          contentType: 'application/gzip',
          upsert: true,
          cacheControl: 'no-cache',
        }),
        UPLOAD_TIMEOUT_MS,
        'انتهت مهلة رفع جزء النسخة الاحتياطية إلى السحابة'
      );
      if (error) throw error;
    }

    // Tiny manifest at the main path so downloads know how many parts to fetch.
    const manifest = {
      version: 'partition',
      partitioned: true,
      parts,
      storeCode: payload.storeCode,
      storeType: payload.storeType,
      parentCode: payload.parentCode,
      createdAt: new Date().toISOString(),
      storeName: payload.storeName || '',
    };
    const manifestBlob = await _gzipBlob(manifest);
    const { error: mErr } = await withTimeout(
      supabase.storage.from(BUCKET).upload(path, manifestBlob, {
        contentType: 'application/gzip',
        upsert: true,
        cacheControl: 'no-cache',
      }),
      UPLOAD_TIMEOUT_MS,
      'انتهت مهلة رفع مؤشر النسخة الاحتياطية إلى السحابة'
    );
    if (mErr) throw mErr;

    // Garbage-collect stale parts (e.g. dataset shrinks 4 -> 2 parts) so the file
    // set stays exactly `parts`: nothing accumulates.
    await _gcStaleParts(path, parts);

    return { success: true, path, parts };
  }

  // Download a backup path, transparently reassembling a partitioned backup
  // (manifest + `*_backup_partK.json`) back into the exact shape a single-file
  // backup would have (products/invoices concatenated over the parts).
  async function _readBackupFile(path, options) {
    const opts = options || {};
    const blob = await _downloadFresh(path);
    if (!blob) {
      if (opts.strict) throw new Error('لم يتم العثور على نسخة السحابة');
      return null;
    }
    if (opts.strict) await _assertGzipBlob(blob);
    const parsed = await window._zmtParseBlob(blob);
    if (!parsed || (parsed.partitioned !== true && !parsed.data)) {
      throw new Error('نسخة السحابة غير صالحة');
    }
    if (parsed.partitioned !== true) return parsed;

    const parts = Math.max(1, parseInt(parsed.parts, 10) || 1);
    const basePath = opts.previous ? _previousPartPrefix(path) : _partPrefix(path);
    let products = [];
    let invoices = [];
    let base = null;
    for (let k = 0; k < parts; k++) {
      let partBlob = null;
      try { partBlob = await _downloadFresh(basePath + k + '.json'); } catch (e) { partBlob = null; }
      if (!partBlob) {
        if (opts.strict) throw new Error('جزء النسخة الاحتياطية مفقود: ' + k);
        continue;
      }
      let part = null;
      try {
        if (opts.strict) await _assertGzipBlob(partBlob);
        part = await window._zmtParseBlob(partBlob);
      } catch (e) {
        if (opts.strict) throw new Error('جزء النسخة الاحتياطية تالف: ' + k);
        part = null;
      }
      if (!part || !part.data) {
        if (opts.strict) throw new Error('جزء النسخة الاحتياطية فارغ: ' + k);
        continue;
      }
      if (!base) base = part;
      const zdb = part.data.zmt_db || {};
      if (Array.isArray(zdb.products)) products = products.concat(zdb.products);
      if (Array.isArray(zdb.invoices)) invoices = invoices.concat(zdb.invoices);
    }
    if (!base) {
      if (opts.strict) throw new Error('أجزاء النسخة الاحتياطية غير مكتملة');
      return null;
    }
    const mergedData = Object.assign({}, base.data);
    if (base.data && base.data.zmt_db) {
      mergedData.zmt_db = Object.assign({}, base.data.zmt_db, { products, invoices });
    }
    return Object.assign({}, base, {
      createdAt: parsed.createdAt || base.createdAt,
      parts,
      data: mergedData,
    });
  }

  // ===== TWO-VERSION GZIP ROLLBACK + SILENT IMPORT =====

  async function _uploadBlobToPath(blob, path) {
    await _assertGzipBlob(blob);
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');
    const { error } = await withTimeout(
      supabase.storage.from(BUCKET).upload(path, blob, {
        contentType: 'application/gzip',
        upsert: true,
        cacheControl: 'no-cache',
      }),
      UPLOAD_TIMEOUT_MS,
      'انتهت مهلة حفظ نسخة السحابة'
    );
    if (error) throw error;
  }

  async function _fetchBackupRevision(path) {
    const supabase = getClient();
    if (!supabase) return '';
    const dir = _pathDir(path);
    const name = _pathName(path);
    const list = async (args) => {
      const r = await withTimeout(
        supabase.storage.from(BUCKET).list(dir, args),
        REVISION_TIMEOUT_MS,
        'انتهت مهلة قراءة مراجعة السحابة'
      );
      return r && r.data ? r.data : [];
    };
    let files = [];
    try { files = await list({ search: name, limit: 100 }); } catch (e) { files = []; }
    let file = files.find(f => f && f.name === name);
    if (!file) {
      try { files = await list({ limit: 200 }); } catch (e) { files = []; }
      file = files.find(f => f && f.name === name);
    }
    if (!file) return '';
    return String(file.updated_at || file.last_modified || file.created_at || '');
  }

  function _safeCacheToken(code) {
    return String(code || '').replace(/[^0-9A-Za-z_-]/g, '') || 'store';
  }

  async function _cacheFilePath() {
    const api = _bridge();
    if (!api || typeof api.getAppDataPath !== 'function') return '';
    try {
      const root = await api.getAppDataPath();
      if (!root) return '';
      return String(root).replace(/[\\/]+$/, '') + '/zmt-cloud-versions/' +
        _safeCacheToken(getStoreCode()) + '_backup_previous.gz';
    } catch (e) { return ''; }
  }

  function _base64ToBytes(value) {
    const raw = String(value || '');
    try {
      const bin = atob(raw);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } catch (e) {
      if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(raw, 'base64'));
      throw e;
    }
  }

  async function _writeCacheBlob(blob) {
    const file = await _cacheFilePath();
    if (!file || !blob) return false;
    try {
      const api = _bridge();
      if (!api || typeof api.writeFileBinary !== 'function') return false;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const res = await api.writeFileBinary(file, _bytesToBase64(bytes));
      return !!(res && res.success);
    } catch (e) { return false; }
  }

  async function _readCacheBlob() {
    const file = await _cacheFilePath();
    if (!file) return null;
    try {
      const api = _bridge();
      if (!api || typeof api.readFileBuffer !== 'function') return null;
      const res = await api.readFileBuffer(file);
      if (!res || !res.success || !res.data) return null;
      const blob = new Blob([_base64ToBytes(res.data)], { type: 'application/gzip' });
      await _assertGzipBlob(blob);
      return blob;
    } catch (e) { return null; }
  }

  // Copy the CURRENT active gzip object into the fixed previous slot before the
  // active path is overwritten. Partitioned backups are copied part-by-part (no
  // re-compression of huge stores); a single-file backup is copied verbatim. If
  // the network is unavailable, the last cached gzip payload is the fallback.
  async function _rotatePrevious(path) {
    const previousPath = String(path || '').replace(/_backup\.json$/, '_backup_previous.json');
    if (!previousPath || previousPath === path) return { rotated: false, reason: 'invalid_path' };
    const prevPartsPrefix = _previousPartPrefix(previousPath);

    let activeBlob = null;
    try { activeBlob = await _downloadFresh(path); } catch (e) { activeBlob = null; }
    if (activeBlob) {
      await _assertGzipBlob(activeBlob);
      const meta = await window._zmtParseBlob(activeBlob);
      if (meta && meta.partitioned === true) {
        const parts = Math.max(1, parseInt(meta.parts, 10) || 1);
        const activePrefix = _partPrefix(path);
        for (let k = 0; k < parts; k++) {
          const partBlob = await _downloadFresh(activePrefix + k + '.json');
          if (!partBlob) throw new Error('جزء النسخة الحالية مفقود: ' + k);
          await _uploadBlobToPath(partBlob, prevPartsPrefix + k + '.json');
        }
        // Manifest last: the previous slot is never half-readable.
        await _uploadBlobToPath(activeBlob, previousPath);
        await _gcStaleParts(previousPath, parts, prevPartsPrefix);
      } else {
        await _uploadBlobToPath(activeBlob, previousPath);
        await _gcStaleParts(previousPath, 0, prevPartsPrefix);
      }
      // Keep a local gzip copy too: a later rotation can still save the previous
      // version even when the cloud object is briefly unreachable.
      try {
        let cacheBlob = activeBlob;
        if (meta && meta.partitioned === true) {
          const full = await _readBackupFile(path, { strict: true });
          if (full) cacheBlob = await _gzipBlob(full);
        }
        await _writeCacheBlob(cacheBlob);
      } catch (e) { /* cache is a fallback only */ }
      return { rotated: true, source: 'active', path: previousPath };
    }

    const cached = await _readCacheBlob();
    if (cached) {
      await _uploadBlobToPath(cached, previousPath);
      await _gcStaleParts(previousPath, 0, prevPartsPrefix);
      return { rotated: true, source: 'cache', path: previousPath };
    }
    return { rotated: false, reason: 'no_active', path: previousPath };
  }

  // Translate a cloud backup into the exact shape DB.importAll() expects. Used
  // by BOTH the manual restore button and the silent importer so they can never
  // diverge and drop a dataset.
  function _backupToDbPayload(backup) {
    const data = (backup && backup.data) || {};
    const dbData = data.zmt_db || {};
    const merged = {};
    if (dbData.products) merged.products = dbData.products;
    if (dbData.invoices) merged.invoices = dbData.invoices;
    if (dbData.orders) merged.orders = dbData.orders;
    if (dbData.nextBarcode) merged.meta = { ...(merged.meta || {}), nextBarcode: dbData.nextBarcode };
    if (dbData.nextInvoiceCounter) merged.meta = { ...(merged.meta || {}), nextInvoiceCounter: dbData.nextInvoiceCounter };
    if (dbData.nextPaymentCounter) merged.meta = { ...(merged.meta || {}), nextPaymentCounter: dbData.nextPaymentCounter };
    const direct = {
      products: 'products', invoices: 'invoices', orders: 'orders', payments: 'payments',
      customers: 'customers', suppliers: 'suppliers', discounts: 'discounts',
      returns: 'returns', transfers: 'transfers', supplierReturns: 'supplierReturns',
      routeDocs: 'routeDocs', companies: 'companies', employees: 'employees',
      attendance: 'attendance',
    };
    const zmt = {
      zmt_customers: 'customers', zmt_suppliers: 'suppliers', zmt_payments: 'payments',
      zmt_returns: 'returns', zmt_supplierReturns: 'supplierReturns', zmt_transfers: 'transfers',
      zmt_discounts: 'discounts', zmt_orders: 'orders', zmt_companies: 'companies',
      zmt_employees: 'employees', zmt_attendance: 'attendance', zmt_routeDocs: 'routeDocs',
    };
    Object.keys(direct).forEach(k => { if (data[k]) merged[direct[k]] = data[k]; });
    Object.keys(zmt).forEach(k => { if (data[k]) merged[zmt[k]] = data[k]; });
    if (data.meta) merged.meta = { ...(merged.meta || {}), ...data.meta };
    return merged;
  }

  const _IMPORT_SETTINGS_SKIP = [
    'zmt_db', 'zmt_customers', 'zmt_suppliers', 'zmt_payments', 'zmt_returns',
    'zmt_transfers', 'zmt_discounts', 'zmt_orders', 'zmt_companies',
    'zmt_employees', 'zmt_attendance', 'zmt_supplierReturns', 'zmt_routeDocs',
    'zmt_audit_logs',
  ].concat(_EXCLUDE_KEYS);

  function _applyBackupSettings(backup) {
    const data = (backup && backup.data) || {};
    Object.keys(data).forEach(key => {
      if (key.indexOf('zmt_') !== 0 || _IMPORT_SETTINGS_SKIP.indexOf(key) !== -1) return;
      const value = data[key];
      try {
        localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
      } catch (e) { /* non-fatal setting */ }
    });
  }

  async function _applyBackup(backup, opts) {
    if (typeof DB === 'undefined' || !DB || typeof DB.importAll !== 'function') throw new Error('قاعدة البيانات غير جاهزة');
    if (typeof DB.waitForReady === 'function') await DB.waitForReady();
    const payload = _backupToDbPayload(backup);
    // DB.importAll() ends with _triggerCloudSync(). Suppress that one echo so a
    // downloaded version is never immediately re-uploaded as "local" data.
    window.__zmtCloudImporting = true;
    try {
      await DB.importAll(payload, opts || { mergeNewer: true });
      _applyBackupSettings(backup);
    } finally {
      window.__zmtCloudImporting = false;
    }
  }

  function _noticeText(key, fallback) {
    try {
      const v = (typeof window.t === 'function') ? window.t(key) : '';
      return v || fallback;
    } catch (e) { return fallback; }
  }

  function _rememberUndo(snapshot, rev) {
    const token = 'undo-' + (++_noticeSeq) + '-' + Date.now().toString(36);
    _undos[token] = { snapshot, rev, ts: Date.now() };
    const ids = Object.keys(_undos);
    while (ids.length > 3) { delete _undos[ids.shift()]; }
    return token;
  }

  async function undoSilentImport(token) {
    const rec = token && _undos[token];
    if (!rec) return { success: false, reason: 'expired' };
    delete _undos[token];
    try {
      await _applyBackup({ data: rec.snapshot, storeCode: getStoreCode() }, { mergeNewer: false });
      _setBaseline(rec.rev, dataHash(collectAllData()));
      _setSilentStatus('undone');
      _emitCloudNotice('success', _noticeText('connection.silentUndone', 'تم التراجع عن الاستيراد.'));
      return { success: true };
    } catch (e) {
      _emitCloudNotice('error', e.message);
      return { success: false, error: e.message };
    }
  }

  async function restorePreviousBackup() {
    if (_isIsolatedCompany()) return { success: false, skipped: true, reason: 'company_profile' };
    if (isLanSubDevice()) return { success: false, skipped: true, reason: 'lan_sub' };
    await requireCloudToken();
    const activePath = getBackupPath();
    const previousPath = getPreviousBackupPath();
    let backup = null;
    try {
      backup = await _readBackupFile(previousPath, { strict: true, previous: true });
    } catch (e) {
      const cached = await _readCacheBlob();
      if (!cached) throw e;
      backup = await window._zmtParseBlob(cached);
      if (!backup || !backup.data) throw e;
    }
    if (!backup) throw new Error('لا توجد نسخة سابقة في السحابة');
    _validateBackupIdentity(backup);

    const snapshot = collectAllData();
    await _applyBackup(backup, { mergeNewer: false });
    let rev = '';
    try { rev = await _fetchBackupRevision(activePath); } catch (e) {}
    _setBaseline(rev, dataHash(collectAllData()));
    const undoToken = _rememberUndo(snapshot, rev);
    _setSilentStatus('previous_restored', previousPath);
    _emitCloudNotice('success', _noticeText('connection.previousRestored', 'تمت استعادة النسخة السابقة.'), { undoToken });
    return { success: true, path: previousPath, undoToken };
  }

  async function resolveCloudConflict(action, token) {
    const rec = token && _conflicts[token];
    if (!rec) return { success: false, reason: 'expired' };
    delete _conflicts[token];
    const choice = String(action || '');
    try {
      if (choice === 'keep') {
        _setBaseline(rec.rev, rec.localHash);
        _setSilentStatus('kept_local');
        _emitCloudNotice('info', _noticeText('connection.conflictKept', 'تم الإبقاء على البيانات الحالية.'));
        return { success: true, action: 'keep' };
      }
      if (choice === 'import' || choice === 'previous') {
        const snapshot = rec.snapshot;
        const backup = choice === 'previous' ? await _readBackupFile(getPreviousBackupPath(), { strict: true, previous: true }) : rec.backup;
        if (!backup) throw new Error('لا توجد نسخة سابقة في السحابة');
        _validateBackupIdentity(backup);
        await _applyBackup(backup, { mergeNewer: false });
        _setBaseline(rec.rev, dataHash(collectAllData()));
        const undoToken = _rememberUndo(snapshot, rec.rev);
        _setSilentStatus(choice === 'previous' ? 'previous_restored' : 'imported');
        _emitCloudNotice('success',
          _noticeText(choice === 'previous' ? 'connection.previousRestored' : 'connection.silentImported',
            choice === 'previous' ? 'تمت استعادة النسخة السابقة.' : 'تم استيراد نسخة السحابة.'),
          { undoToken });
        return { success: true, action: choice, undoToken };
      }
      return { success: false, reason: 'unknown_action' };
    } catch (e) {
      _emitCloudNotice('error', e.message);
      return { success: false, error: e.message };
    }
  }

  // One in-flight check only. Online events, the boot hook and the interval can
  // all fire together without stacking downloads or DB imports.
  // Called after an explicit manual restore so the next silent check does not
  // mistake "we just wrote the cloud data locally" for a local/cloud conflict.
  async function markCloudBaseline(path) {
    let rev = '';
    try { rev = await _fetchBackupRevision(path || getBackupPath()); } catch (e) {}
    _setBaseline(rev, dataHash(collectAllData()));
    return { rev, hash: dataHash(collectAllData()) };
  }

  async function silentSync(options) {
    if (_isIsolatedCompany()) return { skipped: true, reason: 'company_profile' };
    if (isLanSubDevice()) return { skipped: true, reason: 'lan_sub' };
    if (!isCloudConnected()) return { skipped: true, reason: 'offline' };
    if (!isSilentImportEnabled() && !(options && options.force)) return { skipped: true, reason: 'disabled' };
    if (_silentSyncPromise) return _silentSyncPromise;
    if (window.__zmtCloudUploading) return { skipped: true, reason: 'uploading' };

    _silentSyncPromise = (async () => {
      try {
        const path = getBackupPath();
        const rev = await _fetchBackupRevision(path);
        if (!rev) return { skipped: true, reason: 'no_revision' };
        let storedRev = '';
        let baselineHash = '';
        try {
          storedRev = localStorage.getItem(CLOUD_REV_KEY) || '';
          baselineHash = localStorage.getItem(CLOUD_HASH_KEY) || '';
        } catch (e) {}
        if (rev === storedRev) return { skipped: true, reason: 'unchanged' };

        const backup = _validateBackupIdentity(await _readBackupFile(path, { strict: true }));
        const summary = (DB && typeof DB.getSummary === 'function') ? DB.getSummary() : null;
        const hasLocalRows = !!(summary && (summary.products || summary.invoices || summary.customers || summary.suppliers || summary.orders));
        const localHash = dataHash(collectAllData());
        const baselineLocalRev = (() => { try { return parseInt(localStorage.getItem(CLOUD_LOCAL_REV_KEY) || '0', 10) || 0; } catch (e) { return 0; } })();
        const localChanged = (baselineLocalRev && baselineLocalRev !== _currentLocalRev()) ||
          _localChangedSinceBaseline(storedRev, rev, baselineHash, localHash, hasLocalRows);

        if (localChanged) {
          // Option B: the cloud is newer BUT this device also changed — never
          // overwrite local. Show a compact, non-blocking three-way notice.
          const token = 'conflict-' + (++_noticeSeq) + '-' + Date.now().toString(36);
          _conflicts[token] = { rev, backup, localHash, snapshot: collectAllData(), ts: Date.now() };
          const ids = Object.keys(_conflicts);
          while (ids.length > 3) { delete _conflicts[ids.shift()]; }
          _setSilentStatus('conflict', rev);
          _emitCloudNotice('conflict',
            _noticeText('connection.silentConflict', 'السحابة تحتوي على نسخة أحدث وهذا الجهاز به تغييرات لم تُرفع.'),
            { conflictToken: token });
          return { conflict: true, token };
        }

        const snapshot = collectAllData();
        await _applyBackup(backup, { mergeNewer: true });
        _setBaseline(rev, dataHash(collectAllData()));
        const undoToken = _rememberUndo(snapshot, rev);
        _setSilentStatus('imported', rev);
        _emitCloudNotice('success', _noticeText('connection.silentImported', 'تم تحديث البيانات من السحابة.'), { undoToken });
        return { imported: true, rev, undoToken };
      } catch (e) {
        _setSilentStatus('error', (e && e.message) || String(e));
        console.warn('[Cloud] silent import skipped:', e.message);
        return { skipped: true, reason: 'error', error: (e && e.message) || String(e) };
      }
    })();
    try { return await _silentSyncPromise; } finally { _silentSyncPromise = null; }
  }

  function startSilentImport() {
    if (_isIsolatedCompany() || !isSilentImportEnabled()) return;
    if (_silentImportTimer) clearInterval(_silentImportTimer);
    _silentImportTimer = setInterval(() => { silentSync(); }, SILENT_IMPORT_MS);
    if (_silentBootTimer) clearTimeout(_silentBootTimer);
    _silentBootTimer = setTimeout(() => { silentSync(); }, SILENT_IMPORT_BOOT_DELAY_MS);
  }

  function stopSilentImport() {
    if (_silentImportTimer) { clearInterval(_silentImportTimer); _silentImportTimer = null; }
    if (_silentBootTimer) { clearTimeout(_silentBootTimer); _silentBootTimer = null; }
  }

  async function uploadBackupForStore(targetCode, targetStoreType, targetParentCode) {
    if (_isIsolatedCompany()) return { success: true, skipped: true, reason: 'company_profile' };
    await requireCloudToken();
    const supabase = getClient();
    if (!supabase) throw new Error('Supabase غير متصل');

    if (isLanSubDevice()) return { success: true, skipped: true, reason: 'lan_sub' };

    await ensureBucket();

    let path;
    if (targetStoreType === 'branch') {
      const parent = targetParentCode || targetCode;
      path = `${parent}/${targetCode}_backup.json`;
    } else {
      path = `${targetCode}/${targetCode}_backup.json`;
    }

    const dbExport = DB.exportAll();
    // Never drop a product/invoice from the backup just because it lacks a
    // storeId (created in guest/offline mode). Such records are carried along and
    // stamped with the target store in the uploaded copy so nothing is lost.
    const storeProducts = (dbExport.products || [])
      .filter(p => p.storeId === targetCode || !p.storeId)
      .map(p => (!p.storeId ? Object.assign({}, p, { storeId: targetCode }) : p));
    const storeInvoices = (dbExport.invoices || [])
      .filter(inv => inv.storeId === targetCode || !inv.storeId)
      .map(inv => (!inv.storeId ? Object.assign({}, inv, { storeId: targetCode }) : inv));

    const storeData = {
      zmt_db: {
        products: storeProducts,
        invoices: storeInvoices,
        nextBarcode: dbExport.meta.nextBarcode || 100000,
      },
    };

    storeData.zmt_transfers = (dbExport.transfers || []).filter(t => t.fromCode === targetCode || t.toCode === targetCode);

    // Filter payments to those belonging to the target store. Payments don't
    // carry a storeId of their own, so they are scoped through the record they
    // reference: the invoice, customer or supplier they belong to. Any payment
    // with no linking record is guest/offline data and is carried along (and,
    // like products/invoices, never silently dropped).
    const storeInvoiceIds = new Set((dbExport.invoices || [])
      .filter(inv => !inv.storeId || inv.storeId === targetCode)
      .map(inv => inv.id));
    const storeTransfers = (dbExport.transfers || [])
      .filter(t => t.fromCode === targetCode || t.toCode === targetCode);
    const storeTransferInvoiceIds = new Set(storeTransfers
      .map(t => t.invoiceId)
      .filter(Boolean));
    const storeCustomerIds = new Set((dbExport.customers || []).map(c => c.id));
    const storeSupplierIds = new Set((dbExport.suppliers || []).map(s => s.id));

    storeData.zmt_payments = (dbExport.payments || []).filter(p => {
      if (p.storeId) return p.storeId === targetCode;
      if (p.invoiceId) return storeInvoiceIds.has(p.invoiceId) || storeTransferInvoiceIds.has(p.invoiceId);
      if (p.customerId) return storeCustomerIds.has(p.customerId);
      if (p.supplierId) return storeSupplierIds.has(p.supplierId);
      return true; // guest/offline payment with no linkage
    });

    const storeUsers = JSON.parse(localStorage.getItem('zmt_users_' + targetCode) || '[]');
    storeData['zmt_users_' + targetCode] = storeUsers;

    const storeUsersMeta = JSON.parse(localStorage.getItem('zmt_users_meta_' + targetCode) || '{}');
    storeData['zmt_users_meta_' + targetCode] = storeUsersMeta;

    const payload = {
      version: 2,
      storeCode: targetCode,
      storeType: targetStoreType || 'branch',
      parentCode: targetParentCode || '',
      createdAt: new Date().toISOString(),
      storeName: localStorage.getItem('zmt_store_name') || '',
      data: storeData,
    };

    // Same fixed-partition mechanism as _uploadBackupOnce: full gzip, single file
    // when it fits, fixed overwritten-in-place parts when it does not.
    await _uploadPayload(path, payload);

    // Publish an inventory-only object (products, no orders/returns) for this
    // store so other network members can see its stock via the RLS
    // `%_inventory.json` rule. Non-fatal.
    try {
      const invPayload = {
        version: 2,
        storeCode: targetCode,
        storeType: targetStoreType || 'branch',
        updatedAt: new Date().toISOString(),
        products: storeProducts,
        meta: storeData.zmt_db ? storeData.zmt_db.meta || {} : {},
      };
      const invBlob = await _gzipBlob(invPayload);
      const invPath = targetStoreType === 'branch'
        ? `${targetParentCode || targetCode}/${targetCode}_inventory.json`
        : `${targetCode}/${targetCode}_inventory.json`;
      const invRes = await withTimeout(
        supabase.storage.from(BUCKET).upload(invPath, invBlob, {
          contentType: 'application/gzip',
          upsert: true,
          cacheControl: 'no-cache',
        }),
        INV_UPLOAD_TIMEOUT_MS,
        'انتهت مهلة رفع المخزون إلى السحابة'
      );
      if (invRes.error) console.warn('[Cloud] inventory upload skipped:', invRes.error.message);
    } catch (e) {
      console.warn('[Cloud] inventory upload skipped:', e.message);
    }

    return { success: true, path };
  }

  return {
    getConfig,
    saveConfig,
    getClient,
    ensureAccessToken: _obtainCloudToken,
    requireAccessToken: requireCloudToken,
    storeAccessToken: _storeCloudToken,
    clearAccessToken: _clearCloudToken,
    getStoreCode,
    getStoreType,
    getParentCode,
    getBackupPath,
    isStoreConfigured,
    isCloudConnected,
    hasValidCloudToken,
    hasData,
    collectAllData,
    uploadBackup,
    uploadBackupForStore,
    downloadBackup,
    pullCompaniesFromMain,
    applyRemoteCommands,
    pushLocalChange,
    getDesktopCommandsPath,
    requestStoreCode,
    registerBranch,
    listBranches,
    downloadBranchInventory,
    downloadStoreBackup,
    downloadStoreInventory,
    listAccessibleStores,
    isLicenseRevokedLocally,
    _canAccessStore,
    isLanSubDevice,
    startAutoSync,
    stopAutoSync,
    startCommandPolling,
    stopCommandPolling,
    getAutoSyncInterval,
    triggerSync,
    ensureBucket,
    // Silent import + two-version rollback
    getPreviousBackupPath,
    isSilentImportEnabled,
    setSilentImportEnabled,
    startSilentImport,
    stopSilentImport,
    silentSync,
    resolveCloudConflict,
    undoSilentImport,
    restorePreviousBackup,
    markCloudBaseline,
    prepareBackupForImport: _backupToDbPayload,
    applyBackupSettings: _applyBackupSettings,
    // Pure helpers exposed ONLY for the offline regression harness.
    _internals: {
      getBackupPath,
      getPreviousBackupPath,
      partPrefix: _partPrefix,
      previousPartPrefix: _previousPartPrefix,
      localChangedSinceBaseline: _localChangedSinceBaseline,
      validateBackupIdentity: _validateBackupIdentity,
      prepareBackupForImport: _backupToDbPayload,
      excludedSettingKeys: _EXCLUDE_KEYS.slice(),
    },
  };
})();
