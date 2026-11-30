// ZMT PIECE — product list panel regression suite
// Run: node renderer/tests/product-list-panel-verify.js
//
// Guards the display-settings action that opens a smart-search product grid:
// shared search engine, read-only identity columns, dynamic extra price fields,
// all-or-nothing batched save, RTL-aware arrow navigation and four languages.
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

const panelSrc = read('renderer/js/product-list-panel.js');
const dsSrc = read('renderer/js/display-settings.js');
const htmlSrc = read('renderer/index.html');
const appSrc = read('renderer/js/app.js');
const dbSrc = read('renderer/js/db.js');

// ---------- static wiring ----------
has(dsSrc, 'id="dsOpenProductList"', 'display settings has the product-list button');
has(dsSrc, 'window.ProductListPanel.open()', 'button opens the product list panel');
has(dsSrc, "setTxt('dsOpenProductListText', 'display.productList'", 'button label is translated');
has(dsSrc, 'window.ProductListPanel.refreshLabels()', 'panel labels follow the language switch');
has(htmlSrc, 'js/product-list-panel.js', 'panel script is loaded');
check(htmlSrc.indexOf('js/app.js') < htmlSrc.indexOf('js/product-list-panel.js'),
  'panel loads after app.js so the shared search helpers exist');

has(panelSrc, 'typeof productsMatchingQuery === \'function\'', 'search delegates to the shared engine');
has(panelSrc, 'productSearchScore(p.name, p.barcode, q, p.mark, p.reference, p.countryOfOrigin)', 'fallback uses the same scoring signature');
has(panelSrc, 'D.updateProductsBatch(result.updates)', 'all edits are saved in one batch');
has(panelSrc, 'updates.push({ id: id, changes: patch, patch: patch })', 'batch payload uses the DB changes contract');
has(panelSrc, 'if (result.errors.length)', 'invalid input aborts the whole batch');
has(panelSrc, 'ExtraPrices.fields()', 'extra price columns are dynamic');
has(panelSrc, 'ExtraPrices.priceOf(p, f.id)', 'extra price values come from the product record');
has(panelSrc, 'patch.realBuyPrice', 'manual buy-price edit still mirrors realBuyPrice');
has(panelSrc, "key === 'ArrowRight') ci = rtl ? Math.max(0, ci - 1)", 'horizontal arrow navigation is RTL-aware');
has(panelSrc, "key === 'ArrowUp' || key === 'ArrowDown'", 'vertical arrow navigation keeps the same field');
lacks(panelSrc, 'indexedDB', 'panel does not create or touch a DB table directly');
lacks(panelSrc, 'localStorage.setItem', 'panel persists only through the existing DB/ExtraPrices APIs');
has(dbSrc, 'updateProductsBatch(updates)', 'batched product update API still exists');

const displayBlock = appSrc.slice(appSrc.indexOf('/* ---- Display settings'), appSrc.indexOf("'قائمة المنتجات'") > 0 ? appSrc.indexOf('/* ---- Product list panel labels') : appSrc.length);
has(displayBlock, "productList: 'قائمة المنتجات'", 'display.productList label exists (arabic)');
const plBlock = appSrc.slice(appSrc.indexOf('/* ---- Product list panel labels'), appSrc.indexOf('/* ---- ', appSrc.indexOf('/* ---- Product list panel labels') + 10));
['title', 'search', 'manageFields', 'saved', 'invalid', 'count'].forEach((k) => {
  has(plBlock, k + ':', 'productList.' + k + ' is defined in all four languages');
});
['title: \'قائمة المنتجات\'', 'title: \'Product list\'', 'title: \'Liste des produits\'', 'title: \'产品列表\'']
  .forEach((needle) => has(appSrc, needle, 'four-language title: ' + needle));

