/* ============================================================
   ZMT PIECE — قائمة المنتجات (Product List panel)
   ------------------------------------------------------------
   Opened from the display-settings action row. A read-mostly
   product grid with the SAME smart search engine used by the
   inventory and sales pages, inline editing of stock/prices
   (including the extra sale-price fields), one batched save and
   full arrow-key navigation.

   Design rules (kept deliberately strict):
     • No new DB table, no new localStorage settings. The only
       persisted state is produced by DB.updateProductsBatch()
       and by the existing ExtraPrices field manager.
     • Never re-implements search: productsMatchingQuery() from
       app.js is the single source of truth.
     • Read-only columns (name/reference/mark/brand) stay read-only.
     • Nothing is written until «حفظ التغييرات» is pressed, and
       validation failures abort the WHOLE batch (no partial save).
   ============================================================ */
(function () {
  'use strict';

  var MAX_ROWS = 300;          // windowed render: same cap style as sales
  var panel = null;
  var built = false;
  var searchTimer = null;
  var fieldTimer = null;
  var state = { query: '', visible: [], byId: {}, dirty: {}, count: 0 };

  function T(key, fb) {
    try {
      var v = (typeof window.t === 'function') ? window.t(key) : '';
      return v || fb || key;
    } catch (e) { return fb || key; }
  }

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function dbApi() {
    try { if (typeof DB !== 'undefined' && DB) return DB; } catch (e) { /* TDZ */ }
    return (typeof window !== 'undefined' && window.DB) ? window.DB : null;
  }

  function money(v) {
    var n = parseFloat(v) || 0;
    try {
      if (typeof fmtMoney === 'function') return fmtMoney(n);
      if (window && typeof window.fmtMoney === 'function') return window.fmtMoney(n);
    } catch (e) { /* non-fatal */ }
    return n.toFixed(2);
  }

  function canEdit() {
    try {
      return (typeof Auth !== 'undefined' && Auth) &&
        (typeof Auth.isManager === 'function' && Auth.isManager() ||
         typeof Auth.canEdit === 'function' && Auth.canEdit('inventory'));
    } catch (e) { return false; }
  }

  function fieldList() {
    try {
      if (typeof ExtraPrices !== 'undefined' && ExtraPrices && typeof ExtraPrices.fields === 'function') {
        return ExtraPrices.fields() || [];
      }
    } catch (e) { /* non-fatal */ }
    return [];
  }

  function isRTL() {
    try {
      if (typeof window.isRTL === 'function') return window.isRTL();
    } catch (e) { /* non-fatal */ }
    return String((window && window.__lang) || 'ar') === 'ar' ||
      /^(ar|fa|ur|he)\b/i.test((typeof navigator !== 'undefined' && navigator.language) || 'ar');
  }

  // Pure filter helper: <2 chars browses everything, >=2 chars goes through
  // app.js' shared smart search (Arabic folding, tokens, ranking, OOS last).
  function filterProducts(list, query, cap) {
    var limit = cap || MAX_ROWS;
    var q = String(query || '').trim();
    var all = Array.isArray(list) ? list : [];
    if (q.length < 2) return all.slice(0, limit);
    if (typeof productsMatchingQuery === 'function') return productsMatchingQuery(all, q, limit);
    // Fallback only used by the offline test harness (app.js absent).
    if (typeof productSearchScore !== 'function') return all.slice(0, limit);
    var scored = [];
    for (var i = 0; i < all.length; i++) {
      var p = all[i];
      if (!p) continue;
      var s = productSearchScore(p.name, p.barcode, q, p.mark, p.reference, p.countryOfOrigin);
      if (s > 0) scored.push({ p: p, s: s });
    }
    scored.sort(function (a, b) {
      return (((a.p.quantity || 0) <= 0) ? 1 : 0) - (((b.p.quantity || 0) <= 0) ? 1 : 0) || (b.s - a.s);
    });
    return scored.slice(0, limit).map(function (x) { return x.p; });
  }

  function brandName(p) {
    if (!p || !p.brandId) return '-';
    try {
      if (typeof BRANDS !== 'undefined' && BRANDS) {
        var list = (BRANDS.global || []).concat(BRANDS.chinese || []);
        for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === p.brandId) return list[i].name || p.brandId;
      }
    } catch (e) { /* non-fatal */ }
    return p.brandId;
  }

  var COLS = [
    { key: 'quantity', label: 'inventory.col4', fb: 'الكمية' },
    { key: 'buyPrice', label: 'inventory.col5', fb: 'سعر الشراء' },
    { key: 'sellPrice', label: 'inventory.col6', fb: 'سعر البيع' },
    { key: 'wholesalePrice', label: 'quickEntry.wholesalePrice', fb: 'سعر البيع بالجملة' }
  ];

  function editableInput(p, key, value, col, editable, row) {
    var dkey = p.id + '|' + key;
    var pending = Object.prototype.hasOwnProperty.call(state.dirty, dkey);
    var shown = pending ? state.dirty[dkey] : value;
    if (!editable) return '<span class="plp-val">' + esc(shown == null ? '' : shown) + '</span>';
    return '<input type="text" inputmode="decimal" dir="ltr" class="plp-input' + (pending ? ' is-dirty' : '') + '"' +
      ' data-plp-id="' + esc(p.id) + '" data-plp-field="' + esc(key) + '" data-row="' + row + '" data-col="' + col + '"' +
      ' value="' + esc(shown == null ? '' : shown) + '">';
  }

  function renderRows() {
    var body = panel && panel.querySelector('#plpBody');
    if (!body) return;
    var editable = canEdit();
    var fields = fieldList();
    state.count = 0;
    state.byId = {};
    var html = [];
    state.visible.forEach(function (p) {
      if (!p) return;
      state.byId[p.id] = p;
      var row = state.count++;
      html.push('<tr data-row="' + row + '">' +
        '<td class="plp-name" title="' + esc(p.name) + '">' + esc(p.name || '-') + '</td>' +
        '<td class="plp-mono">' + esc(p.reference || '-') + '</td>' +
        '<td>' + esc(p.mark || '-') + '</td>' +
        '<td>' + esc(brandName(p)) + '</td>' +
        '<td>' + editableInput(p, 'quantity', p.quantity, 0, editable, row) + '</td>' +
        '<td>' + editableInput(p, 'buyPrice', p.buyPrice, 1, editable, row) + '</td>' +
        '<td>' + editableInput(p, 'sellPrice', p.sellPrice, 2, editable, row) + '</td>' +
        '<td>' + editableInput(p, 'wholesalePrice', p.wholesalePrice, 3, editable, row) + '</td>');
      fields.forEach(function (f, i) {
        var v = 0;
        try { v = (typeof ExtraPrices.priceOf === 'function') ? ExtraPrices.priceOf(p, f.id) : 0; } catch (e) { v = 0; }
        html.push('<td>' + editableInput(p, 'extra:' + f.id, v || 0, 4 + i, editable, row) + '</td>');
      });
      html.push('</tr>');
    });
    body.innerHTML = html.join('');
    var head = panel.querySelector('#plpHead');
    if (head) {
      var cells = [
        '<th>' + esc(T('productList.name', 'المنتج')) + '</th>',
        '<th>' + esc(T('quickEntry.reference', 'المرجع')) + '</th>',
        '<th>' + esc(T('quickEntry.mark', 'المارك')) + '</th>',
        '<th>' + esc(T('inventory.col3', 'الماركة')) + '</th>'
      ];
      COLS.forEach(function (c) { cells.push('<th>' + esc(T(c.label, c.fb)) + '</th>'); });
      fields.forEach(function (f) { cells.push('<th style="color:' + esc(f.color) + '">' + esc(f.name) + '</th>'); });
      head.innerHTML = cells.join('');
    }
    var count = panel.querySelector('#plpCount');
    if (count) {
      count.textContent = T('productList.count', 'منتجات: %n').replace('%n', String(state.visible.length));
    }
    var empty = panel.querySelector('#plpEmpty');
    if (empty) empty.style.display = state.visible.length ? 'none' : 'block';
  }

  function refresh() {
    var D = dbApi();
    if (!D || typeof D.getProducts !== 'function') {
      state.visible = [];
      renderRows();
      return;
    }
    var all = D.getProducts() || [];
    state.visible = filterProducts(all, state.query, MAX_ROWS);
    renderRows();
  }

  function status(msg, isError) {
    var el = panel && panel.querySelector('#plpStatus');
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'plp-status' + (isError ? ' is-error' : '');
  }

  // Validation + patch building are pure so the regression suite can execute
  // them without a DOM. All-or-nothing: one bad cell rejects the whole batch.
  function buildPatches(dirty, byId) {
    var errors = [];
    var grouped = {};
    Object.keys(dirty || {}).forEach(function (key) {
      var sep = key.lastIndexOf('|');
      if (sep < 1) return;
      var id = key.slice(0, sep);
      var field = key.slice(sep + 1);
      var raw = String(dirty[key] == null ? '' : dirty[key]).trim();
      var n = parseFloat(raw);
      if (!raw || !isFinite(n) || n < 0) { errors.push({ id: id, field: field }); return; }
      n = Math.round(n * 100) / 100;
      (grouped[id] = grouped[id] || {})[field] = n;
    });
    var updates = [];
    Object.keys(grouped).forEach(function (id) {
      var p = byId[id];
      if (!p) return;
      var patch = {};
      var g = grouped[id];
      if (g.quantity != null) patch.quantity = Math.floor(g.quantity);
      ['buyPrice', 'sellPrice', 'wholesalePrice'].forEach(function (k) {
        if (g[k] != null) patch[k] = g[k];
      });
      // Mirror DB.updateProduct(): a manual buy-price edit keeps the real cost.
      if (patch.buyPrice != null && (parseFloat(p.buyPrice) || 0) !== patch.buyPrice) {
        var pct = Math.min(100, Math.max(0, parseFloat(p.purchaseDiscountPct) || 0));
        patch.realBuyPrice = Math.round(patch.buyPrice * (1 - pct / 100) * 100) / 100;
      }
      var extraKeys = Object.keys(g).filter(function (k) { return k.indexOf('extra:') === 0; });
      if (extraKeys.length) {
        var map = {};
        try { if (p.extraPrices && typeof p.extraPrices === 'object') map = Object.assign({}, p.extraPrices); } catch (e) { map = {}; }
        extraKeys.forEach(function (k) { map[k.slice(6)] = g[k]; });
        if (typeof ExtraPrices !== 'undefined' && ExtraPrices && typeof ExtraPrices.cleanPriceMap === 'function') {
          map = ExtraPrices.cleanPriceMap(map);
        }
        patch.extraPrices = map;
      }
      // DB.updateProductsBatch() destructures { id, changes }. Keep `patch`
      // as an alias only for the offline harness diagnostics.
      if (Object.keys(patch).length) updates.push({ id: id, changes: patch, patch: patch });
    });
    return { updates: updates, errors: errors };
  }

  function save() {
    var D = dbApi();
    if (!D || typeof D.updateProductsBatch !== 'function') {
      status(T('productList.unavailable', 'قاعدة البيانات غير متاحة حالياً.'), true);
      return;
    }
    if (!canEdit()) {
      status(T('common.noPermission', 'لا تملك صلاحية التعديل.'), true);
      return;
    }
    var result = buildPatches(state.dirty, state.byId);
    if (result.errors.length) {
      var badIds = {};
      result.errors.forEach(function (e) {
        badIds[e.id + '|' + e.field] = true;
        var input = panel && panel.querySelector('[data-plp-id="' + e.id + '"][data-plp-field="' + e.field + '"]');
        if (input) input.classList.add('is-invalid');
      });
      status(T('productList.invalid', 'هناك قيم غير صالحة؛ لم يُحفظ أي تعديل.'), true);
      return;
    }
    if (!result.updates.length) {
      status(T('productList.noChanges', 'لا توجد تغييرات للحفظ.'));
      return;
    }
    D.updateProductsBatch(result.updates);
    state.dirty = {};
    status(T('productList.saved', 'تم حفظ %n تعديلاً.').replace('%n', String(result.updates.length)));
    refresh();
  }

  // Grid navigation: vertical keeps the same field, horizontal walks the row.
  // In RTL the first column is visually on the right, so Right decrements.
  function navigate(input, key) {
    var rowEl = input.closest ? input.closest('tr[data-row]') : null;
    if (!rowEl || !panel) return;
    var cells = Array.prototype.slice.call(rowEl.querySelectorAll('input[data-plp-field]'));
    var ci = cells.indexOf(input);
    if (ci < 0) return;
    var rows = Array.prototype.slice.call(panel.querySelectorAll('#plpBody tr[data-row]'));
    var ri = rows.indexOf(rowEl);
    if (ri < 0) return;
    var field = input.getAttribute('data-plp-field');
    var rtl = isRTL();
    if (key === 'ArrowRight') ci = rtl ? Math.max(0, ci - 1) : Math.min(cells.length - 1, ci + 1);
    else if (key === 'ArrowLeft') ci = rtl ? Math.min(cells.length - 1, ci + 1) : Math.max(0, ci - 1);
    else if (key === 'ArrowUp') ri = Math.max(0, ri - 1);
    else if (key === 'ArrowDown') ri = Math.min(rows.length - 1, ri + 1);
    else return;
    var targetRow = rows[ri];
    if (!targetRow) return;
    var next = null;
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      next = targetRow.querySelector('[data-plp-field="' + field + '"]') || targetRow.querySelector('input[data-plp-field]');
    } else {
      next = targetRow.querySelectorAll('input[data-plp-field]')[ci] || null;
    }
    if (next) { next.focus(); if (next.select) next.select(); }
  }

  function injectStyle() {
    if (document.getElementById('plpStyle')) return;
    var s = document.createElement('style');
    s.id = 'plpStyle';
    s.textContent =
      '#plpOverlay{position:fixed;inset:0;z-index:1300;display:none;align-items:center;justify-content:center;background:rgba(15,23,42,.42);padding:16px}' +
      '#plpOverlay .plp-modal{width:min(1180px,98vw);max-height:92vh;display:flex;flex-direction:column;background:var(--surface,#fff);border-radius:12px;box-shadow:0 24px 70px rgba(0,0,0,.28);overflow:hidden}' +
      '#plpOverlay .plp-head{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--silver-300,#e5e7eb)}' +
      '#plpOverlay .plp-head h3{margin:0;font-size:16px;flex:1}' +
      '#plpOverlay .plp-tools{display:flex;gap:8px;align-items:center;padding:10px 16px;flex-wrap:wrap}' +
      '#plpOverlay .plp-search{flex:1;min-width:220px;padding:8px 10px;border:1px solid var(--silver-300,#d1d5db);border-radius:8px;font-size:14px}' +
      '#plpOverlay .plp-wrap{overflow:auto;flex:1;min-height:180px}' +
      '#plpOverlay table{border-collapse:collapse;width:100%;font-size:13px}' +
      '#plpOverlay th{position:sticky;top:0;background:var(--silver-100,#f3f4f6);text-align:start;padding:8px;white-space:nowrap;z-index:1}' +
      '#plpOverlay td{border-top:1px solid var(--silver-200,#e5e7eb);padding:5px 8px;white-space:nowrap}' +
      '#plpOverlay .plp-name{max-width:230px;overflow:hidden;text-overflow:ellipsis;font-weight:600}' +
      '#plpOverlay .plp-mono{font-family:monospace;direction:ltr;unicode-bidi:isolate}' +
      '#plpOverlay .plp-input{width:104px;padding:5px 6px;border:1px solid var(--silver-300,#d1d5db);border-radius:6px;text-align:right;font-size:13px;background:var(--surface,#fff);color:inherit}' +
      '#plpOverlay .plp-input.is-dirty{border-color:#f59e0b;background:rgba(245,158,11,.09)}' +
      '#plpOverlay .plp-input.is-invalid{border-color:#dc2626;background:rgba(220,38,38,.08)}' +
      '#plpOverlay .plp-input:focus{outline:2px solid #2563eb66;border-color:#2563eb}' +
      '#plpOverlay .plp-empty{padding:22px;text-align:center;opacity:.7}' +
      '#plpOverlay .plp-foot{display:flex;align-items:center;gap:8px;padding:10px 16px;border-top:1px solid var(--silver-300,#e5e7eb)}' +
      '#plpOverlay .plp-status{flex:1;font-size:12px;opacity:.85}' +
      '#plpOverlay .plp-status.is-error{color:#dc2626;font-weight:600}';
    document.head.appendChild(s);
  }

  function build() {
    if (built) return;
    built = true;
    injectStyle();
    panel = document.createElement('div');
    panel.className = 'modal-overlay';
    panel.id = 'plpOverlay';
    panel.innerHTML =
      '<div class="plp-modal" role="dialog" aria-modal="true" aria-labelledby="plpTitle">' +
        '<div class="plp-head"><h3 id="plpTitle">' + esc(T('productList.title', 'قائمة المنتجات')) + '</h3>' +
          '<button type="button" class="modal-close" id="plpClose" title="' + esc(T('common.close', 'إغلاق')) + '">&times;</button></div>' +
        '<div class="plp-tools">' +
          '<input id="plpSearch" class="plp-search" type="search" dir="auto" placeholder="' + esc(T('productList.search', 'ابحث بالاسم أو المرجع أو المارك أو الباركود…')) + '">' +
          '<span id="plpCount" class="plp-count"></span>' +
          '<button type="button" class="btn btn-sm" id="plpFields"><i class="fas fa-tags"></i> ' + esc(T('productList.manageFields', 'حقول الأسعار')) + '</button>' +
        '</div>' +
        '<div class="plp-wrap"><table><thead><tr id="plpHead"></tr></thead><tbody id="plpBody"></tbody></table>' +
          '<div id="plpEmpty" class="plp-empty">' + esc(T('productList.empty', 'لا توجد منتجات')) + '</div></div>' +
        '<div class="plp-foot"><span id="plpStatus" class="plp-status"></span>' +
          '<button type="button" class="btn" id="plpCancel">' + esc(T('common.cancel', 'إلغاء')) + '</button>' +
          '<button type="button" class="btn btn-primary" id="plpSave">' + esc(T('display.save', 'حفظ التغييرات')) + '</button></div>' +
      '</div>';
    document.body.appendChild(panel);

    panel.addEventListener('mousedown', function (e) { if (e.target === panel) close(); });
    panel.querySelector('#plpClose').addEventListener('click', close);
    panel.querySelector('#plpCancel').addEventListener('click', close);
    panel.querySelector('#plpSave').addEventListener('click', save);
    panel.querySelector('#plpFields').addEventListener('click', function () {
      if (typeof openExtraPriceFieldsModal === 'function') openExtraPriceFieldsModal();
    });
    panel.querySelector('#plpSearch').addEventListener('input', function (e) {
      clearTimeout(searchTimer);
      var q = e.target.value;
      searchTimer = setTimeout(function () {
        state.query = q;
        try {
          var D = dbApi();
          if (D && typeof D.logSearch === 'function') D.logSearch({ context: 'product-list', query: q });
        } catch (e2) { /* non-fatal */ }
        refresh();
      }, 150);
    });
    panel.querySelector('#plpBody').addEventListener('input', function (e) {
      var el = e.target;
      if (!el || !el.getAttribute || !el.getAttribute('data-plp-field')) return;
      var key = el.getAttribute('data-plp-id') + '|' + el.getAttribute('data-plp-field');
      state.dirty[key] = el.value;
      el.classList.remove('is-invalid');
      el.classList.add('is-dirty');
      status(T('productList.unsaved', 'لديك تغييرات غير محفوظة.'));
    });
    panel.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        var el = e.target;
        if (!el || !el.getAttribute || !el.getAttribute('data-plp-field')) return;
        e.preventDefault();
        navigate(el, e.key);
      } else if (e.key === 'Enter' && e.target && e.target.getAttribute && e.target.getAttribute('data-plp-field')) {
        e.preventDefault();
        navigate(e.target, isRTL() ? 'ArrowLeft' : 'ArrowRight');
      }
    });
    // The inventory field manager emits this after saving a field set.
    document.addEventListener('zmt:extra-prices-changed', function () { if (panel && panel.style.display !== 'none') refresh(); });
  }

  function open() {
    build();
    if (!panel) return;
    state.query = '';
    state.dirty = {};
    var search = panel.querySelector('#plpSearch');
    if (search) search.value = '';
    var title = panel.querySelector('#plpTitle');
    if (title) title.textContent = T('productList.title', 'قائمة المنتجات');
    var saveBtn = panel.querySelector('#plpSave');
    if (saveBtn) { saveBtn.textContent = T('display.save', 'حفظ التغييرات'); saveBtn.disabled = !canEdit(); }
    var fieldsBtn = panel.querySelector('#plpFields');
    if (fieldsBtn) fieldsBtn.disabled = !canEdit();
    status('');
    refresh();
    panel.style.display = 'flex';
    if (search) search.focus();
  }

  function close() {
    if (!panel || panel.style.display === 'none') return;
    state.dirty = {};
    panel.style.display = 'none';
  }

  function refreshLabels() {
    if (!panel) return;
    var title = panel.querySelector('#plpTitle');
    if (title) title.textContent = T('productList.title', 'قائمة المنتجات');
    var search = panel.querySelector('#plpSearch');
    if (search) search.placeholder = T('productList.search', 'ابحث بالاسم أو المرجع أو المارك أو الباركود…');
    var save = panel.querySelector('#plpSave');
    if (save) save.textContent = T('display.save', 'حفظ التغييرات');
    var fields = panel.querySelector('#plpFields');
    if (fields) fields.innerHTML = '<i class="fas fa-tags"></i> ' + esc(T('productList.manageFields', 'حقول الأسعار'));
    refresh();
  }

  window.ProductListPanel = {
    open: open,
    close: close,
    refreshLabels: refreshLabels,
    // Exposed ONLY for the offline regression harness; the app never uses them.
    _internals: {
      filterProducts: filterProducts,
      buildPatches: buildPatches,
      navigate: navigate,
      isRTL: isRTL
    }
  };
})();