// ---------- behavioural harness: execute the real panel module ----------
let searchCalls = 0;
const sandbox = {
  console, Math, JSON, String, Number, Object, Array, Date, parseFloat, parseInt, isFinite,
  setTimeout, clearTimeout,
  navigator: { language: 'ar' },
  document: { getElementById: () => null, addEventListener: () => {}, head: {}, body: {} },
  DB: {
    getProducts: () => [],
    updateProductsBatch: () => {},
    logSearch: () => {},
  },
  Auth: { isManager: () => true, canEdit: () => true },
  ExtraPrices: {
    fields: () => [{ id: 'x1', name: 'نصف جملة', color: '#fff' }],
    priceOf: (p, id) => (p.extraPrices && p.extraPrices[id]) || 0,
    cleanPriceMap: (map) => {
      const out = {};
      Object.keys(map || {}).forEach((k) => { if (map[k] > 0) out[k] = map[k]; });
      return out;
    },
  },
  BRANDS: { global: [], chinese: [] },
  fmtMoney: (n) => String(n),
  productsMatchingQuery: (list, q, cap) => { searchCalls++; return list.slice(0, cap).reverse(); },
  productSearchScore: () => 1,
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(panelSrc, sandbox, { filename: 'product-list-panel.js' });
const api = sandbox.window.ProductListPanel;
check(!!api && !!api._internals, 'panel exposes its pure helpers for verification');

const products = [
  { id: 'p1', name: 'فلتر بوس', reference: 'R1', mark: 'BOSCH', quantity: 12, buyPrice: 100, sellPrice: 150, wholesalePrice: 130, purchaseDiscountPct: 10, extraPrices: { keep: 9 } },
  { id: 'p2', name: 'فلتر مان', reference: 'R2', mark: 'MANN', quantity: 0, buyPrice: 80, sellPrice: 120, wholesalePrice: 100, extraPrices: {} },
];

const all = api._internals.filterProducts(products, '', 300);
eq(all.length, 2, 'empty query browses all products');
eq(all[0].id, 'p1', 'empty query keeps source order');

searchCalls = 0;
const found = api._internals.filterProducts(products, 'بوس', 300);
eq(searchCalls, 1, 'non-empty query calls the shared productsMatchingQuery engine');
eq(found[0].id, 'p2', 'shared engine result order is respected');

const byId = { p1: products[0], p2: products[1] };
const bad = api._internals.buildPatches({ 'p1|quantity': '-3' }, byId);
eq(bad.errors.length, 1, 'negative quantity is rejected');
eq(bad.updates.length, 0, 'no update is produced when validation fails');

const ok = api._internals.buildPatches({
  'p1|quantity': '7.9',
  'p1|buyPrice': '110.50',
  'p1|sellPrice': '165',
  'p1|wholesalePrice': '140',
  'p1|extra:x1': '155',
}, byId);
eq(ok.errors.length, 0, 'valid values pass validation');
eq(ok.updates.length, 1, 'edits to one product are grouped into one patch');
eq(ok.updates[0].changes.quantity, 7, 'quantity is an integer in the DB changes payload');
eq(ok.updates[0].changes.buyPrice, 110.5, 'buy price is rounded to two decimals');
eq(ok.updates[0].changes.realBuyPrice, 99.45, 'buy price keeps the realBuyPrice discount rule');
eq(ok.updates[0].changes.extraPrices.x1, 155, 'extra price field is written to extraPrices');
eq(ok.updates[0].changes.extraPrices.keep, 9, 'existing extra prices are preserved');
eq(ok.updates[0].patch, ok.updates[0].changes, 'harness alias points to the same patch object');

const mixed = api._internals.buildPatches({ 'p2|sellPrice': '12', 'p1|sellPrice': 'oops' }, byId);
eq(mixed.errors.length, 1, 'one bad cell is reported');
eq(mixed.updates.length, 1, 'the valid cell stays pending but the caller aborts the whole batch');

eq(api._internals.isRTL(), true, 'RTL detection follows isRTL()');
sandbox.isRTL = () => false;
vm.runInContext('window.isRTL = function(){ return false; };', sandbox);
eq(api._internals.isRTL(), false, 'LTR detection follows isRTL()');

console.log('\n============================================');
if (fail === 0) console.log('كل فحوص قائمة المنتجات نجحت — pass=' + pass + ' fail=0');
else { console.log('FAILED — pass=' + pass + ' fail=' + fail); process.exit(1); }
