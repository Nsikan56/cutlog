/* Cut Log — free calorie & protein tracker.
   Data is saved on the phone first (works offline), then synced to Firebase when signed in. */
'use strict';
/* The page and this script must come from the same update; if a cached copy is mixed in, reload once */
const APP_V = '155';
(() => {
  const htmlV = document.querySelector('meta[name="app-v"]')?.content;
  if (htmlV && htmlV !== APP_V) {
    let tried = false; try { tried = sessionStorage.getItem('cl-v') === htmlV + APP_V; sessionStorage.setItem('cl-v', htmlV + APP_V); } catch (e) {}
    if (!tried) {
      const go = () => location.reload();
      (window.caches ? caches.keys().then(ks => Promise.all(ks.map(k => caches.delete(k)))) : Promise.resolve()).then(go, go);
      throw new Error('Cut Log: updating');
    }
  }
})();

const KEY = 'cutlog.v1';
const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
const FB = 'https://www.gstatic.com/firebasejs/10.14.1/';
const OFF = 'https://world.openfoodfacts.org';
const RING_C = 2 * Math.PI * 52;

/* ---------- helpers ---------- */
const $ = id => document.getElementById(id);
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayIso = () => iso(new Date());
const parseIso = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const shift = (s, n) => { const d = parseIso(s); d.setDate(d.getDate() + n); return iso(d); };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const r1 = n => Math.round(n * 10) / 10;
/* v62: protein in How much? keeps one decimal up to 30 g, so it matches the per-100 g line above it (22.6, not 23) */
const fmtP = g => (g >= 9.95 && g < 29.95 ? String(r1(g)) : fmtG(g)) + 'g';
const fmtG = g => { if (!(g > 0)) return '0'; if (g >= 9.95) return String(Math.round(g)); const v = Math.round(g * 10) / 10; return v === 0 ? '<0.1' : String(v); };
const fmtQty = q => (Math.round(q * 100) / 100).toString();
const icon = id => `<svg><use href="#${id}"/></svg>`;
/* ---------- motion helpers ---------- */
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
const easeOut = t => 1 - Math.pow(1 - t, 3);
function animateNum(el, to, fmt = n => Math.round(n).toLocaleString(), ms = 550) {
  const from = el._v ?? 0; el._v = to;
  cancelAnimationFrame(el._raf);
  if (REDUCED || from === to) { el.textContent = fmt(to); return; }
  const t0 = performance.now();
  const step = now => { const p = Math.min(1, (now - t0) / ms); el.textContent = fmt(from + (to - from) * easeOut(p)); if (p < 1) el._raf = requestAnimationFrame(step); };
  el._raf = requestAnimationFrame(step);
}
/* v54: every dropdown (<details>) glides open and shut instead of snapping. The open attribute is set at the start of opening
   and removed at the end of closing, so 'toggle' listeners and saved open/closed states work as before. */
const EASE_OUT = 'cubic-bezier(.2,.8,.2,1)';
function smoothDetails(e) {
  const s = e.target.closest('summary'), d = s && s.parentElement;
  if (!d || d.tagName !== 'DETAILS' || REDUCED || typeof d.animate !== 'function') return;
  e.preventDefault();
  const from = d.getBoundingClientRect().height, opening = !d.open || d.classList.contains('shut');
  if (d._anim) { d._anim.cancel(); d._anim = null; }
  d.classList.remove('shut', 'opening');
  d.open = opening; const to = d.getBoundingClientRect().height;   // measure the end size without painting
  d.open = true; d.classList.add(opening ? 'opening' : 'shut'); d.style.overflow = 'hidden';
  const a = d._anim = d.animate({ height: [from + 'px', to + 'px'] }, { duration: opening ? 340 : 260, easing: EASE_OUT });
  a.onfinish = () => { d._anim = null; d.style.overflow = ''; d.classList.remove('opening', 'shut'); if (!opening) d.open = false; };
}
document.addEventListener('click', smoothDetails);
function replay(el, cls) { if (!el || REDUCED) return; el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); }
/* light haptic tap: iOS 18 gives a tick when a switch-style checkbox toggles */
const hapticEl = (() => { const l = document.createElement('label'); l.ariaHidden = 'true'; l.style.cssText = 'position:fixed;left:-9999px;opacity:0;pointer-events:none';
  const i = document.createElement('input'); i.type = 'checkbox'; i.setAttribute('switch', ''); l.appendChild(i); document.body.appendChild(l); return l; })();
function haptic() { try { if (navigator.vibrate) navigator.vibrate(12); else hapticEl.click(); } catch (e) {} }

function loadScript(src) {
  return new Promise((ok, fail) => {
    if ([...document.scripts].some(s => s.src === src)) return ok();
    const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = fail; document.head.appendChild(s);
  });
}

/* ---------- state ---------- */
function seed() {
  return {
    v: 1,
    targets: { calLo: 2000, calHi: 2300, protein: 150, goal: null, mode: 'lose' },
    meals: [], foods: [], recent: [], log: {}, weights: {}, slotPref: {},
    onboarded: false, name: '', startWeight: null, milestones: {}, msInit: false, scale: 'daily', waist: {}, units: 'imperial',
    stamps: { meta: 0, days: {} },   // last-change time per synced document
    dirty: [],                       // documents waiting to upload: 'meta' or 'd:YYYY-MM-DD'
  };
}
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (s && s.v === 1) {
      const st = Object.assign(seed(), s);
      st.stamps = Object.assign({ meta: 0, days: {} }, s.stamps || {});
      st.dirty = Array.isArray(s.dirty) ? s.dirty : [];
      if (s.onboarded === undefined) st.onboarded = true;   // saved before setup existed = already set up
      st.slotPref ||= {}; st.milestones ||= {}; st.waist ||= {};
      st.targets = Object.assign({ mode: 'lose' }, st.targets);   // the app began as a cutting app
      return st;
    }
  } catch (e) { /* fall through */ }
  return seed();
}
let S = load();
if (S.targets && !S.targets.rng) noteTargets();   // v115
if (histFix118()) { S.stamps.meta = Date.now(); markDirty('meta'); persist(); }   // v118: the range in use now, so the first change keeps the old one for past days
function applyTheme() {
  const c = S.theme || 'cobalt';
  if (c === 'cobalt') document.documentElement.removeAttribute('data-accent'); else document.documentElement.setAttribute('data-accent', c);
  document.querySelectorAll('#swatches .swatch').forEach(b => b.setAttribute('aria-pressed', b.dataset.c === c));
}
applyTheme();
function persist() {
  try { localStorage.setItem(KEY, JSON.stringify(S)); }
  catch (e) { toast('Could not save. Phone storage may be full.'); }
}
function markDirty(key) { if (!S.dirty.includes(key)) S.dirty.push(key); }
function touchDay(d) { S.stamps.days[d] = Date.now(); markDirty('d:' + d); persist(); scheduleFlush(); queueMicrotask(() => checkMilestones()); alertsKick(); }   // v91: weigh-ins too
function touchMeta() { noteTargets(); S.stamps.meta = Date.now(); markDirty('meta'); persist(); scheduleFlush(); if (!msBusy) queueMicrotask(() => checkMilestones()); }
function touchAll() {
  const now = Date.now();
  S.stamps.meta = now; markDirty('meta');
  new Set([...Object.keys(S.log), ...Object.keys(S.weights), ...Object.keys(S.waist || {})]).forEach(d => { S.stamps.days[d] = now; markDirty('d:' + d); });
  persist(); scheduleFlush();
}
let day = todayIso();

/* ---------- nutrition math ---------- */
/* v43: cooked food without a scale. Plate and bowl sizes, raw/cooked twins for staples, and oil added in cooking. */
const PLATE_HINT = {
  plate: { s: 'side plate, or a light helping', m: 'a normal dinner plate, not heaped', l: 'heaped, or a restaurant plate' },
  bowl: { s: 'small bowl, or half full', m: 'a normal bowl', l: 'a big bowl, or a restaurant bowl' },
};
const OIL = { none: { k: 0, t: 'None' }, little: { k: 40, t: 'A little', d: 'a little oil' }, lot: { k: 120, t: 'A lot', d: 'plenty of oil' } };
const oilKey = k => OIL[k] && k !== 'none' ? k : null;
/* the built-in food behind an entry's saved copy (older copies don't have the newer twin/cook fields) */
const baseOf = f => (f && f.source === 'built-in' && BUILTIN_FOODS.find(b => b.id === f.id && b.name === f.name)) || f;
const twinOf = f => {
  if (f?.cookOf) return S.foods.find(x => x.id === f.cookOf) || PKG_SEEN.get(f.cookOf) || null;   // v61: cooked -> the package (v63: even if not saved yet)
  const pp = pkgPair(f); if (pp) return cookedOf(f, pp);                          // v61: a package -> its cooked version
  const b = baseOf(f); return b?.twin ? BUILTIN_FOODS.find(x => x.name === b.twin) || null : null;
};
/* v61: Raw / Cooked for your own packaged foods. Package labels for meat, fish, rice, pasta and oats give the raw or dry
   food. Kan weighs his food after cooking, and cooked meat weighs less (it loses water) while the calories stay, so the
   label undercounts by about a quarter for ground chicken. A saved or scanned food whose name matches one of the built-in
   raw/cooked pairs gets the same switch: Raw weight (or Dry weight) is the package as it is, and Cooked scales every number
   per 100 g by how much that pair changes when cooked (ground chicken 140 -> 180 kcal, so x1.29; white rice 365 -> 130,
   so x0.36). Rice, pasta and oats must also have dry-food numbers (closer to the dry food than the cooked one), so a
   package that's already cooked (ready rice) never gets it. Cooked versions are made when needed, never saved as foods. */
const PKG_PAIRS = [
  [/\b(ground|minced) (chicken|turkey)\b|\b(chicken|turkey),? (ground|mince)|\b(poulet|dinde) hache|\bhache de (poulet|dinde)\b/, 'Ground chicken, extra lean (raw)'],   // v125: ground turkey too
  [/\b(ground|minced) beef\b|\bbeef,? (ground|mince)|\bboeuf hache|\bhache de boeuf\b/, 'Ground beef, extra lean (raw)'],
  [/\b(ground|minced) (pork|lamb|veal|goat)\b|\b(pork|lamb|veal),? (ground|mince)|\b(porc|agneau|veau) hache|\bhache de (porc|agneau|veau)\b/, 'groundfat'],   // v125
  [/\bchicken breasts?\b|\bpoitrines? de poulet\b|\bturkey breasts?\b|\bpoitrines? de dinde\b|\bchicken (tenders?|tenderloins?|cutlets?|fillets?|filets?|cubes?)\b|\bfilets? de poulet\b|\bescalopes? de (poulet|dinde)\b/, 'Chicken breast (raw)'],   // v125: turkey breast, tenders, cutlets
  [/\bthighs?\b|\bhauts? de cuisses?\b|\bdrumsticks?\b|\bpilons?\b|\bchicken legs?\b|\bcuisses? de poulet\b/, 'Chicken thigh, boneless skinless (raw)'],   // v125: thighs and drumsticks (dark meat)
  [/\b(turkey|dinde|dindon|dindonneau)\b/, 'Turkey, whole (raw, with skin)'],   // v145: any other raw turkey (a whole bird, wings, legs, a roast) uses the whole turkey pair (x1.32); ground turkey and turkey breast keep the chicken pairs above
  [/\bbasa\b|\bswai\b|\bpangasius\b/, 'Basa / swai fillet (raw)'],
  [/\bsalmon\b|\bsaumon\b/, 'Salmon, Atlantic (raw)'],
  [/\b(whiting|merlan|hake|pescada|merlu|merluza|cod|codfish|morue|cabillaud|haddock|aiglefin|pollock|pollack|goberge|tilapia|sole|flounder|plie|halibut|fletan|perch|perche|catfish|barbue|snapper|vivaneau|grouper|merou|croaker|corvina|mullet|mulet|swordfish|espadon|mahi|walleye|pickerel|turbot|monkfish|lotte|bream|dorade|sea bass|loup de mer|white ?fish|poisson blanc|fish fillets?|filets? de poisson|fish steaks?)\b/, 'Basa / swai fillet (raw)'],   // v125: lean white fish lose water like basa (USDA cod 82 -> 105, whiting 90 -> 116: about x1.29)
  [/\b(trout|truite|mackerel|maquereau|tuna|thon|sardines?|herring|hareng|arctic char|omble|sablefish|black cod|kingfish|bluefish|barracuda)\b/, 'oilyfish'],
  [/\b(shrimps?|prawns?|crevettes?|scampi|langoustines?)\b/, 'shrimp'],
  [/\b(pork|porc)\b/, 'pork'],
  [/\b(beef|boeuf|steaks?|sirloin|surlonge|striploin|contre[ -]filet|ribeye|rib eye|faux[ -]filet|filet mignon|flank|bavette|brisket|stewing|chuck|veal|veau|bison)\b/, 'beef'],
  [/\b(lamb|agneau|mutton|mouton|goat|chevreau|cabrito)\b/, 'beef'],
  [/\begg noodles?\b|\bnouilles aux oeufs\b/, 'eggnoodle'],
  [/\brice (noodles?|sticks?|vermicelli)\b|\bvermicell[ie]s?\b|\bnouilles de riz\b/, 'ricenoodle'],
  [/\bbrown rice\b|\briz (brun|complet)\b/, 'Brown rice (dry)'],
  [/\brice\b|\briz\b/, 'White rice (dry)'],
  [/\b(pasta|spaghetti|spaghettis|spaghettini|penne|macaroni|fusilli|linguine|rigatoni|rotini|fettuccine|farfalle|orzo|pates|coquillettes|noodles?|nouilles|udon|soba)\b/, 'Pasta (dry)'],
  [/\boats\b|\boatmeal\b|\bporridge\b|\bavoine\b|\bgruau\b/, 'Oats, rolled (dry)'],
  [/\bquinoa\b/, 'quinoa'],
  [/\bcouscous\b/, 'couscous'],
  [/\blentils?\b|\blentilles?\b/, 'lentils'],
  [/\bchick ?peas?\b|\bgarbanzos?\b|\bpois chiches?\b/, 'chickpeas'],
  [/\bbarley\b|\borge\b/, 'barley'],
  [/\bbulgu?r\b|\bboulgour\b/, 'bulgur'],
  [/\b(black|kidney|pinto|navy|white|red|mung|lima|cannellini|romano|great northern) beans?\b|\bharicots?\b|\bbeans?\b/, 'Black beans (dry)'],
];
/* v125: kinds with no built-in pair of their own (Kan, 22 Nov: his Atlantic whiting had no switch, "is there a way to have the app
   know when to add the switch"). Each is a typical raw (or dry) and cooked calories per 100 g, so Cooked = the package x cooked / raw.
   Meat loses about a quarter of its weight as water when cooked (yield about 0.75-0.8), fish and shrimp a bit less; fattier ground
   meat also loses fat with the water, so it changes less. Grains and pulses are USDA dry vs cooked. */
const PKG_KINDS = {
  groundfat: { state: 'raw', raw: 100, cooked: 115, cook: true },    // ground pork / lamb: x1.15 (fat drips off with the water)
  oilyfish: { state: 'raw', raw: 100, cooked: 120, cook: true },     // trout, mackerel, tuna steak: x1.2
  shrimp: { state: 'raw', raw: 100, cooked: 120, cook: true },       // shrimp and prawns: x1.2
  pork: { state: 'raw', raw: 100, cooked: 125, cook: true },         // pork chops, loin, tenderloin: x1.25
  beef: { state: 'raw', raw: 100, cooked: 130, cook: true },         // steak, stewing beef, lamb, goat: x1.3
  eggnoodle: { state: 'dry', raw: 384, cooked: 138, cup: 160 },
  ricenoodle: { state: 'dry', raw: 364, cooked: 108, cup: 176 },
  quinoa: { state: 'dry', raw: 368, cooked: 120, cup: 185 },
  couscous: { state: 'dry', raw: 376, cooked: 112, cup: 157 },
  lentils: { state: 'dry', raw: 352, cooked: 116, cup: 198 },
  chickpeas: { state: 'dry', raw: 378, cooked: 164, cup: 164 },
  barley: { state: 'dry', raw: 352, cooked: 123, cup: 157 },
  bulgur: { state: 'dry', raw: 342, cooked: 83, cup: 182 },
};
/* v77: Canadian packs often reach Open Food Facts under their French name (Kan's "Filets de saumon rose sauvage"), so names
   are matched in English and French. Accents are taken off first (haché -> hache, bœuf -> boeuf), and the French words for
   cooked, smoked, canned and so on keep ready-to-eat packs out, like the English ones. v125: also cured and made-up foods
   (bacon, ham, sausages, pies, wraps, broth, cheese...), canned fish words (flaked, in water) and salt cod. */
const PKG_NOT = /\b(cooked|roasted|grilled|smoked|canned|tinned|deli|sliced|nuggets?|breaded|fried|strips|cakes?|crackers?|crisps?|crispy|chips|cereal|milk|flour|bran|bars?|sauce|soup|pudding|salad|bowl|drink|granola|cookies?|vinegar|wine|oil|jerky|sushi|dinner|meal|kit|cuite?s?|roties?|rotis?|grillee?s?|fumee?s?|conserve|tranchee?s?|panee?s?|frite?s?|croustillante?s?|pepites|batonnets|galettes?|craquelins?|cereales?|lait|farine|son|barres?|soupe|pouding|salade|bol|boisson|biscuits?|vinaigre|vin|huile|repas|souper|trousse|bacon|ham|jambon|salami|pepperoni|wieners?|hot ?dogs?|pastrami|prosciutto|chorizo|lardons?|sausages?|saucisses?|saucissons?|corned|roast beef|rosbif|pies?|tourtieres?|pizzas?|wraps?|sandwich(es)?|burritos?|dumplings?|gyozas?|samosas?|empanadas?|lasagnas?|lasagnes?|stew|curry|chili|tikka|shawarma|kebabs?|souvlaki|broth|bouillon|stock|gravy|terrine|rillettes|spread|tartinade|popcorn|bites|cheese|fromage|yogh?o?urt|yogourt|creme|cream|flaked|emiettes?|pouch|in water|dans l'eau|stockfish|salted|salee?s?|bacalhau|bacalao|baked beans|refried|hummus|houmous|falafel|tempura|battered|crumbed|coated|enrobee?s?|rings?|cocktail)\b/;
const PKG_FAT_SALMON = 170;      // kcal per 100 g: under this the pack is wild or pink salmon, not fatty farmed Atlantic
const PKG_MAX_RAW = 320;         // v125: raw meat or fish over this per 100 g is cured, dried or mostly fat, so no switch
const pkgName = n => String(n || '').toLowerCase().replace(/œ/g, 'oe').normalize('NFD').replace(/[̀-ͯ]/g, '');
function pkgPair(f) {
  if (!f || NOT_SAVED.includes(f.source) || f.source === 'cooked' || f.cookOf || !(f.kcal100 > 0) || isCan(f)) return null;   // v149: drained beans are already cooked
  const low = String(f.name || '').toLowerCase(), nm = pkgName(low);
  if (PKG_NOT.test(nm) || /\bpâtés?\b|pâté/.test(low)) return null;    // pâté (meat spread) isn't pâtes (pasta)
  const hit = PKG_PAIRS.find(([re]) => re.test(nm)); if (!hit) return null;
  let raw, cooked, k;
  const kind = PKG_KINDS[hit[1]];
  if (kind) {        // v125: a kind with no built-in pair; made up here, never shown as a food of its own
    raw = { state: kind.state, kcal100: kind.raw, cook: !!kind.cook };
    cooked = { state: 'cooked', kcal100: kind.cooked, cook: !!kind.cook, cup: kind.cup };
    k = kind.cooked / kind.raw;
  } else {
    raw = BUILTIN_FOODS.find(x => x.name === hit[1]); cooked = raw && BUILTIN_FOODS.find(x => x.name === raw.twin);
    if (!cooked) return null;
  }
  if (raw.state === 'dry' && Math.abs(f.kcal100 - raw.kcal100) >= Math.abs(f.kcal100 - cooked.kcal100)) return null;   // already cooked
  if (raw.state === 'raw' && f.kcal100 > PKG_MAX_RAW) return null;   // v125
  /* v77: the built-in salmon pair is fatty farmed Atlantic (208 raw, 206 cooked: it loses fat as it loses water, so x0.99).
     Wild and pink salmon are lean and just lose water: USDA pink salmon 127 raw, 153 cooked (dry heat), so x1.2. */
  if (raw.name === 'Salmon, Atlantic (raw)' && f.kcal100 < PKG_FAT_SALMON) return { raw, cooked, k: 153 / 127 };
  return k ? { raw, cooked, k } : { raw, cooked };
}
const PKG_SEEN = new Map();   // v63: packs opened this session, so a just-scanned pack can be saved when it's logged as Cooked
function cookedOf(p, pp = pkgPair(p)) {
  if (!pp) return null;
  PKG_SEEN.set(p.id, p);
  const k = pp.k || pp.cooked.kcal100 / pp.raw.kcal100;
  const c = { id: p.id + '~cooked', cookOf: p.id, name: `${p.name} (cooked)`, source: 'cooked', state: 'cooked', kcal100: p.kcal100 * k, pro100: (p.pro100 || 0) * k };
  if (p.brand) c.brand = p.brand;
  if (pp.cooked.cook) c.cook = true;
  if (pp.cooked.cup) c.cup = pp.cooked.cup;
  const f100 = p.fib100 != null ? p.fib100 : p.fibServ != null && p.servingG ? p.fibServ / p.servingG * 100 : null;
  if (f100 != null) c.fib100 = f100 * k;
  if (hasMac(p)) { const per = (a, b) => p[a] != null ? p[a] : p[b] / p.servingG * 100;     // v84
    if (p.carb100 != null || p.servingG) { c.carb100 = per('carb100', 'carbServ') * k; c.fat100 = per('fat100', 'fatServ') * k; } }
  if (nsOk(p.nutri)) c.nutri = p.nutri;
  return c;
}
const stateOf = x => x.state || pkgPair(x)?.raw.state || 'raw';
/* the last time you logged this package, was it cooked? Then open it that way again */
const lastCooked = id => S.recent.find(r => r.food && (r.food.id === id || r.food.cookOf === id))?.food.cookOf === id;
/* v96: drinks (Kan, 6 Nov, his Silk almond & cashew drink: "measure liquids in ml too"). A food counts as a liquid when its
   serving is given in ml, L or fl oz (Open Food Facts' "250 ml"), a built-in is marked liquid, or its name says it's a drink
   (milk, juice, kefir... in English or French) without saying it's a powder, bar, cheese and so on. Packaged drinks' "per 100 g"
   numbers are really per 100 ml (labels list them per 250 ml), so 1 ml counts as 1 g, unless the food has its own density
   (milk 1.03, oil 0.92). */
const LIQ_NAME = /\b(milk|lait|juice|jus|beverage|boisson|drink|kefir|kombucha|lemonade|limonade|soda|cola|latte|coffee|cafe|broth|bouillon|smoothie|nectar|eggnog|zobo)\b/;
const LIQ_NOT = /\b(powder|poudre|chocolate|chocolat|bars?|barres?|cheese|fromage|ice cream|creme glacee|mix|cereal|cereales|cookies?|biscuits?|crackers?|bread|pain|beans?|grains?|ground|moulu|instant|pods?|capsules?|chips|candy|bonbons?)\b/;
const LIQ_SERV = /\d\s*(ml|cl|l|fl\.?\s*oz)\b/i;
function isLiquid(f) {
  if (!f || f.kcal100 == null || isCan(f)) return false;     // v149: canned beans are weighed drained, not poured
  if (f.liquid) return true;
  if (LIQ_SERV.test(f.servingLabel || '')) return true;
  const nm = pkgName(f.name); return LIQ_NAME.test(nm) && !LIQ_NOT.test(nm);
}
/* v104: a serving in mL is volume, not weight (Kan, 7 Nov: Halo Top Peanut Butter Swirl, 130 kcal per 3/4 cup (188 mL), was counted
   as 188 g, so 184 g on his scale came to 127 kcal instead of about 228). Ice cream and frozen desserts are about half air and
   whipped toppings mostly air, so they weigh much less than their volume. Estimated densities (g per mL): ice cream 0.55
   (Halo Top: 188 mL ≈ 105 g), whipped 0.3. Foods store servingMl (mL in one serving), dens (g per mL) and densEst (an
   estimate, not weighed); per-100 g numbers are always per 100 g of weight. */
const AIRY = [[/\b(ice ?cream|creme glacee|dessert glace|gelato|frozen (dessert|yog[h]?o?urt|treat)|yogourt glace|froyo|halo top)\b/, 0.56], [/\b(whipped|fouettee?|cool whip)\b/, 0.3]];
const airyDens = f => { const nm = pkgName(`${f?.name || ''} ${f?.brand || ''} ${f?.cats || ''}`); return AIRY.find(([re]) => re.test(nm))?.[1] || null; };
const ML_OF = s => { const m = /(\d{1,4}(?:[.,]\d+)?)\s*(ml|mℓ)\b/i.exec(s || ''); return m ? parseFloat(m[1].replace(',', '.')) : null; };
/* per 100 mL -> per 100 g, and the serving in mL with its estimated weight */
function airyApply(t, ml, d, label) {
  ['kcal100', 'pro100', 'fib100', 'carb100', 'fat100'].forEach(x => { if (t[x] != null) t[x] = Math.min(t[x] / d, x === 'kcal100' ? MAX_KCAL100 : 100); });
  t.servingMl = ml; t.servingG = Math.round(ml * d); t.dens = d; t.densEst = true; t.servingLabel = `${label || ml + ' mL'}, about ${t.servingG} g`;
}
/* a scanned ice cream saved before v104: its serving in mL was read as grams */
const airyOld = f => f?.source === 'scan' && !f.dens && f.servingG > 0 && f.kcal100 != null && ML_OF(f.servingLabel) === f.servingG && !!airyDens(f);
function airyFix(f) {
  if (!airyOld(f)) return;
  const saved = S.foods.find(x => x.id === f.id), ml = f.servingG, d = airyDens(f);
  [...new Set([f, saved])].forEach(t => { if (t && airyOld(t)) airyApply(t, ml, d, t.servingLabel); });
  touchMeta();
  setTimeout(() => { toast(`Fixed: serving about ${f.servingG} g`); setTimeout(() => offerRecount(f.id), 2700); }, 400);
}
/* v149: canned food you drain (Kan, 14 Dec 2026, Great Value dark red kidney beans, 540 mL can: 90 kcal and 6 g protein per ½ cup
   (125 mL), a serving that includes the liquid). Nearly all the calories are in the beans, so the whole can's numbers are spread over
   the drained beans: a 540 mL can drains to about 313 g (58%), so the beans are about 124 kcal per 100 g, not 72. Foods store canMl
   (the can's size), canG (drained grams in one can) and canEst (canG is the 58% estimate, not weighed). Their per-100 g numbers are
   per 100 g of drained beans; "g with liquid" is beans and liquid weighed together, straight from the can (about 1 g per mL). */
const CAN_DRAIN = 0.58, CAN_ML = 540;
const CAN_NAME = /\b(beans?|haricots?|feves?|chick ?peas?|pois chiches|garbanzos?|lentils?|lentilles|kidney|pinto|cannellini|romano|black[- ]eyed|corn|mais|peas|pois)\b/;
const CAN_NOT = /\b(baked|refried|soup|soupe|chili|sauce|dip|hummus|houmous|popcorn|chips|flakes|flocons|starch|fecule|syrup|sirop|oil|huile|creamed|cream|creme|dry|dried|secs?|seches?|flour|farine|snacks?|roasted|grilles?)\b/;
const canGuess = name => { const nm = pkgName(name); return CAN_NAME.test(nm) && !CAN_NOT.test(nm); };
const isCan = f => !!f && f.canMl > 0 && f.canG > 0 && f.kcal100 != null;
const canEstG = ml => Math.round(ml * CAN_DRAIN);
/* weighed the drained beans from one can: the whole can's numbers stay, spread over the new weight */
function canSetDrained(id, g) {
  const i = S.foods.findIndex(x => x.id === id), t0 = S.foods[i]; if (!t0 || !isCan(t0) || !(g > 0)) return null;
  const t = S.foods[i] = JSON.parse(JSON.stringify(t0)), k = t.canG / g;     // a new copy: entries logged before keep the food they had
  ['kcal100', 'pro100', 'fib100', 'carb100', 'fat100'].forEach(x => { if (t[x] != null) t[x] = Math.min(t[x] * k, x === 'kcal100' ? MAX_KCAL100 : 100); });
  if (t.servingG) t.servingG = Math.round(t.servingG / k * 10) / 10;
  t.canG = g; delete t.canEst; touchMeta(); return t;
}
const LIQ_UNITS = ['ml', 'floz'];
function unitsFor(f) {
  const u = [], can = isCan(f);
  if (can) {      // v149: drained first (you weigh the beans), then straight from the can, then the whole can
    u.push({ key: 'g', label: 'g drained', long: 'grams of beans, drained', g: 1 });
    u.push({ key: 'gl', label: 'g with liquid', long: 'grams of beans and liquid together, straight from the can', g: f.canG / f.canMl });
    u.push({ key: 'can', label: 'can', long: `the whole can, ${f.canMl} mL (about ${Math.round(f.canG)} g drained)`, g: f.canG });
  }
  if (f.kcalServ != null || f.servingG) u.push({ key: 'serving', label: 'serving', long: f.servingLabel ? `serving (${f.servingLabel})` : 'serving', g: f.servingG || null });
  const dish = f.piece && /^(plate|bowl)$/.test(f.pieceLabel || '');      // plates and bowls come in three sizes
  if (dish) u.push({ key: 'pieceS', label: `small ${f.pieceLabel}`, long: PLATE_HINT[f.pieceLabel].s, g: f.piece * 0.6 });
  if (f.piece) u.push({ key: 'piece', label: f.pieceLabel || 'piece', long: dish ? PLATE_HINT[f.pieceLabel].m : undefined, g: f.piece });
  if (dish) u.push({ key: 'pieceL', label: `large ${f.pieceLabel}`, long: PLATE_HINT[f.pieceLabel].l, g: f.piece * 1.5 });
  if (isLiquid(f)) {     // v96
    const d = f.dens || 1;
    u.push({ key: 'ml', label: 'ml', long: d === 1 ? 'millilitres' : `millilitres (${d} g per ml)`, g: d });
    u.push({ key: 'floz', label: 'fl oz', long: 'fluid ounce, about 30 ml', g: 29.57 * d });
    if (!f.cup && d >= 1) u.push({ key: 'cup', label: 'cup', long: 'cup, 250 ml', g: 250 * d });   // (not for oil)
  }
  if (f.kcal100 != null) {
    if (!can) u.push({ key: 'g', label: 'grams', g: 1 });
    // hand portions: no scale needed (fist ≈ 1 cup, so it uses the food's cup weight when known)
    u.push({ key: 'palm', label: 'palm', long: 'palm-sized, about 100 g', g: 100 });
    u.push({ key: 'fist', label: 'fist', long: 'fist-sized, about 1 cup', g: f.cup || 150 });
    u.push({ key: 'cupped', label: 'cupped hand', long: 'about ½ cup', g: (f.cup || 150) / 2 });
    u.push({ key: 'tbsp', label: 'tbsp', long: 'tablespoon', g: 15 });
    u.push({ key: 'tsp', label: 'tsp', long: 'teaspoon', g: 5 });
    if (f.cup) u.push({ key: 'cup', label: 'cup', g: f.cup });   // (a drink without a cup got a 250 ml one above)
    u.push({ key: 'oz', label: 'oz (weight)', long: 'ounce by weight, 28 g', g: 28.35 });
  }
  return u;
}
/* fib is null when the food has no fibre data, so a total never pretends to know more than it does */
function calc(f, qty, unitKey) {
  const u = unitsFor(f).find(x => x.key === unitKey);
  if (!u || !(qty > 0)) return { kcal: 0, pro: 0, fib: null, carb: null, fat: null };
  /* v84: carbs and fat work like fibre: null when the food doesn't have them */
  const per = (k100, kS) => u.key === 'serving' && f.kcalServ != null
    ? (f[kS] != null ? qty * f[kS] : f[k100] != null && f.servingG ? qty * f.servingG * f[k100] / 100 : null)
    : (f[k100] != null ? qty * u.g * f[k100] / 100 : f[kS] != null && f.servingG ? qty * u.g * f[kS] / f.servingG : null);
  const carb = per('carb100', 'carbServ'), fat = per('fat100', 'fatServ'), both = carb != null && fat != null;
  if (u.key === 'serving' && f.kcalServ != null) {
    const fib = f.fibServ != null ? qty * f.fibServ : f.fib100 != null && f.servingG ? qty * f.servingG * f.fib100 / 100 : null;
    return { kcal: qty * f.kcalServ, pro: qty * (f.proServ || 0), fib, carb: both ? carb : null, fat: both ? fat : null };
  }
  const g = qty * u.g;
  const fib = f.fib100 != null ? g * f.fib100 / 100 : f.fibServ != null && f.servingG ? g * f.fibServ / f.servingG : null;
  return { kcal: g * f.kcal100 / 100, pro: g * (f.pro100 || 0) / 100, fib, carb: both ? carb : null, fat: both ? fat : null };
}
const hasFib = f => !!f && (f.fib100 != null || f.fibServ != null);
const fibPerServ = (f, g) => { const v = f.fibServ != null ? f.fibServ : f.fib100 != null ? f.fib100 * (g || 100) / 100 : null; return v == null ? null : r1(v); };
function setFib(e, v) { if (v == null || !isFinite(v)) delete e.fib; else e.fib = r1(v); }
/* Fibre for one logged entry, in grams, or null when unknown. Entries logged before v41 have no fib field:
   built-in foods and saved foods that have fibre now are worked out from the entry's own amount, without changing what's saved. */
function entryFib(e) {
  if (e.fib != null) return e.fib;
  const f = e.food; if (!f || !(e.qty > 0)) return null;
  let src = null;
  if (f.source === 'meal' && !hasFib(f)) return loggedMealFib(e);
  if (f.source === 'built-in') src = BUILTIN_FOODS.find(b => b.id === f.id && b.name === f.name);
  else if (!hasFib(f)) {
    /* The saved food may have been fixed since (Edit numbers re-saves calories rounded per serving and recalculates per 100 g),
       so compare what it gives for this entry's amount with what was logged, allowing for rounding (v47). */
    const s = f.cookOf ? (p => p && cookedOf(p))(S.foods.find(x => x.id === f.cookOf)) : S.foods.find(x => x.id === f.id);   // v61: cooked -> its package
    if (s && hasFib(s) && unitsFor(s).some(u => u.key === e.unit)) {
      // a meal ingredient has no logged calories of its own, so compare with what its own copy gives (v49)
      const v = calc(s, e.qty, e.unit), logged = e.kcal != null ? e.kcal - (OIL[e.oil]?.k || 0) : calc(f, e.qty, e.unit).kcal;
      if (v.fib != null && Math.abs(v.kcal - logged) <= Math.max(3, logged * 0.03)) return v.fib;
    }
    return null;
  }
  if (!hasFib(f) && !hasFib(src)) return null;
  const v = calc(hasFib(f) ? f : { ...f, fib100: src.fib100, fibServ: src.fibServ }, e.qty, e.unit);
  return v.fib;
}
/* v49: a meal logged before its ingredients had fibre. Work it out from the saved meal as it is now, but only if the
   meal still gives the same calories for that amount (so a meal changed since doesn't rewrite older days). */
function loggedMealFib(e) {
  const m = S.meals.find(x => 'meal-' + x.id === e.food.id); if (!m) return null;
  const f = mealFood(m); if (!hasFib(f) || !unitsFor(f).some(u => u.key === e.unit)) return null;
  const v = calc(f, e.qty, e.unit);
  return v.fib != null && Math.abs(v.kcal - e.kcal) <= Math.max(3, e.kcal * 0.03) ? v.fib : null;
}
const itemFib = it => entryFib({ food: it.food, qty: it.qty, unit: it.unit });
/* v50: a meal where only some ingredients have fibre data counts the ones that do, as an "at least" figure.
   Worked out from the saved meal each time it's shown; nothing new is stored on meals or entries. */
function mealPartFood(m) {
  if (!m) return null;
  const fibs = (m.items || []).map(itemFib), have = fibs.filter(x => x != null);
  if (!have.length || have.length === fibs.length) return null;
  const tot = have.reduce((a, b) => a + b, 0), f = mealFood(m);
  f.fibServ = tot / Math.max(1, m.servings || 1); if (m.cookedG > 0) f.fib100 = tot / m.cookedG * 100;
  return f;
}
/* v127: a one-time meal (Group on Today, or a meal changed for one copy) is a food that carries its own ingredients, 1 serving */
const oneMeal = f => f?.one && Array.isArray(f.items) && f.items.length ? { id: f.id, one: true, name: f.name, servings: 1, items: f.items, kcal: f.kcalServ, pro: f.proServ, ...(f.grp ? { grp: f.grp } : {}), ...(f.adj ? { adj: f.adj } : {}) } : null;
const mealOf = f => f?.source === 'meal' ? S.meals.find(x => 'meal-' + x.id === f.id) || oneMeal(f) : null;   // v127: or a one-time meal's own ingredients
/* v138 (Kan, 9 Dec 2026, Plan my day screenshot: "The app gave me an idea for steak and potatoes but did not list the ingredients"):
   a home idea Cut Log suggests (Plan my day, More ideas) lists its ingredients behind the ⓘ like a built meal, from the built-in foods
   it's made of, and Change ingredients works on it (the change is a one-time meal for that plan or entry, as in v127b) */
const ideaMeal = f => { if (f?.source !== 'idea') return null; const h = ideaFoods().find(x => x.id === f.id); return h?.items?.length ? { id: h.id, idea: true, name: h.name, servings: 1, items: h.items } : null; };
const ingMeal = f => mealOf(f) || ideaMeal(f);
const hasIngs = f => f?.source === 'meal' || f?.source === 'idea';
/* the known part of a logged meal's fibre, only while the meal still gives the same calories for that amount */
function entryFibPart(e) {
  const pf = mealPartFood(mealOf(e.food)); if (!pf || !(e.qty > 0) || !unitsFor(pf).some(u => u.key === e.unit)) return null;
  const v = calc(pf, e.qty, e.unit);
  return v.fib != null && Math.abs(v.kcal - e.kcal) <= Math.max(3, e.kcal * 0.03) ? v.fib : null;
}
function dayFib(d) {
  const es = entriesFor(d); let g = 0, known = 0, part = 0;
  es.forEach(e => { const x = entryFib(e); if (x != null) { g += x; known++; } else { const y = entryFibPart(e); if (y != null) { g += y; part++; } } });
  return { g, known, part, total: es.length };
}
/* =================== v84: CARBS AND FAT =================== */
/* Shown for information only: no target (with calories and protein set, carbs and fat are what's left). Like fibre, unknown
   is never zero. Nothing new is stored on entries: an entry's carbs and fat are worked out from the food it was logged from
   (its own copy first, then the built-in food, the saved food, the saved meal or the home idea as they are now), and only
   while that food still gives the calories that were logged, so a food changed since never rewrites an older day.
   Oil added in cooking counts as fat (9 kcal a gram). Chain menu items have no carb data yet, so Subway extras don't either. */
const hasMac = f => !!f && (f.carb100 != null || f.carbServ != null) && (f.fat100 != null || f.fatServ != null);
const MAC_K = { pro: 4, carb: 4, fat: 9 };
function entryMac(e) {
  const f = e.food; if (!f || !(e.qty > 0) || e.kcal == null || (f.source === 'chain' && !hasMac(f) && !hasMac(CHAIN_FOODS.find(x => x.id === f.id))) || e.adds?.length) return null;   // v143: chains with carbs and fat (A&W) count
  const oil = OIL[e.oil]?.k || 0, logged = e.kcal - oil;
  const tryF = s => {
    if (!hasMac(s) || !unitsFor(s).some(u => u.key === e.unit)) return null;
    const v = calc(s, e.qty, e.unit);
    return v.carb != null && Math.abs(v.kcal - logged) <= Math.max(3, logged * 0.03) ? { carb: v.carb, fat: v.fat + oil / 9 } : null;
  };
  const pack = f.cookOf && S.foods.find(x => x.id === f.cookOf), m = mealOf(f);
  const cands = [() => f, () => baseOf(f), () => f.source === 'built-in' && BUILTIN_FOODS.find(b => b.name === f.name),
    () => S.foods.find(x => x.id === f.id), () => pack && cookedOf(pack), () => m && mealFood(m),
    () => f.source === 'idea' && ideaFoods().find(x => x.id === f.id), () => f.source === 'chain' && CHAIN_FOODS.find(x => x.id === f.id)];
  for (const c of cands) { const r = tryF(c()); if (r) return r; }
  return null;
}
const itemMac = it => it.food ? entryMac({ food: it.food, qty: it.qty, unit: it.unit, kcal: calc(it.food, it.qty, it.unit).kcal }) : null;
/* v140: "P9 · C48 · F6" under a row's calories (Kan, 10 Dec 2026, with a screenshot of food rows showing it: logged meals, Plan my day
   and My meals). Protein as the app shows it everywhere (fmtG); carbs and fat in whole grams from entryMac, a dash when unknown
   (unknown is not zero). Worked out when shown, nothing stored. */
function pcfHtml(pro, mac) {
  const c = mac && mac.carb != null ? Math.round(mac.carb) : null, f = mac && mac.fat != null ? Math.round(mac.fat) : null, p = fmtG(pro || 0);
  const say = `${p}g protein, ${c == null ? 'carbs not known' : `${c}g carbs`}, ${f == null ? 'fat not known' : `${f}g fat`}`;
  return `<span class="pcf" role="img" aria-label="${say}" title="${say}"><b class="pcf-p">P</b>${p}<i>·</i><b class="pcf-c">C</b>${c ?? '–'}<i>·</i><b class="pcf-f">F</b>${f ?? '–'}</span>`;
}
const entryPcf = e => pcfHtml(e.pro, entryMac(e));
/* carbs, fat and protein (from the same foods, so the shares add up) for a day, and how many foods that covers */
/* v85: totals only mean something when the foods with carb data make up most of the day. Kan's first v84 day showed "0g carbs"
   and a 79% protein split from one food (119 of about 2,100 kcal). Below MAC_COVER of the day's calories, it says so instead. */
const MAC_COVER = 0.8;
function dayMac(d) {
  const es = entriesFor(d); let carb = 0, fat = 0, pro = 0, known = 0, knownK = 0, totK = 0;
  es.forEach(e => { const x = entryMac(e); totK += e.kcal || 0; if (x) { carb += x.carb; fat += x.fat; pro += e.pro || 0; known++; knownK += e.kcal || 0; } });
  return { carb, fat, pro, known, total: es.length, knownK, totK, enough: known > 0 && knownK >= MAC_COVER * totK };
}
/* share of calories from protein, carbs and fat (whole percents that add up to 100) */
function macShares(pro, carb, fat) {
  const k = [pro * MAC_K.pro, carb * MAC_K.carb, fat * MAC_K.fat], t = k[0] + k[1] + k[2];
  if (!(t > 0)) return [0, 0, 0];
  const p = k.map(x => x / t * 100), r = p.map(Math.floor);
  let left = 100 - r[0] - r[1] - r[2];
  p.map((x, i) => [x - r[i], i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { r[i]++; left--; } });
  return r;
}
const macPerServ = (f, g) => {
  const v = calc(f, 1, f.kcalServ != null || f.servingG ? 'serving' : 'g');
  if (f.kcalServ == null && !f.servingG) { const w = calc(f, g || 100, 'g'); return w.carb == null ? {} : { carb: r1(w.carb), fat: r1(w.fat) }; }
  return v.carb == null ? {} : { carb: r1(v.carb), fat: r1(v.fat) };
};
function macSplitHtml(pro, carb, fat) {
  const [p, c, f] = macShares(pro, carb, fat);
  return `<div class="mac-split" aria-hidden="true"><i class="m-pro" style="width:${p}%"></i><i class="m-carb" style="width:${c}%"></i><i class="m-fat" style="width:${f}%"></i></div><div class="mac-leg"><span><b class="m-pro"></b>Protein ${p}%</span><span><b class="m-carb"></b>Carbs ${c}%</span><span><b class="m-fat"></b>Fat ${f}%</span></div>`;
}
/* Nutri-Score: Open Food Facts' A–E grade for packaged foods. Only a–e are kept. */
const nsOk = g => /^[a-e]$/.test(g || '');
const nsBadge = (f, long) => nsOk(f?.nutri) ? `<span class="ns ns-${f.nutri}" title="Nutri-Score ${f.nutri.toUpperCase()}: a grade from Open Food Facts for packaged foods, A best to E least">${long ? 'Nutri-Score ' : ''}<b>${f.nutri.toUpperCase()}</b></span>` : '';
function unitWord(f, unitKey, qty) {
  const u = unitsFor(f).find(x => x.key === unitKey);
  if (!u) return '';
  if (isCan(f) && (u.key === 'g' || u.key === 'gl')) return u.label;     // v149: "150 g drained", "150 g with liquid"
  const short = { g: 'g', ml: 'ml', floz: 'fl oz', tbsp: 'tbsp', tsp: 'tsp', oz: 'oz', cup: qty === 1 ? 'cup' : 'cups', serving: qty === 1 ? 'serving' : 'servings' }[u.key];
  if (short) return short;
  if (qty === 1 || /s$/.test(u.label)) return u.label;
  return /o$/.test(u.label) ? u.label + 'es' : u.label + 's';
}
function servLabel(f) {
  const s = f.servingLabel || (f.servingG ? f.servingG + ' g' : '');
  return String(s).replace(/(\d)\.0+(?=\s*(g|ml)\b)/gi, '$1').replace(/(\d)(g|ml)\b/gi, '$1 $2');
}
function perLine(f) {
  if (f.kcal100 != null) {
    let s = `${Math.round(f.kcal100)} kcal · ${r1(f.pro100 || 0)}g protein per 100 g${isCan(f) ? ' drained' : ''}`;
    if (f.servingG) s += ` · serving ${servLabel(f)}`;
    return s;
  }
  if (f.kcalServ != null) return `${Math.round(f.kcalServ)} kcal · ${r1(f.proServ || 0)}g protein per serving`;
  return '';
}
const bigUnit = u => u === 'g' || u === 'ml' || u === 'gl';      // v96: amounts in the tens and hundreds
function stepFor(unit) { return unit === 'g' || unit === 'gl' ? 10 : unit === 'ml' ? 25 : unit === 'piece' ? 1 : 0.5; }
const HAND = ['palm', 'fist', 'cupped'];

/* ---------- rendering ---------- */
function entriesFor(d) { return S.log[d] || []; }
function setArc(el, frac) {
  if (!el.style.strokeDasharray) { el.style.strokeDasharray = RING_C; el.style.strokeDashoffset = RING_C; el.getBoundingClientRect(); }
  el.style.strokeDashoffset = RING_C * (1 - Math.max(0, Math.min(1, frac)));
}
function renderDay() {
  const t = todayIso();
  $('dayLabel').textContent = day === t ? 'Today' : day === shift(t, -1) ? 'Yesterday'
    : parseIso(day).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
  $('next').disabled = day >= t;
}
/* v66: tap the rings to switch between what you've eaten and what's left (remembered on this phone only) */
let ringLeft = (() => { try { return localStorage.getItem('cutlog.ringLeft') === '1'; } catch (e) { return false; } })();
function renderRingNums(cal, pro, T) {
  if (!ringLeft) {
    animateNum($('calNum'), cal); $('calU').textContent = 'kcal';
    animateNum($('proNum'), pro); $('proU').textContent = 'g protein'; return;
  }
  const kl = T.calHi - cal, pl = T.protein - pro;
  if (!isFinite(kl)) { animateNum($('calNum'), cal); $('calU').textContent = 'kcal'; }   // v99: a free day with no limit has nothing "left"
  else { animateNum($('calNum'), Math.abs(kl)); $('calU').textContent = kl >= 0 ? 'kcal left' : 'kcal over'; }
  animateNum($('proNum'), Math.max(0, pl)); $('proU').textContent = pl > 0 ? 'g left' : 'target hit';
}
$('rings').onclick = () => {
  ringLeft = !ringLeft; haptic();
  try { localStorage.setItem('cutlog.ringLeft', ringLeft ? '1' : '0'); } catch (e) {}
  renderTotals(); replay($('rings'), 'swap-in');
};
$('rings').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('rings').click(); } };
function renderTotals() {
  alertsKick();   // v91: the alarm clock's note for today follows the log
  const T = dayT(day), es = entriesFor(day), noLim = !isFinite(T.calHi), ringHi = noLim ? baseT(day).calHi : T.calHi;   // v99: the day's own targets
  const cal = Math.round(es.reduce((a, e) => a + e.kcal, 0));
  const pro = Math.round(es.reduce((a, e) => a + e.pro, 0));
  renderRingNums(cal, pro, T);
  setArc($('calArc'), cal / ringHi);
  $('calRing').classList.toggle('over', cal > T.calHi);
  const tick = $('calTick'), tl = 1.2;   // short mark where the range starts
  tick.style.strokeDasharray = `${tl} ${RING_C}`; tick.style.strokeDashoffset = -(RING_C * T.calLo / ringHi) + tl / 2;
  $('calSub').textContent = noLim ? (day === todayIso() ? 'no limit today' : 'no limit') : `of ${T.calLo.toLocaleString()}–${T.calHi.toLocaleString()}`;
  setArc($('proArc'), pro / T.protein);
  $('proSub').textContent = ringLeft ? `of ${T.protein}g protein` : pro >= T.protein ? `${T.protein}g target hit` : `${T.protein - pro}g ${day === todayIso() ? 'to go' : 'short'}`;
  const st = $('status'), before = st.textContent; st.className = 'status';
  queueMicrotask(() => { if (st.textContent !== before) replay(st, 'fade-in'); });
  if (!es.length) st.textContent = 'Scan, snap or search what you eat and the rings fill up.';
  else if (cal < T.calLo && day !== todayIso()) st.textContent = `Finished ${(T.calLo - cal).toLocaleString()} kcal under your range.`;   // v84: past days don't suggest a snack
  else if (cal < T.calLo) st.textContent = mode() === 'gain' ? `${(T.calLo - cal).toLocaleString()} kcal to go to reach your range. Room for another meal.` : `${(T.calLo - cal).toLocaleString()} kcal under your range. Room for a high-protein snack.`;
  else if (noLim) { st.className = 'status ok'; st.textContent = `Free day, no limit${day === todayIso() ? '' : ' that day'}. Protein still counts.`; }   // v99
  else if (cal <= T.calHi) { st.className = 'status ok'; st.textContent = T.fday ? 'In your free day range.' : 'In your range for today.'; }
  else if (T.pbDay) { st.className = 'status hi'; st.textContent = `${(cal - T.calHi).toLocaleString()} kcal over ${day === todayIso() ? 'today’s' : 'that day’s'} lower range. It’s added to what you’re paying back.`; }   // v109
  else { st.className = 'status hi'; st.textContent = `${(cal - T.calHi).toLocaleString()} kcal over your range. One day like this is fine; the weekly trend decides.`; }
  safe(renderRngNote);
  safe(renderFits); safe(renderFreeLine); safe(renderPbLine); safe(renderWeek); safe(renderCiBanner); safe(renderNextBanner); safe(renderRcBanner); safe(renderNudge); safe(renderNut); safe(renderGuideBanner); safe(renderDtAsk); safe(renderEstBanner); safe(renderPlanBtn);
}
let shownRows = { day: null, ids: new Set() };
function renderRows() {
  const es = entriesFor(day), r = $('rows');
  const fresh = shownRows.day === day ? es.filter(e => !shownRows.ids.has(e.id)).map(e => e.id) : [];
  shownRows = { day, ids: new Set(es.map(e => e.id)) };
  $('count').textContent = es.length ? `${es.length} item${es.length > 1 ? 's' : ''}` : '';
  $('rowsHint').hidden = !es.length; renderCopy();
  if (!es.length) { r.innerHTML = '<p class="empty">Nothing logged for this day yet.</p>' + SLOTS.map(([k, label]) => sameAsHtml(k, label)).join(''); safe(renderShape); return; }   // v142: Same as yesterday
  const rowHtml = e => {
    const time = e.at ? new Date(e.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
    const sub = [e.detail, time].filter(Boolean).join(' · ');
    const mi = hasIngs(e.food) && entryIngs(e) ? `<button class="mi-b" type="button" data-mi="${esc(e.id)}" aria-label="What's in ${esc(e.name)}">${icon('i-info')}</button>` : '';   // v114
    return `<div class="row${fresh.includes(e.id) ? ' row-in' : ''}" data-id="${esc(e.id)}"><span class="n">${esc(e.name)}${mi}${sub ? `<small>${esc(sub)}</small>` : ''}</span>
      <span class="c">${Math.round(e.kcal)}<small>kcal</small></span><span class="pill">${fmtG(e.pro)}g</span>${entryPcf(e)}</div>`;
  };
  r.innerHTML = SLOTS.map(([k, label]) => {
    const g = es.filter(e => slotOf(e) === k); if (!g.length) return sameAsHtml(k, label);   // v142: a meal not logged yet, as the day before
    const tk = g.reduce((a, e) => a + e.kcal, 0), tp = g.reduce((a, e) => a + e.pro, 0);
    const grp = g.length >= 2 ? `<button type="button" class="mg-grp" data-grp="${k}" aria-label="Group ${label.toLowerCase()} into one meal">Group</button>` : '';   // v127
    return `<div class="mgroup"><div class="mg-h"><span><i class="mg-dot s-${k}" aria-hidden="true"></i>${label}${grp}</span><span class="mg-t">${Math.round(tk).toLocaleString()} kcal · ${fmtG(tp)}g</span></div>${g.map(rowHtml).join('')}</div>`;
  }).join('');
  safe(renderShape);   // v80
}
function copySource() {
  for (let i = 1; i <= 14; i++) { const d = shift(day, -i); if (entriesFor(d).length) return d; }
  return null;
}
function dayName(d) {
  if (d === shift(todayIso(), -1)) return 'yesterday';
  if (d === shift(day, -1)) return 'the day before';
  return parseIso(d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}
function renderCopy() {
  const src = copySource(), b = $('copyBtn');
  b.hidden = !src;
  if (src) b.textContent = `Copy from ${dayName(src)}`;
}
function copyEntries(list, src, msg) {
  const now = Date.now(), ids = [];
  list.forEach((e, i) => { const c = { ...e, id: uid(), at: now + i, slot: slotOf(e) }; ids.push(c.id); (S.log[day] ||= []).push(c); });
  touchDay(day); renderTotals(); renderRows(); haptic();
  const kc = list.reduce((a, e) => a + e.kcal, 0);
  toast(msg || `Copied ${list.length} item${list.length > 1 ? 's' : ''} · ${Math.round(kc).toLocaleString()} kcal`, { label: 'Undo', fn: () => {
    S.log[day] = entriesFor(day).filter(e => !ids.includes(e.id)); if (!S.log[day].length) delete S.log[day];
    touchDay(day); renderTotals(); renderRows(); } });
}
function openCopy() {
  const src = copySource(); if (!src) return;
  const es = entriesFor(src), name = dayName(src);
  const total = es.reduce((a, e) => a + e.kcal, 0);
  openSheet(`Copy from ${name}`, `
    <p class="hint">Tap a meal or a single item to add it to ${day === todayIso() ? 'today' : 'this day'}.</p>
    ${SLOTS.map(([k, label]) => {
      const g = es.filter(e => slotOf(e) === k); if (!g.length) return '';
      const tk = g.reduce((a, e) => a + e.kcal, 0);
      return `<div class="copy-g"><div class="mg-h"><span>${label}</span><button class="edit" data-cs="${k}">Copy ${label.toLowerCase()} · ${Math.round(tk)} kcal</button></div>
        <div class="list">${g.map(e => `<button class="item" data-ce="${esc(e.id)}"><span class="nm">${esc(e.name)}<small>${esc(e.detail || '')}</small></span><span class="meta">${Math.round(e.kcal)} kcal</span></button>`).join('')}</div></div>`;
    }).join('')}
    <button class="btn" id="copyAll">Copy everything · ${Math.round(total).toLocaleString()} kcal</button>`);
  $('sheetBody').onclick = e => {
    const s = e.target.closest('[data-cs]'), one = e.target.closest('[data-ce]');
    if (s) { copyEntries(es.filter(x => slotOf(x) === s.dataset.cs), src); closeSheet(); }
    else if (one) { copyEntries(es.filter(x => x.id === one.dataset.ce), src); closeSheet(); }
    else if (e.target.closest('#copyAll')) { copyEntries(es, src); closeSheet(); }
  };
}
function weightsArr() { return Object.entries(S.weights).map(([date, lb]) => ({ date, lb: +lb })).sort((a, b) => a.date < b.date ? -1 : 1); }
function avgBetween(arr, from, to) {
  const v = arr.filter(w => w.date >= from && w.date <= to).map(w => w.lb);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}
function renderWeights() {
  const t = todayIso(), arr = weightsArr(), sc = scale(), f = $('wForm');
  safe(renderWaist); safe(renderEstBanner);     // a new weigh-in ends the estimate reminder right away
  $('wHist').hidden = arr.length < 2;            // v55: full weight history
  $('wTitle').textContent = sc === 'weekly' ? 'Weekly weigh-in' : sc === 'none' ? 'Weight' : 'Morning weigh-in';
  const noneMode = sc === 'none' && f.dataset.editing !== '1';
  $('noScale').hidden = !noneMode;
  if (noneMode) { f.hidden = true; $('wDateRow').hidden = true; $('wDone').hidden = true; $('wBody').hidden = !arr.length; if (!arr.length) return; }
  else $('wBody').hidden = false;
  const editing = f.dataset.editing === '1', last = arr[arr.length - 1];
  const loggedDate = sc === 'daily' ? (S.weights[t] != null ? t : null) : (last && daysBetween(last.date, t) <= 6 ? last.date : null);
  const logged = !!loggedDate && !editing && !noneMode;
  if (!noneMode) { f.hidden = logged; $('wDateRow').hidden = logged; $('wDone').hidden = !logged; }
  if (!logged) $('wFree').hidden = true;
  if (logged) {
    const lw = S.weights[loggedDate];
    $('wNum').textContent = fW(lw);
    $('wTag').textContent = loggedDate === t ? 'Logged today' : `Logged ${parseIso(loggedDate).toLocaleDateString(undefined, { weekday: 'long' })}`;
    const prev = [...arr].reverse().find(w => w.date < loggedDate);
    const dl = $('wDelta'); dl.className = 'wdone-delta';
    if (prev) {
      const x = lw - prev.lb, days = daysBetween(prev.date, loggedDate);
      const when = loggedDate === t ? (days === 1 ? 'yesterday' : `${days} days ago`) : (days === 1 ? 'the day before' : `${days} days earlier`);
      dl.textContent = Math.abs(x) < 0.05 ? `Same as ${when}` : `${x > 0 ? '+' : '−'}${fW(Math.abs(x))} ${wU()} vs ${when}`;
      dl.classList.add(goodness(x));
    } else dl.textContent = 'Your first weigh-in. The trend starts here.';
    const yd = shift(loggedDate, -1), up = prev && lw - prev.lb >= 0.1;   // v99: up the morning after a free day: say why
    $('wFree').hidden = !(up && freeOf(yd) && dayTotals(yd));
    if (!$('wFree').hidden) $('wFree').textContent = 'Up after your free day? That’s water and salt from the extra food, not fat. It settles in 2–3 days.';
    const nx = $('wNext'); nx.hidden = sc !== 'weekly';
    if (sc === 'weekly') { const nd = shift(loggedDate, 7); nx.textContent = nd <= t ? 'Next weigh-in: today' : `Next weigh-in: ${shortDate(nd)}`; }
    f.dataset.date = loggedDate;
  } else if (!noneMode && document.activeElement !== $('wIn')) {
    const ed = f.dataset.date;
    $('wIn').value = editing && ed && S.weights[ed] != null ? fWs(S.weights[ed]) : '';
    $('wIn').placeholder = sc === 'daily' ? 'Weight after waking' : `Your weight in ${wU()}`;
    $('wDateBtn').textContent = sc === 'daily' ? 'Weighed on another day?' : 'Weighed on a different day?';
  }
  const a = avgBetween(arr, shift(t, -6), t), b = avgBetween(arr, shift(t, -13), shift(t, -7));
  const n7 = arr.filter(w => w.date >= shift(t, -6)).length, useLatest = sc !== 'daily' && n7 < 2 && last;
  $('avgK').textContent = useLatest ? 'Latest' : '7-day avg';
  $('avg7').textContent = useLatest ? fW(last.lb) : a ? fW(a) : '–';
  const d = $('delta'); d.className = 'v';
  if (a && b) { const x = a - b; d.textContent = (x > 0 ? '+' : x < 0 ? '−' : '') + fW(Math.abs(x)); d.classList.add(goodness(x)); } else d.textContent = '–';
  const G = S.targets.goal;
  $('goalK').textContent = mode() === 'maintain' ? (G ? `From ${fWs(G)}` : 'From goal') : G ? `To ${fWs(G)}` : 'To goal';
  const cur = a || (useLatest ? last.lb : null);
  $('toGoal').textContent = cur && G ? fW(Math.abs(cur - G)) : '–';
  const darr = arr.map(w => ({ date: w.date, lb: toW(w.lb) }));   // chart in display units
  const pts = darr.filter(w => w.date >= shift(t, -27));
  const ch = $('chart');
  if (pts.length < 2) {
    ch.innerHTML = '';
    $('wHint').textContent = pts.length ? 'One weigh-in so far. The trend line appears after your second.'
      : sc === 'daily' ? 'Weigh after the bathroom, before food or water. The weekly average is the number that matters.'
      : 'Weigh once a week, same day and time if you can. A gym or pharmacy scale works.';
    return;
  }
  $('wHint').textContent = sc === 'daily' ? 'Last 4 weeks. Dots are daily weigh-ins; the line is your 7-day average.' : 'Last 4 weeks. Dots are your weigh-ins; the line is the trend.';
  const W = 520, H = 160, L = 34, R = 12, T = 12, B = 24;
  const t0 = parseIso(shift(t, -27)).getTime(), t1 = parseIso(t).getTime();
  const lbs = pts.map(p => p.lb);
  const lo = Math.floor(Math.min(...lbs) - 1), hi = Math.ceil(Math.max(...lbs) + 1);
  const X = s => L + (parseIso(s).getTime() - t0) / (t1 - t0) * (W - L - R);
  const Y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  const ticks = [lo, Math.round((lo + hi) / 2), hi];
  const av = pts.map(p => [X(p.date), Y(avgBetween(darr, shift(p.date, -6), p.date))]);
  const line = av.map(p => p.map(n => n.toFixed(1)).join(',')).join(' ');
  const area = `${av[0][0].toFixed(1)},${H - B} ${line} ${av[av.length - 1][0].toFixed(1)},${H - B}`;
  const lastPt = av[av.length - 1];
  const txt = 'font-size="11" fill="var(--muted)" font-family="Barlow, system-ui, sans-serif"';
  ch.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Weight over the last four weeks">
    <defs><linearGradient id="wg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--accent)" stop-opacity=".22"/><stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>
    ${ticks.map(v => `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line)" stroke-width="1"/><text x="${L - 6}" y="${Y(v) + 4}" text-anchor="end" ${txt}>${v}</text>`).join('')}
    <text x="${L}" y="${H - 6}" ${txt}>${parseIso(shift(t, -27)).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</text>
    <text x="${W - R}" y="${H - 6}" text-anchor="end" ${txt}>Today</text>
    <polygon points="${area}" fill="url(#wg)"/>
    ${pts.map(p => `<circle cx="${X(p.date)}" cy="${Y(p.lb)}" r="3" fill="var(--muted)" opacity=".5"/>`).join('')}
    <polyline points="${line}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${lastPt[0]}" cy="${lastPt[1]}" r="5" fill="var(--accent)" stroke="var(--surface)" stroke-width="2"/></svg>`;
}
const MODE_HINT = {
  lose: 'Losing fat while keeping muscle. Weight going down counts as progress.',
  maintain: 'Holding your weight steady. Staying close to your goal weight counts as progress.',
  gain: 'Building muscle with a slow, lean gain. Weight going up counts as progress.',
};
function renderSettings() {
  const T = S.targets;
  if ($('goalForm').hidden) {
    $('tLo').value = T.calLo; $('tHi').value = T.calHi; $('tPro').value = T.protein; $('tGoal').value = T.goal != null ? fWs(T.goal) : '';
    $('tStart').value = S.startWeight != null ? fWs(S.startWeight) : '';
    $('tStart').placeholder = weightsArr()[0] ? `First weigh-in: ${fWs(weightsArr()[0].lb)}` : 'Your first weigh-in';
  }
  if ($('pNameForm').hidden) $('pName').value = S.name || '';
  $('pNameVal').textContent = S.name || 'Not set'; $('pNameVal').classList.toggle('muted', !S.name);
  const sw = S.startWeight ?? weightsArr()[0]?.lb;
  $('gvMode').textContent = MODES[mode()];
  $('gvCal').textContent = `${T.calLo.toLocaleString()}–${T.calHi.toLocaleString()} kcal`;
  $('gvPro').textContent = `${T.protein}g a day`;
  $('gvGoal').textContent = T.goal ? `${fWs(T.goal)} ${wU()}` : 'Not set';
  $('gvStart').textContent = sw != null ? `${fWs(sw)} ${wU()}${S.startWeight == null ? ' (first weigh-in)' : ''}` : 'Not set';
  $('goalHint').textContent = MODE_HINT[mode()]; $('goalHint').hidden = !$('goalForm').hidden;
  const ei = easeInfo(T);   // v130
  $('gEaseBox').hidden = !ei || !$('goalForm').hidden;
  if (ei) $('gEaseV').textContent = ei.left === 1 ? `Easing in: ${ei.cur} now, ${ei.to} from ${pbDate(ei.next)}.`
    : `Easing in: ${ei.cur} now, ${EASE_STEP} kcal ${ei.up ? 'more' : 'less'} each week. Reaches ${ei.to} on ${pbDate(ei.end)}.`;
  $('youName').textContent = S.name || 'Add your name';
  $('youName').classList.toggle('muted', !S.name);
  $('avatar').textContent = (S.name || '?').trim().charAt(0).toUpperCase() || '?';
  $('modeBadge').textContent = MODES[mode()];
  const pm = $('pMode').dataset.pending || mode();
  [...$('pMode').children].forEach(c => c.setAttribute('aria-pressed', c.dataset.v === pm));
  $('pModeHint').textContent = MODE_HINT[pm];
  [...$('pScale').children].forEach(c => c.setAttribute('aria-pressed', c.dataset.v === scale()));
  [...$('pUnits').children].forEach(c => c.setAttribute('aria-pressed', c.dataset.v === (S.units || 'imperial')));
  $('pScaleHint').textContent = SCALE_HINT[scale()];
  { const mt = mealTimes(), on = offOn(), ot = on ? T4({ ...mt, ...timesCfg().off }) : null;   // v90; v102: off-day times beside them
    [['tvB', 'breakfast'], ['tvL', 'lunch'], ['tvD', 'dinner'], ['tvE', 'last']].forEach(([id, k]) => { $(id).textContent = hourText(mt[k]);
      const o = $('tvo' + id.slice(2)); o.hidden = !on; o.textContent = on ? hourText(ot[k]) : ''; });
    $('tvHead').hidden = $('tvDays').hidden = !on; $('timesView').classList.toggle('tm2', on);
    if (on) $('tvDaysV').textContent = offDaysTxt(offDays());
    $('timesHint').textContent = on ? 'Off days use the second set of times. Off on a different day this week? Switch that day in Plan my day.'
      : 'Plan my day plans your meals around these. In the hour before your latest meal, it keeps what\'s left light so it doesn\'t affect your sleep.'; }
  safe(renderAlerts); alertsKick();   // v91
  safe(renderFreeCard);   // v99
  safe(renderDietCard);   // v131
  safe(renderMtCard);   // v142
  $('foodCount').textContent = S.foods.length ? `${S.foods.length}` : '';
  renderHeader();
  const nf = S.foods.length;
  $('foodsBtn').hidden = !nf; $('foodsEmpty').hidden = !!nf; $('foodsShared').hidden = !!nf;   // v148: with foods, it's in the Saved foods panel
  $('foodsSum').textContent = !nf ? '' : nf <= 2 ? S.foods.map(f => f.name).join(' and ')
    : `${S.foods.slice(0, 2).map(f => f.name).join(', ')} and ${nf - 2} more`;
}
function safe(fn) { try { fn(); } catch (e) { console.error('Cut Log render:', fn.name, e); } }
function renderAll() {
  [renderUnits, renderDay, renderTotals, renderRows, renderWeights, renderSettings, renderSync].forEach(safe);
  if (typeof tab !== 'undefined' && tab === 'trends') safe(renderTrends);
}

/* ---------- units: data is stored in lb and inches; only display and input convert ---------- */
const KG = 0.45359237;
const metric = () => S.units === 'metric';
const wU = () => metric() ? 'kg' : 'lb', lU = () => metric() ? 'cm' : 'in';
const toW = lb => metric() ? lb * KG : lb, fromW = v => metric() ? v / KG : v;
const fW = lb => toW(lb).toFixed(1);                                  // 211.6 / 96.0
const fWs = lb => String(Math.round(toW(lb) * 10) / 10);              // 198 / 89.8
const rW = lb => metric() ? Math.round(lb * 100) / 100 : r1(lb);
const toL = i => metric() ? i * 2.54 : i, fromL = v => metric() ? v / 2.54 : v;
const fL = i => metric() ? String(Math.round(i * 2.54 * 2) / 2) : String(Math.round(i * 100) / 100);
const PACE = () => metric() ? { lose: '0.5–0.7 kg', gain: '0.25 kg' } : { lose: '1–1.5 lb', gain: '0.5 lb' };
function renderUnits() {
  document.querySelectorAll('.u-w').forEach(e => { e.textContent = wU(); });
  document.querySelectorAll('.u-l').forEach(e => { e.textContent = metric() ? 'cm' : 'inches'; });
  document.querySelectorAll('.u-ls').forEach(e => { e.textContent = lU(); });
  $('zIn').step = metric() ? '0.5' : '0.25';
  $('zIn').setAttribute('aria-label', `Waist in ${metric() ? 'centimetres' : 'inches'}`);
  $('wIn').setAttribute('aria-label', `Weight in ${metric() ? 'kilograms' : 'pounds'}`);
}

/* ---------- weigh-in frequency ---------- */
const scale = () => S.scale || 'daily';
const daysBetween = (a, b) => Math.round((parseIso(b) - parseIso(a)) / 864e5);
const shortDate = d => parseIso(d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const SCALE_HINT = {
  daily: 'Weigh every morning after the bathroom, before food or water. This gives the most accurate trend.',
  weekly: 'Weigh once a week, same day and time if you can. A gym or pharmacy scale works. Trends take a few weeks longer to settle.',
  none: 'Track your waist with a tape measure instead. A weigh-in now and then, at a gym or pharmacy, still helps your trend.',
};

/* ---------- goal mode ---------- */
const MODES = { lose: 'Cutting', maintain: 'Maintaining', gain: 'Building' };
const mode = () => S.targets.mode || 'lose';
function goodness(change) {          // is this weight change good news for the current goal?
  const m = mode();
  if (m === 'maintain') return Math.abs(change) < 0.3 ? 'good' : 'flat';
  if (Math.abs(change) < 0.05) return 'flat';
  return (m === 'lose' ? change < 0 : change > 0) ? 'good' : 'bad';
}
function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Up late' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : h < 22 ? 'Good evening' : 'Good night';
}
function renderHeader() {
  const g = $('greet'); if (!g) return;
  let q = null; try { q = quipNow(); } catch (e) { q = null; }      // v105: now and then, a witty line
  if (q && !QUIP.DELAY) QUIP.shown.add(q.key);                      // no wait (tests)
  if (q && !QUIP.shown.has(q.key)) {                                 // v106: the greeting first, the line fades in a moment later
    const key = q.key;
    if (QUIP.wait?.key !== key) { clearTimeout(QUIP.wait?.id); QUIP.wait = { key, id: setTimeout(() => quipReveal(key), QUIP.DELAY) }; }
    q = null;
  }
  QUIP.cur = q; g.classList.toggle('quip', !!q); g.classList.toggle('qtap', !!q?.food);
  if (q?.food) { g.setAttribute('role', 'button'); g.tabIndex = 0; g.setAttribute('aria-label', q.forms[0].replace(/<[^>]+>/g, '') + ' Tap to log it.'); }
  else { g.removeAttribute('role'); g.removeAttribute('tabindex'); g.removeAttribute('aria-label'); }
  if (!q) { g.textContent = S.name ? `${greeting()}, ${S.name}` : greeting(); return; }
  quipFit();
}
// v106: "Good evening, Kan" fades out and the line fades in (straight swap with Reduce Motion)
function quipReveal(key) {
  QUIP.shown.add(key); QUIP.wait = null;
  const g = $('greet'); if (!g) return;
  if (REDUCED || !QUIP.DELAY) { safe(renderHeader); return; }
  g.classList.add('qout');
  setTimeout(() => { g.classList.remove('qout'); safe(renderHeader); }, QUIP.OUT);
}

/* =================== v105: WITTY GREETING ===================
   Kan, 7 Nov 2026: "where it says good evening Kan ... witty things like late night snack or ... for breakfast, ... for lunch,
   from what it knows you usually eat, once in a while". The header line sometimes (about 2 times in 5, v118: 3 in 5 plus one sure meal a day; the same all day part
   on every device; always the first time after this update) swaps "Good evening, Kan" for a line about this part of the day:
   breakfast, lunch, an afternoon snack, dinner or late night, using that day's own meal times (off days too). With a food:
   the one you've had most in that meal over the last 4 weeks (3+ days), named short ("shake", "ground chicken").
   Tapping a line with a food opens How much? for it at your usual amount, in that meal. Still greets you by name.
   Picks the longest version that fits on one line. Per device: localStorage cutlog.quipSeen (first time), and cutlog.quip
   ('1' always, '0' never; a test seam, no setting). Nothing in saved data or sync. */
const QUIP = { cur: null, show: {}, shown: new Set(), wait: null, DELAY: 2600, OUT: 320, P: 0.6, DAYS: 28, MIN: 3 };   // v106: DELAY before the line fades in (each time the app opens)
const QUIP_SKIP = /^(day|day so far|quick add)$/i;
function quipBand(h, T) {
  if (h < 4 || h >= T.last) return 'late';
  if (h < T.lunch - 1) return 'breakfast';
  if (h < T.lunch + 2) return 'lunch';
  if (h < T.dinner - 1) return 'snacks';
  return 'dinner';
}
const quipHash = s => { let h = 2166136261; for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
// "Protein shake (Good Protein)" → ['protein shake', 'shake']; "Breakfast pancakes" → ['pancakes', 'pancakes']
function quipNick(name) {
  let s = String(name || '').replace(/\([^)]*\)/g, ' ').split(/[,/·]| - /)[0].replace(/\b(breakfast|lunch|dinner|supper|snacks?)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  let w = s.split(' ');
  if (w.length > 1 && w.every(x => /^[A-Z][a-z'’]*$/.test(x) || !/[a-z]/i.test(x))) w = w.map(x => x.toLowerCase());   // Title Case → lower
  else w = w.map((x, i) => i === 0 && /^[A-Z][a-z'’]+$/.test(x) ? x.toLowerCase() : x);
  const fr = w.findIndex((x, i) => i > 0 && /^(de|du|des|d'|d’|aux|au|à|et|la|le)$/i.test(x)) > 0 || w.some(x => /^d['’]/i.test(x));
  const long = fr ? w.slice(0, 2).join(' ') : w.length <= 3 ? w.join(' ') : w.slice(-2).join(' ');
  const short = fr ? w[0] : w[w.length - 1];
  return long.length > 26 ? [short, short] : [long, short];
}
const quipCap = s => s.charAt(0).toUpperCase() + s.slice(1);
// your usual foods in a meal: logged on 3+ of the last 28 days in that meal, most days first, with the usual amount
function quipUsual(slot) {
  const t = todayIso(), since = shift(t, -QUIP.DAYS), map = new Map();
  Object.keys(S.log).filter(d => d >= since && d < t).forEach(d => (S.log[d] || []).forEach(e => {
    if (slotOf(e) !== slot || !e.food || !(e.qty > 0) || e.detail === 'quick add' || QUIP_SKIP.test(e.name || '')) return;
    let f = e.food; if (f.source === 'entry') return;
    if (f.source === 'meal') { const m = mealOf(f); if (!m) return; f = mealFood(m); }
    const c = map.get(f.id) || { food: f, days: new Set(), amt: new Map(), name: e.name };
    c.days.add(d); const k = `${e.qty}|${e.unit}|${e.oil || ''}`; c.amt.set(k, (c.amt.get(k) || 0) + 1); map.set(f.id, c);
  }));
  return [...map.values()].filter(c => c.days.size >= QUIP.MIN && quipNick(c.name)).sort((a, b) => b.days.size - a.days.size).slice(0, 3)
    .map(c => { const [q, unit, oil] = [...c.amt.entries()].sort((a, b) => b[1] - a[1])[0][0].split('|');
      return { food: c.food, qty: +q, unit, oil: oil || null, days: c.days.size, nick: quipNick(c.name) }; });
}
const quipHour = h => { const s = hourText(h); return /[ap]\.?\s?m/i.test(s) ? s.replace(':00', '') : s; };   // 8 PM, 8:30 PM
// the line for now, or null for the usual greeting
function quipNow(now = new Date()) {
  let mode = null; try { mode = localStorage.getItem('cutlog.quip'); } catch (e) {}
  if (mode === '0' || !S.onboarded) return null;
  const t = todayIso(), T = dayTimes(t), h = now.getHours() + now.getMinutes() / 60, band = quipBand(h, T);
  const seed = quipHash(`${t}|${band}|${S.name || ''}`);
  let first = false; try { first = !localStorage.getItem('cutlog.quipSeen'); } catch (e) {}
  const key = `${t}|${band}`;
  /* v118 (Kan, 13 Nov: "doesn't give me those witty greetings anymore"; it had come up about 1 in 5): about 3 in 5, and every day one of
     breakfast, lunch or dinner always gets a line, so no day is without one */
  const sure = ['breakfast', 'lunch', 'dinner'][quipHash(`${t}|sure|${S.name || ''}`) % 3];
  if (!(key in QUIP.show)) QUIP.show[key] = mode === '1' || first || band === sure || seed % 100 < QUIP.P * 100;   // decided once per day part
  if (mode !== '1' && !QUIP.show[key]) return null;
  const n = S.name ? esc(S.name.trim().split(/\s+/)[0]) : '', N = s => n ? s.replace(/\{n\}/g, n) : s.replace(/,? \{n\}/g, '').replace(/\{n\}, /g, '');
  const es = entriesFor(t), logged = s => es.some(e => slotOf(e) === s), tot = dayTotals(t), close = quipHour(T.last);
  const proDone = !!tot && proHit(tot.pro);
  const pick = arr => arr[(seed >>> 8) % arr.length];
  let lines = null, food = null;
  if (band === 'late') {
    lines = pick([
      [`Late-night snack, {n}? Kitchen closed at ${close}.`, `Late-night snack, {n}?`, `Snack o’clock, {n}?`],
      [`Up late, {n}. The fridge can wait.`, `Up late, {n}?`],
      h >= 23 || h < 4 ? [`Midnight munchies, {n}? Kitchen’s closed.`, `Midnight munchies, {n}?`] : [`Kitchen closed at ${close}, {n}. Mostly.`, `Kitchen’s closed, {n}.`],
      ...(proDone ? [[`Protein’s done, {n}. Sleep is next.`, `Protein’s done, {n}.`]] : []),
    ]);
  } else {
    const u = logged(band) ? [] : quipUsual(band), c = u.length ? u[(seed >>> 4) % u.length] : null;
    if (c) {
      food = { ...c, slot: band };
      const Lc = `<b>${esc(quipCap(c.nick[0]))}</b>`, Sc = `<b>${esc(quipCap(c.nick[1]))}</b>`;
      const by = {
        breakfast: [[`Morning, {n}. ${Lc} for breakfast?`, `${Lc} for breakfast, {n}?`, `${Sc} for breakfast, {n}?`, `${Sc} o’clock, {n}?`],
                    [`Rise and dine, {n}. ${Lc}?`, `Rise and dine, {n}. ${Sc}?`, `${Sc} o’clock, {n}?`],
                    [`${Lc} kind of morning, {n}?`, `${Sc} kind of morning, {n}?`, `${Sc} o’clock, {n}?`]],
        lunch: [[`Lunch o’clock, {n}. ${Lc}?`, `Lunch o’clock, {n}. ${Sc}?`, `${Sc} o’clock, {n}?`],
                [`${Lc} for lunch, {n}?`, `${Sc} for lunch, {n}?`, `${Sc} o’clock, {n}?`],
                c.days >= 6 ? [`${Lc} for lunch again, {n}?`, `${Sc} again, {n}?`] : [`Hungry, {n}? ${Lc} is calling.`, `${Sc} is calling, {n}.`, `${Sc} o’clock, {n}?`]],
        snacks: [[`Snack o’clock, {n}. ${Lc}?`, `Snack o’clock, {n}. ${Sc}?`, `${Sc} o’clock, {n}?`],
                 [`Afternoon, {n}. ${Lc} time?`, `${Sc} time, {n}?`]],
        dinner: [[`Evening, {n}. ${Lc} for dinner?`, `${Lc} for dinner, {n}?`, `${Sc} for dinner, {n}?`, `${Sc} tonight, {n}?`],
                 [`Dinner plans, {n}? ${Lc} is calling.`, `${Sc} is calling, {n}.`, `${Sc} tonight, {n}?`],
                 [`${Lc} tonight, {n}? Kitchen closes at ${close}.`, `${Lc} tonight, {n}?`, `${Sc} tonight, {n}?`]],
      };
      lines = pick(by[band]);
    } else if (logged(band)) {
      lines = pick({
        breakfast: [[`Breakfast: handled. Nice, {n}.`, `Breakfast: handled, {n}.`], [`Breakfast done, {n}. Lunch is plotting.`, `Breakfast done, {n}.`]],
        lunch: [[`Lunch: done. Dinner’s up next, {n}.`, `Lunch: done, {n}.`], [`Lunch is in, {n}. Nicely logged.`, `Lunch is in, {n}.`]],
        snacks: [[`Snack logged, {n}. Dinner’s on deck.`, `Snack logged, {n}.`]],
        dinner: [[`Dinner’s in, {n}. Kitchen closes at ${close}.`, `Dinner’s in, {n}.`], ...(proDone ? [[`Protein target: crushed, {n}.`, `Protein: crushed, {n}.`]] : [])],
      }[band]);
    } else {
      lines = pick({
        breakfast: [[`Rise and dine, {n}.`], [`Morning, {n}. Breakfast is calling.`, `Morning, {n}. Breakfast?`]],
        lunch: [[`Lunch o’clock, {n}.`], [`Afternoon, {n}. Lunch is calling.`, `Lunch is calling, {n}.`]],
        snacks: [[`Snack o’clock, {n}?`], [`Afternoon, {n}. Snack time?`, `Snack time, {n}?`]],
        dinner: [[`Evening, {n}. What’s for dinner?`, `What’s for dinner, {n}?`], [`Dinner o’clock, {n}.`]],
      }[band]);
    }
  }
  if (first) try { localStorage.setItem('cutlog.quipSeen', t); } catch (e) {}
  return { band, key, forms: lines.map(N), food };
}
// the longest version that fits on one line
function quipFit() {
  const g = $('greet'), q = QUIP.cur; if (!g || !q) return;
  const box = g.parentElement, sh = s => { g.innerHTML = s; };
  let i = 0;
  if (box && box.clientWidth) for (; i < q.forms.length - 1; i++) { sh(q.forms[i]); if (g.scrollWidth <= g.clientWidth + 1 && box.scrollWidth <= box.clientWidth + 1) break; }
  else i = q.forms.length - 1;
  sh(q.forms[i]); g.dataset.form = i;
}
let quipRz = 0; addEventListener('resize', () => { clearTimeout(quipRz); quipRz = setTimeout(() => safe(quipFit), 150); });
function quipTap(e) {
  if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
  const q = QUIP.cur; if (!q?.food) return; if (e.type === 'keydown') e.preventDefault();
  haptic(); day = todayIso(); renderAll();
  openAmount(q.food.food, { qty: q.food.qty, unit: q.food.unit, oil: q.food.oil }, { slot: q.food.slot });
}
$('greet')?.addEventListener('click', quipTap); $('greet')?.addEventListener('keydown', quipTap);
setInterval(() => safe(renderHeader), 60000);   // the day part moves on while the app is open

/* ---------- meal slots ---------- */
const SLOTS = [['breakfast', 'Breakfast'], ['lunch', 'Lunch'], ['dinner', 'Dinner'], ['snacks', 'Snacks']];
function timeSlot(at) {
  const d = new Date(at || Date.now()), h = d.getHours() + d.getMinutes() / 60;
  return h < 11.5 ? 'breakfast' : h < 16 ? 'lunch' : h < 21.5 ? 'dinner' : 'snacks';
}
function slotOf(e) { return e.slot || timeSlot(e.at); }
function defaultSlot(foodId) {
  if (PUSH_SLOT && Date.now() < PUSH_SLOT.until) return PUSH_SLOT.slot;   // v91: opened from a meal alert
  if (foodId && S.slotPref?.[foodId]) return S.slotPref[foodId];       // where you usually log this food
  const h = new Date().getHours() + new Date().getMinutes() / 60, t = dayTimes(day);
  if (day === todayIso() && h < t.lunch + 1.5 && !entriesFor(day).some(e => slotOf(e) === 'breakfast')) return 'breakfast';  // first meal of a late morning
  return slotByTimes(h, t);
}
/* v150: the meal a new log goes in follows that day's meal times (You → Meal times, off days included). With the usual times
   (8, 12:30, 6:30, 8 pm) the edges are exactly the old fixed ones: breakfast to 11:30, lunch to 4 pm, dinner to 9:30 pm.
   Entries saved without a meal (very old ones) still use the fixed hours in timeSlot, so old days never move. */
function slotByTimes(h, t) {
  return h < t.lunch - 1 ? 'breakfast' : h < Math.min(t.lunch + 3.5, t.dinner - 1) ? 'lunch' : h < t.last + 1.5 ? 'dinner' : 'snacks';
}
function slotChips(sel) { return `<div class="chips slots" id="aSlot" role="group" aria-label="Meal">${SLOTS.map(([k, l]) => `<button class="chip" data-s="${k}" aria-pressed="${k === sel}">${l}</button>`).join('')}</div>`; }

/* ---------- log actions ---------- */
function addEntry(name, kcal, pro, detail, src, slot) {
  const e = { id: uid(), name, kcal: r1(kcal), pro: r1(pro), detail: detail || '', at: Date.now(), slot: slot || defaultSlot(src?.food?.id) };
  if (src) { e.food = src.food; e.qty = src.qty; e.unit = src.unit; setFib(e, src.fib); if (src.oil) e.oil = src.oil; if (src.adds?.length) e.adds = src.adds; snapMealEntry(e); }   // v114: a meal keeps its ingredients
  (S.log[day] ||= []).push(e);
  if (e.food?.id && day === todayIso()) flLogged(e.food.id);   // v97: logged from What fits
  touchDay(day); renderTotals(); renderRows(); haptic();
  return e;
}
/* v95: take a just-logged entry back out (the Undo on "Added …") */
function unlogEntry(id, d) {
  const list = S.log[d] || [], i = list.findIndex(x => x.id === id); if (i < 0) return null;
  const [gone] = list.splice(i, 1); if (!list.length) delete S.log[d];
  touchDay(d); renderTotals(); renderRows(); if (SH.open && $('sheetTitle').textContent === 'Plan my day') renderPlan();
  return { gone, i };
}
function removeEntry(id) {
  const el = document.querySelector(`.row[data-id="${CSS.escape(id)}"]`);
  if (el && !REDUCED && !el.classList.contains('row-out')) {
    el.style.height = el.offsetHeight + 'px'; el.getBoundingClientRect(); el.classList.add('row-out');
    haptic(); setTimeout(() => doRemoveEntry(id), 230); return;
  }
  doRemoveEntry(id);
}
function doRemoveEntry(id) {
  const list = entriesFor(day), i = list.findIndex(x => x.id === id); if (i < 0) return;
  const [gone] = list.splice(i, 1), d = day;
  if (!list.length) delete S.log[d];
  touchDay(d); renderTotals(); renderRows();
  toast(`Removed ${gone.name}`, { label: 'Undo', fn: () => { (S.log[d] ||= []).splice(i, 0, gone); touchDay(d); renderTotals(); renderRows(); } });
}
const NOT_SAVED = ['built-in', 'meal', 'entry', 'cooked', 'chain', 'idea'];   // v67: chain menu items and home ideas are never saved as foods
/* v50: Recent, meal ingredients and logged entries keep a copy of a food from when it was used. If you've fixed the saved
   food since (fibre, Edit numbers), new logs use the saved one, and an old copy never overwrites it. */
const freshFood = f => {
  if (f?.cookOf) { const p = S.foods.find(x => x.id === f.cookOf); return (p && cookedOf(p)) || f; }   // v61: rebuilt from the saved package
  return (f && !NOT_SAVED.includes(f.source) && S.foods.find(x => x.id === f.id)) || f;
};
function rememberFood(f) {
  if (!NOT_SAVED.includes(f.source)) {
    const i = S.foods.findIndex(x => x.id === f.id);
    if (i >= 0) S.foods[i] = f; else S.foods.unshift(f);
  }
}
function pushRecent(f, qty, unit) {
  if (NOT_SAVED.includes(f.source) && !['built-in', 'cooked', 'chain', 'idea'].includes(f.source)) return;
  f = freshFood(f);
  S.recent = [{ food: f, qty, unit }, ...S.recent.filter(r => r.food.id !== f.id)].slice(0, 12);
}

/* ---------- toast ---------- */
let toastTimer, toastNext = null;
function hideToast() { const t = $('toast'); t.classList.remove('in'); clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; toastRoom(); if (toastNext) { const [m, a] = toastNext; toastNext = null; setTimeout(() => toast(m, a), 120); } }, 260); }
/* opts.wait (v53): if a message with a button (like Undo) is still up, show this one right after it instead of covering it */
function toast(msg, action, opts) {
  const t = $('toast');
  if (opts?.wait && !t.hidden && t.querySelector('.toast-act')) { toastNext = [msg, action]; return; }
  toastNext = null; clearTimeout(toastTimer); t.textContent = ''; t.hidden = false;
  requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add('in')));
  const m = document.createElement('span'); m.className = 'toast-msg'; m.textContent = msg; t.appendChild(m);
  if (action) {
    const b = document.createElement('button'); b.className = 'toast-act'; b.textContent = action.label;
    b.onclick = () => { hideToast(); haptic(); action.fn(); };
    t.appendChild(b);
  }
  toastTimer = setTimeout(hideToast, action ? 5000 : 2600);
  toastRoom();
}
/* v92: a message shown while a panel is open docks at the panel's bottom edge, and the panel makes room for it (it grows by
   the message's height, or its scrolling part gets that much shorter when it's already full height), so the message never sits on the panel's
   buttons or text. Kan's screenshot: "Dinner left open" landed on the note under Shuffle in Plan my day, because the message
   sat at the height of the hidden tab bar, in the middle of the panel's content. */
function toastRoom() {
  const t = $('toast'), on = SH.open && !t.hidden, root = document.documentElement;
  const had = sheetEl.classList.contains('toast-room');
  if (!on) { root.classList.remove('toast-sheet'); if (had) { const h0 = sheetEl.getBoundingClientRect().height; sheetEl.classList.remove('toast-room'); if (SH.open) glideSheet(h0); } return; }
  const room = Math.ceil(t.getBoundingClientRect().height) + 24;     // the message, 14 px under it and 10 px above it
  const h0 = sheetEl.getBoundingClientRect().height;
  sheetEl.style.setProperty('--toast-room', room + 'px'); sheetEl.classList.add('toast-room');
  const gap = WIDE_Q.matches ? Math.max(0, Math.round((innerHeight - sheetEl.offsetHeight) / 2)) : 0;   // laptop: a centred window
  root.style.setProperty('--sheet-gap', gap + 'px'); root.classList.add('toast-sheet');
  if (!had) glideSheet(h0);
}
/* When building a meal, food flows hand their result back here instead of logging it */
let pick = null, draft = null;

/* ---------- sheet (draggable, with resting points like iOS) ---------- */
const sheetEl = $('sheet'), scrimEl = $('scrim'), sheetBody = $('sheetBody');
const SH = { y: 0, open: false, hideTimer: null, drag: null };
let onSheetClose = null;
const EASE = 'cubic-bezier(.2,.8,.2,1)';
function sheetH() { return sheetEl.offsetHeight || 1; }
function detents() { return [0, sheetH()]; }   // open where it opens, or closed
const WIDE_Q = matchMedia('(min-width: 980px)');
function setY(y, animate) {
  SH.y = y;
  if (WIDE_Q.matches) {                        // laptop: a centered window that fades and lifts in
    const p = Math.max(0, Math.min(1, 1 - y / sheetH()));
    const tr = animate ? `transform .3s ${EASE}, opacity .22s` : 'none';
    sheetEl.style.transition = tr;
    sheetEl.style.transform = `translate(-50%, calc(-50% + ${(1 - p) * 24}px)) scale(${0.96 + 0.04 * p})`;
    sheetEl.style.opacity = p;
    scrimEl.style.transition = animate ? 'opacity .3s' : 'none'; scrimEl.style.opacity = p;
    $('app').style.transform = '';
    return;
  }
  sheetEl.style.opacity = '';
  const tr = animate ? `transform .36s ${EASE}` : 'none';
  sheetEl.style.transition = tr; sheetEl.style.transform = `translateY(${y}px)`;
  const p = Math.max(0, Math.min(1, 1 - y / sheetH()));
  scrimEl.style.transition = animate ? 'opacity .36s' : 'none'; scrimEl.style.opacity = p;
  const app = $('app');
  app.style.transition = animate ? tr : 'none';
  app.style.transformOrigin = `50% ${$('scroller').scrollTop + innerHeight / 2}px`;
  app.style.transform = p > 0.001 ? `scale(${1 - 0.04 * p})` : '';
}
/* v141: a Back arrow beside the panel's title (Kan, 11 Dec, with a screenshot of How much?: "we need a back button"). How much?
   gets opts.back = {label, fn} from the screen that opened it (search with your words and results, the scanner, My meals,
   More ideas, Plan my day, its Add food list, the meal builder, a saved food) and keeps it through its own redraws
   (Raw/Cooked, Fix them, Change ingredients). Opened from Today (a row, What fits, the greeting) it has nowhere to go back to. */
function sheetBackTo(b) {
  const el = $('sheetBack'); if (!b) return;
  el.hidden = false; el.setAttribute('aria-label', b.label || 'Back'); el.title = b.label || 'Back';
  el.onclick = () => { haptic(); b.fn(); };
}
function openSheet(title, html, cleanup) {
  if (onSheetClose) { try { onSheetClose(); } catch (e) {} }
  clearTimeout(SH.hideTimer);
  const swapping = SH.open;
  const h0 = swapping ? sheetEl.getBoundingClientRect().height : 0;   // v54: measured before the typing lock below is cleared
  sheetBody.onclick = null; sheetEl.style.minHeight = '';
  $('sheetBack').hidden = true; $('sheetBack').onclick = null;   // v141: a panel shows Back only when it says where to (sheetBackTo)
  $('sheetTitle').textContent = title;
  sheetBody.innerHTML = html;
  if (swapping) { replay(sheetBody, 'swap-in'); replay($('sheetTitle'), 'swap-in'); glideSheet(h0); }
  sheetBody.scrollTop = 0;
  watchAdd(); if (!$('toast').hidden) requestAnimationFrame(toastRoom);   // v92
  onSheetClose = cleanup || null;
  sheetEl.style.pointerEvents = ''; scrimEl.style.pointerEvents = '';
  if (!SH.open) {
    SH.open = true;
    sheetEl.hidden = false; scrimEl.hidden = false;
    $('scroller').style.overflowY = 'hidden';
    setY(sheetH(), false);
    sheetEl.getBoundingClientRect();          // commit the start position before animating in
    requestAnimationFrame(() => setY(0, true));
  } else if (SH.y !== 0) setY(0, true);
}
/* v70: How much?'s Add / Save changes button sticks to the bottom of a long panel (v66), with a panel-coloured shadow so
   rows scrolling under it don't show through. That shadow is only drawn while the button is actually stuck (.stuck);
   otherwise it smudged the meal chips above it and covered the top of the button below (Kan: Move to another day). */
let addRO = null;
function stickAdd() {
  const add = $('aAdd');
  if (!add || !add.isConnected || !sheetBody.contains(add)) { if (addRO) { addRO.disconnect(); addRO = null; } return; }
  let p = add.previousElementSibling;
  while (p && !p.getClientRects().length) p = p.previousElementSibling;     // skip hidden rows (spoon note)
  const stuck = !!p && add.getBoundingClientRect().top < p.getBoundingClientRect().bottom + 11;   // 12 px gap when in its own place
  if (add.classList.contains('stuck') !== stuck) add.classList.toggle('stuck', stuck);
}
function watchAdd() {
  if (addRO) { addRO.disconnect(); addRO = null; }
  if (!sheetBody._stickWatch) { sheetBody._stickWatch = true; sheetBody.addEventListener('scroll', stickAdd, { passive: true }); }
  if (!$('aAdd') || !sheetBody.contains($('aAdd'))) return;
  if (typeof ResizeObserver !== 'undefined') {
    addRO = new ResizeObserver(stickAdd); addRO.observe(sheetBody); [...sheetBody.children].forEach(c => addRO.observe(c));
  }
  stickAdd(); requestAnimationFrame(stickAdd);
}
/* v54: when one screen in the panel replaces another, the panel glides to its new height instead of jumping */
function glideSheet(h0) {
  if (REDUCED || !h0 || typeof sheetEl.animate !== 'function') return;
  if (sheetEl._glide) sheetEl._glide.cancel();
  const h1 = sheetEl.getBoundingClientRect().height; if (Math.abs(h1 - h0) < 6) return;
  sheetEl.style.overflow = 'hidden';
  const a = sheetEl._glide = sheetEl.animate({ height: [h0 + 'px', h1 + 'px'] }, { duration: 320, easing: EASE_OUT });
  a.onfinish = a.oncancel = () => { if (sheetEl._glide === a) { sheetEl._glide = null; sheetEl.style.overflow = ''; } };
}
function closeSheet() {
  if (draft) markDraft('open', false);   // left the meal on purpose: keep it in My meals, don't pop it up next launch
  const unsaved = draft && draft.touched && loadDraft() ? draft : null;   // v53: closed without Save meal
  pick = null; draft = null; PUSH_SLOT = null;   // v91
  if (onSheetClose) { try { onSheetClose(); } catch (e) {} onSheetClose = null; }
  if (!SH.open) return;
  SH.open = false; SH.drag = null; toastRoom();   // v92: the message goes back above the tab bar
  if (adjPending) setTimeout(() => safe(adjCheck), 700);   // v89: the calorie check-in waits for panels to close
  safe(renderTotals);   // v50: changes made in a panel (fixing a food, saving a meal) show on Today right away
  sheetEl.style.pointerEvents = 'none'; scrimEl.style.pointerEvents = 'none';
  setY(sheetH(), true);
  if (unsaved) toast(unsaved.id ? 'Meal changes not saved yet' : 'New meal not saved yet',
    { label: 'Save', fn: () => { if (saveMealFrom(unsaved)) toast('Meal saved'); } }, { wait: true });
  clearTimeout(SH.hideTimer);
  SH.hideTimer = setTimeout(() => {
    sheetEl.hidden = true; scrimEl.hidden = true;
    sheetEl.style.pointerEvents = ''; scrimEl.style.pointerEvents = '';
    $('scroller').style.overflowY = ''; $('app').style.transform = ''; sheetEl.style.minHeight = '';
  }, 360);
}
/* While typing a search, the panel may grow but never shrink. Fewer results would otherwise
   pull it down behind the iPhone keyboard, hiding the search box. */
function holdSheetHeight() {
  if (!SH.open) return;
  const h = Math.max(sheetEl.offsetHeight, parseFloat(sheetEl.style.minHeight) || 0);
  if (h > 0) sheetEl.style.minHeight = h + 'px';
}
$('sheetClose').onclick = closeSheet;
scrimEl.onclick = closeSheet;
document.addEventListener('keydown', e => { if (e.key === 'Escape' && SH.open) closeSheet(); });

/* finger tracking */
function dragStart(y, t, target) {
  if (!SH.open || WIDE_Q.matches) return;
  if (target && target.closest && target.closest('.wh-chart, .ml-grip')) return;   // v55 (v113: or a meal being dragged): dragging along the weight chart reads it, it doesn't move the panel
  SH.drag = { y0: y, startY: SH.y, mode: null, inBody: sheetBody.contains(target), samples: [[y, t]] };
}
function dragMove(y, t, e) {
  const d = SH.drag; if (!d) return;
  if (!d.mode) {
    const dy = y - d.y0;
    if (Math.abs(dy) < 6) return;
    const atTop = sheetBody.scrollTop <= 0;
    d.mode = !d.inBody || (dy > 0 && atTop) ? 'drag' : 'scroll';
    d.y0 = y;
  }
  if (d.mode !== 'drag') return;
  if (e.cancelable) e.preventDefault();
  let ny = d.startY + (y - d.y0);
  if (ny < 0) ny = -Math.pow(-ny, 0.7);      // rubber band above the top
  setY(ny, false);
  d.samples.push([y, t]); if (d.samples.length > 5) d.samples.shift();
}
function dragEnd() {
  const d = SH.drag; SH.drag = null;
  if (!d || d.mode !== 'drag') return;
  const b = d.samples[d.samples.length - 1], a = d.samples.find(s => b[1] - s[1] <= 80) || d.samples[0];
  const v = b[1] > a[1] ? (b[0] - a[0]) / (b[1] - a[1]) : 0;   // px per ms, + is down
  const ds = detents(), closed = ds[ds.length - 1];
  const moved = SH.y - d.startY;
  let target;
  // close on a downward flick or when pulled past a third of the way; otherwise spring back
  if (v > 1 || (moved > sheetH() / 3 && v > -0.2)) target = closed;
  else target = 0;
  if (target >= closed - 1) closeSheet(); else setY(target, true);
}
sheetEl.addEventListener('touchstart', e => dragStart(e.touches[0].clientY, e.timeStamp, e.target), { passive: true });
sheetEl.addEventListener('touchmove', e => dragMove(e.touches[0].clientY, e.timeStamp, e), { passive: false });
sheetEl.addEventListener('touchend', dragEnd);
sheetEl.addEventListener('touchcancel', dragEnd);
/* mouse: drag by the handle or title bar on a laptop */
sheetEl.addEventListener('pointerdown', e => {
  if (e.pointerType !== 'mouse' || !e.target.closest('.grab, .sheet-head') || e.target.closest('button')) return;
  dragStart(e.clientY, e.timeStamp, e.target);
  const mv = ev => dragMove(ev.clientY, ev.timeStamp, ev);
  const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); dragEnd(); };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
});
addEventListener('resize', () => { if (SH.open && !SH.drag) setY(0, false); });

/* ---------- amount step (shared by every flow) ---------- */
function openAmount(f, preset, opts = {}) {
  if (!opts.editId) { f = freshFood(f); airyFix(f); }     // v104
  if (!opts.editId && !opts.asIs && !pick && lastCooked(f.id) && pkgPair(f)) {        // v61: you logged it cooked last time
    f = cookedOf(f);
    if (preset?.unit && !unitsFor(f).some(u => u.key === preset.unit)) preset = { ...preset, qty: 100, unit: 'g' };
  }
  const units = unitsFor(f);
  if (!units.length) { toast('This food has no calorie data. Try the label photo instead.'); return; }
  const canLast = isCan(f) && S.recent.find(r => r.food?.id === f.id && units.some(u => u.key === r.unit))?.unit;   // v149: drained or with liquid, as you logged it last
  let unit = preset?.unit && units.some(u => u.key === preset.unit) ? preset.unit
    : isCan(f) ? canLast || 'g'
    : (units.find(u => u.key === 'piece') || units.find(u => u.key === 'serving') || units[0]).key;
  const startQty = preset?.qty ?? (bigUnit(unit) ? (unit === 'ml' ? 250 : 100) : 1);
  const dayName = $('dayLabel').textContent;
  const editing = opts.editId, picking = pick;
  const editEntry = editing ? entriesFor(day).find(x => x.id === editing) : null;
  let slot = editEntry ? slotOf(editEntry) : defaultSlot(f.id);
  const cta = picking ? picking.label : editing ? 'Save changes' : `Add to ${dayName === 'Today' ? 'today' : dayName}`;
  const base = baseOf(f), twin = twinOf(f);
  const canOil = (!picking || !!picking.oil) && !!(base.cook || pkgPair(f)?.raw.cook);   // v112: a plan's food keeps its oil          // whole foods you cook yourself; dishes already include their oil, meals add it as an ingredient
  let oil = canOil ? oilKey(preset?.oil) : null;
  const canAdd = !picking && isSubItem(f);                                   // v75: sauce and cheese on Subway subs and salads
  let adds = canAdd ? cleanAdds(f, preset?.adds) : [];
  if (opts.slot) slot = opts.slot;
  const goBack = opts.back || null;
  openSheet(editing ? 'Edit entry' : 'How much?', `
    <div class="food-head" id="aFood" data-id="${esc(f.id)}"><button type="button" class="pin" id="aPin" aria-pressed="${isPinned(f.cookOf || f.id)}" aria-label="Pin this food">★</button><strong>${esc(f.name)}</strong><span>${esc([f.brand, perLine(f)].filter(Boolean).join(' · '))}</span><span class="ns-row" id="aNs">${nsBadge(f, true)}</span><button type="button" class="linkbtn fh-lbl" id="aLbl">Nutrition label ›</button></div>${avoidHtml(f)}
    ${twin ? `<div class="seg2 st" id="aState" role="group" aria-label="Weighed raw or cooked">${[base, twin].sort((a, b) => stateOf(a) === 'cooked' ? 1 : stateOf(b) === 'cooked' ? -1 : 0).map(x => `<button type="button" data-st="${esc(x.name)}" aria-pressed="${x.name === base.name}">${stateOf(x) === 'dry' ? 'Dry weight' : stateOf(x) === 'raw' ? 'Raw weight' : 'Cooked'}</button>`).join('')}</div>
    <p class="st-hint">Pick how it was when you measured it. Cooking changes the weight, so the numbers differ.${f.cookOf || pkgPair(f) ? ' Cooked is worked out from the package.' : ''}</p>` : ''}
    <div class="stepper">
      <button id="aMinus" aria-label="Less">−</button>
      <input id="aQty" type="number" inputmode="decimal" step="any" min="0" value="${startQty}" aria-label="Amount">
      <button id="aPlus" aria-label="More">+</button>
    </div>
    ${usualHtml(f, startQty, unit)}
    <div class="chips" id="aUnits" role="group" aria-label="Unit">${units.map(u => `<button class="chip" data-u="${u.key}" aria-pressed="${u.key === unit}" title="${esc(u.long || u.label)}">${esc(u.key === 'serving' && f.servingLabel ? 'serving · ' + servLabel(f) : u.label)}</button>`).join('')}</div>
    <div class="result"><div><span class="num" id="aK">0</span><small>kcal</small></div><div class="pro"><span class="num" id="aP">0g</span><small>protein</small></div></div>
    <p class="fib-line" id="aNut" hidden><span id="aM" hidden></span><span id="aF" hidden></span></p>
    ${canOil ? `<div class="oil"><span class="oil-k">Cooked with oil or butter?</span><div class="chips" id="aOil" role="group" aria-label="Cooking oil">${Object.entries(OIL).map(([k, o]) => `<button class="chip" data-oil="${k}" aria-pressed="${k === (oil || 'none')}">${o.t}${o.k ? ` <small>+${o.k}</small>` : ''}</button>`).join('')}</div></div>` : ''}
    ${canAdd ? addsHtml(f, adds) : ''}
    ${picking ? '' : slotChips(slot)}
    ${f.est ? '<p class="hint">Recipes and portions vary a lot, especially with oil. This is a typical estimate; tap "Numbers look wrong?" to set your own.</p>' : ''}
    ${f.kcal100 != null ? `<details class="hand" id="aHand"><summary>No scale? Estimate with your hand</summary>
      <div class="hand-rows">
        <div><b>Palm</b><span>About 100 g. Chicken, fish, meat, tofu. Size and thickness of your palm, no fingers.</span></div>
        <div><b>Fist</b><span>About 1 cup. Rice, pasta, swallow, yam, potatoes, cereal.</span></div>
        <div><b>Cupped hand</b><span>About ½ cup. Beans, nuts, chips, fruit, snacks.</span></div>
        <div><b>Thumb</b><span>About 1 tablespoon. Oil, butter, peanut butter. Use the tbsp unit.</span></div>
        <p class="hint">Use your own hand. It scales with your body, which keeps your portions consistent.</p>
      </div></details>` : ''}
    ${/^(plate|bowl)$/.test(f.pieceLabel || '') && f.piece ? `<details class="hand" id="aPlate"><summary>Which ${f.pieceLabel} size?</summary>
      <div class="plates">${['s', 'm', 'l'].map((k, i) => `<div><svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="${[18, 25, 30][i]}" class="pl"/><ellipse cx="32" cy="${33 - i}" rx="${[9, 15, 21][i]}" ry="${[5, 8, 12][i]}" class="fd"/></svg><b>${['Small', 'Regular', 'Large'][i]}</b><span>${PLATE_HINT[f.pieceLabel][k]}</span></div>`).join('')}</div>
      <p class="hint">Regular is about ${Math.round(f.piece)} g. Small is about 60% of that, large about 1½ times.</p></details>` : ''}
    <p class="hint" id="aNote" hidden>Spoon sizes are approximate: about 15 g per tablespoon and 5 g per teaspoon. A heaping spoon is closer to 25 g.</p>
    ${moreNote(f)}
    ${canHtml(f, editing)}
    <button class="btn" id="aAdd">${esc(cta)}</button>
    ${picking?.alt ? `<button class="btn ghost" id="aAlt">${esc(picking.alt.label)}</button>` : ''}
    ${f.source === 'meal' && (!picking || picking.adj) && adjBase(f, startQty, unit) ? '<button class="btn ghost" id="aAdj">Change ingredients for this time</button>' : ''}
    ${f.source === 'idea' && !picking && !editing ? '<button class="btn ghost" id="aIdeaMeal">Save as one of my meals</button>' : ''}
    ${NOT_SAVED.includes(f.source) && !f.cookOf ? '' : '<button class="btn ghost" id="aFix">Numbers look wrong? Fix them</button>'}
    ${editing ? '<button class="btn ghost" id="aMove">Move to another day</button><button class="btn danger" id="aDel">Remove from log</button>' : ''}`);
  sheetBackTo(goBack);   // v141
  const upd = () => {
    const v = calc(f, parseFloat($('aQty').value), unit);
    if (oil && v.kcal > 0) v.kcal += OIL[oil].k;
    if (adds.length) { const x = addsVal(f, adds, parseFloat($('aQty').value)); v.kcal += x.kcal; v.pro += x.pro; }
    animateNum($('aK'), v.kcal, undefined, 220); animateNum($('aP'), v.pro, fmtP, 220);
    let fibTxt = v.fib != null && v.fib >= 0.05 ? `${fmtG(v.fib)}g fibre` : null;   // v62: no "0g fibre" on eggs, meat and fish
    if (v.fib == null && v.kcal > 0) {      // v50: a meal with some ingredients missing fibre data
      const pf = mealPartFood(mealOf(f)), pv = pf && calc(pf, parseFloat($('aQty').value), unit);
      if (pv?.fib != null && Math.abs(pv.kcal - v.kcal) <= Math.max(3, pv.kcal * 0.03)) fibTxt = `at least ${fmtG(pv.fib)}g fibre (not every ingredient has fibre data)`;
    }
    $('aF').hidden = !fibTxt || !(v.kcal > 0); if (fibTxt) $('aF').textContent = fibTxt;
    const mFat = v.fat != null ? v.fat + (oil ? OIL[oil].k / 9 : 0) : null;     // v84: oil counts as fat
    $('aM').hidden = v.carb == null || !(v.kcal > 0) || adds.length > 0; if (v.carb != null) $('aM').textContent = `${fmtG(v.carb)}g carbs · ${fmtG(mFat)}g fat`;
    $('aNut').hidden = $('aM').hidden && $('aF').hidden;      // carbs, fat and fibre share one line
    $('aNote').hidden = !['tbsp', 'tsp'].includes(unit);
    if (HAND.includes(unit) && $('aHand') && !$('aHand').dataset.seen) {   // teaches the first couple of times, then stays tucked away
      $('aHand').dataset.seen = '1';
      let n = 0; try { n = +localStorage.getItem('cutlog.handGuide') || 0; localStorage.setItem('cutlog.handGuide', n + 1); } catch (e) {}
      if (n < 2) $('aHand').open = true;
    }
  };
  const bump = dir => { const q = parseFloat($('aQty').value) || 0; $('aQty').value = fmtQty(Math.max(0, q + dir * stepFor(unit))); upd(); };
  $('aMinus').onclick = () => bump(-1); $('aPlus').onclick = () => bump(1);
  $('aQty').oninput = upd;
  $('aUnits').onclick = e => {
    const b = e.target.closest('[data-u]'); if (!b) return;
    const prev = unit, q0 = parseFloat($('aQty').value);
    unit = b.dataset.u; haptic();
    [...$('aUnits').children].forEach(c => c.setAttribute('aria-pressed', c.dataset.u === unit));
    /* v96: to or from ml / fl oz, keep the same amount (1 serving of 250 ml -> 250 ml -> 8.5 fl oz) */
    const us = unitsFor(f), ua = us.find(x => x.key === prev), ub = us.find(x => x.key === unit);
    if ((LIQ_UNITS.includes(unit) || LIQ_UNITS.includes(prev)) && q0 > 0 && ua?.g && ub?.g) {
      const x = q0 * ua.g / ub.g;
      $('aQty').value = fmtQty(unit === 'ml' ? Math.max(5, Math.round(x / 5) * 5) : unit === 'g' ? Math.max(1, Math.round(x)) : Math.max(0.1, Math.round(x * 10) / 10));
    } else {
      if (bigUnit(unit) && parseFloat($('aQty').value) < 10) $('aQty').value = unit === 'ml' ? 250 : 100;
      if (!bigUnit(unit) && parseFloat($('aQty').value) >= 10) $('aQty').value = 1;
    }
    upd();
  };
  upd(); enrichFood(f); recheckServing(f, editing); dietFill(f);   // v131
  $('aLbl').onclick = () => {   // v142: the full label for this amount (and Back to How much? at the same amount)
    const q = parseFloat($('aQty').value); if (!(q > 0)) { toast('Enter how much you had.'); return; }
    haptic(); openNutLabel(nlFromFood(f, q, unit, oil, adds), { label: 'Back to How much?', fn: () => openAmount(f, { qty: q, unit, oil, adds }, { ...opts, slot, asIs: true }) });
  };
  $('aPin').onclick = () => { const on = togglePin(f); $('aPin').setAttribute('aria-pressed', on); toast(on ? 'Pinned. It sits at the top of search.' : 'Unpinned'); };
  if ($('aUsual')) $('aUsual').onclick = e => {      // v66: one tap for an amount you usually have
    const b = e.target.closest('[data-q]'); if (!b) return;
    unit = b.dataset.u; $('aQty').value = b.dataset.q; haptic();
    [...$('aUnits').children].forEach(c => c.setAttribute('aria-pressed', c.dataset.u === unit));
    [...$('aUsual').querySelectorAll('[data-q]')].forEach(c => c.setAttribute('aria-pressed', c === b));
    $('aUnits').querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    upd();
  };
  $('aQty').addEventListener('input', () => $('aUsual')?.querySelectorAll('[data-q]').forEach(c => c.setAttribute('aria-pressed', c.dataset.q === $('aQty').value && c.dataset.u === unit)));
  if ($('aState')) $('aState').onclick = e => {
    const b = e.target.closest('[data-st]'); if (!b || b.dataset.st === base.name) return;
    const to = [base, twin].find(x => x.name === b.dataset.st); if (!to) return;
    haptic();
    let q = parseFloat($('aQty').value) || 0, u = unit;
    if (!unitsFor(to).some(x => x.key === u)) { const g = unitsFor(f).find(x => x.key === u)?.g; q = g ? Math.round(q * g) : 100; u = 'g'; }   // same amount, in grams
    openAmount(to, { qty: q, unit: u, oil }, { ...opts, slot, asIs: true });
  };
  if ($('aOil')) $('aOil').onclick = e => {
    const b = e.target.closest('[data-oil]'); if (!b) return;
    oil = oilKey(b.dataset.oil); haptic();
    [...$('aOil').children].forEach(c => c.setAttribute('aria-pressed', c.dataset.oil === (oil || 'none')));
    upd();
  };
  if ($('aAdds')) $('aAdds').onclick = e => {
    const b = e.target.closest('[data-add]'); if (!b) return;
    const k = b.dataset.add, a = SUB_ADD[k]; haptic();
    if (k === 'none') adds = adds.filter(x => SUB_ADD[x].t !== 'sauce');
    else if (k === 'nocheese') adds = adds.filter(x => SUB_ADD[x].t !== 'cheese');
    else if (adds.includes(k)) adds = adds.filter(x => x !== k);
    else adds = cleanAdds(f, [...adds.filter(x => a.t === 'sauce' || SUB_ADD[x].t !== 'cheese'), k]);   // any sauces, one cheese
    $('aAdds').querySelectorAll('[data-add]').forEach(c => c.setAttribute('aria-pressed', c.dataset.add === 'none' ? !adds.some(x => SUB_ADD[x].t === 'sauce') : c.dataset.add === 'nocheese' ? !adds.some(x => SUB_ADD[x].t === 'cheese') : adds.includes(c.dataset.add)));
    upd();
  };
  const fade = () => { const c = $('aUnits'); if (c) c.classList.toggle('more', c.scrollLeft + c.clientWidth < c.scrollWidth - 4); };
  $('aUnits').addEventListener('scroll', fade, { passive: true }); requestAnimationFrame(fade); setTimeout(fade, 400);
  requestAnimationFrame(() => {      // v61: the chosen unit is always in view (5 tbsp hiding off the edge read as 5 servings)
    const c = $('aUnits'), b = c?.querySelector('[aria-pressed="true"]'); if (!b) return;
    const cr = c.getBoundingClientRect(), br = b.getBoundingClientRect();
    if (br.right > cr.right - 24 || br.left < cr.left) { c.scrollLeft += br.left - cr.left - 16; fade(); }
  });
  if ($('aSlot')) $('aSlot').onclick = e => {
    const b = e.target.closest('[data-s]'); if (!b) return;
    slot = b.dataset.s; haptic();
    [...$('aSlot').children].forEach(c => c.setAttribute('aria-pressed', c.dataset.s === slot));
  };
  if ($('aCanSave')) $('aCanSave').onclick = () => {      // v149: the drained weight of one can, weighed
    const g = parseFloat($('aCanG').value), sv = S.foods.find(x => x.id === f.id);
    if (!sv || !(g >= sv.canMl * 0.2 && g <= sv.canMl * 1.1)) { toast('Enter the drained grams from one can.'); return; }
    const q = parseFloat($('aQty').value) || 1, t = canSetDrained(f.id, Math.round(g)); if (!t) return;
    haptic(); openAmount(t, { qty: q, unit, oil }, { ...opts, slot, asIs: true });
    toast(`Saved: 1 can = ${Math.round(g)} g drained`); setTimeout(() => offerRecount(t.id), 2700);
  };
  if ($('aDel')) $('aDel').onclick = () => { closeSheet(); removeEntry(editing); };
  if ($('aMove')) $('aMove').onclick = () => openMoveDay(editing);
  if ($('aIdeaMeal')) $('aIdeaMeal').onclick = () => saveIdeaMeal(f);
  if ($('aFix')) $('aFix').onclick = () => {
    const was = { preset: { qty: parseFloat($('aQty').value) || 1, unit, oil }, opts: { ...opts, slot } };   // v50: come back to the same amount
    if (f.cookOf) {     // v65: on the Cooked view, fix the pack's label numbers, then come back to Cooked
      const pk = S.foods.find(x => x.id === f.cookOf) || PKG_SEEN.get(f.cookOf); if (!pk) return;
      const pg = pk.servingG || null, pp = pk.kcalServ != null ? { kcal: pk.kcalServ, pro: pk.proServ } : pg ? { kcal: pk.kcal100 * pg / 100, pro: (pk.pro100 || 0) * pg / 100 } : { kcal: pk.kcal100, pro: pk.pro100 };
      openSheet('Fix the numbers', `<p class="hint">Enter what the package label says for one serving (the raw or dry numbers). Cooked is worked out from them.</p><div id="labelOut"></div>`);
      labelForm($('labelOut'), { kcal: Math.round(pp.kcal), pro: r1(pp.pro || 0), fib: fibPerServ(pk, pg), ...macPerServ(pk, pg), servingG: pg || (pk.kcalServ == null ? 100 : null) }, '', pk.barcode || null, pk.name, pk.id, { ...was, cooked: true, src: pk });
      sheetBackTo({ label: 'Back to How much?', fn: () => openAmount(f, was.preset, { ...was.opts, asIs: true }) });   // v141
      return;
    }
    const g = f.servingG || null;
    const per = f.kcalServ != null ? { kcal: f.kcalServ, pro: f.proServ }
      : g ? { kcal: f.kcal100 * g / 100, pro: (f.pro100 || 0) * g / 100 } : { kcal: f.kcal100, pro: f.pro100 };
    openSheet('Fix the numbers', `<p class="hint">Enter what the label says for one serving. The app will use your numbers for this food from now on.</p><div id="labelOut"></div>`);
    labelForm($('labelOut'), { kcal: Math.round(per.kcal), pro: r1(per.pro || 0), fib: fibPerServ(f, g), ...macPerServ(f, g), servingG: g || (f.kcalServ == null ? 100 : null) }, '', f.barcode || null, f.name, f.id, { ...was, src: f });
    sheetBackTo({ label: 'Back to How much?', fn: () => openAmount(f, was.preset, { ...was.opts, asIs: true }) });   // v141
  };
  if ($('aAdj')) $('aAdj').onclick = () => {     // v127: a meal's ingredients changed for this time only (the saved meal stays the same)
    const q = parseFloat($('aQty').value);
    if (!(q > 0)) { toast('Enter how much you had.'); return; }
    if (!adjBase(f, q, unit)) { toast('Pick servings to change the ingredients.'); return; }
    haptic();
    openAdjust({ food: f, qty: q, unit, label: cta, back: () => openAmount(f, { qty: q, unit }, { ...opts, slot }), done: r => {
      if (picking) { pick = null; picking.onDone(r.f, r.qty, r.unit, r.v, null); return; }
      if (editing) {
        if (editEntry) { Object.assign(editEntry, { kcal: r1(r.v.kcal), pro: r1(r.v.pro), detail: r.same ? editEntry.detail : r.detail, food: r.f, qty: r.qty, unit: r.unit }); setFib(editEntry, r.v.fib);
          if (!r.same) { delete editEntry.mi; delete editEntry.parts; snapMealEntry(editEntry); } }
        touchDay(day); closeSheet(); renderTotals(); renderRows(); toast('Entry updated'); return;
      }
      const ne = addEntry(r.f.name, r.v.kcal, r.v.pro, r.detail, { food: r.f, qty: r.qty, unit: r.unit, fib: r.v.fib }, slot), nd = day;
      closeSheet(); toast(`Added ${Math.round(r.v.kcal)} kcal · ${fmtG(r.v.pro)}g protein`, { label: 'Undo', fn: () => unlogEntry(ne.id, nd) });
    } });
  };
  if ($('aAlt')) $('aAlt').onclick = () => {     // v112: Plan my day's "Log just this now"
    const q = parseFloat($('aQty').value);
    if (!(q > 0)) { toast('Enter how much you had.'); return; }
    const v = calc(f, q, unit), detail = `${fmtQty(q)} ${unitWord(f, unit, q)}${oil ? ` · ${OIL[oil].d}` : ''}`;
    if (oil) v.kcal += OIL[oil].k;
    rememberFood(f); pushRecent(f, q, unit); touchMeta(); renderSettings();
    pick = null; picking.alt.fn(f, q, unit, v, oil, detail);
  };
  $('aAdd').onclick = () => {
    const q = parseFloat($('aQty').value);
    if (!(q > 0)) { toast('Enter how much you had.'); return; }
    const v = calc(f, q, unit), oilD = (oil ? ` · ${OIL[oil].d}` : '') + addsD(adds), detail = `${fmtQty(q)} ${unitWord(f, unit, q)}${oilD}`;
    if (oil) v.kcal += OIL[oil].k;
    if (adds.length) { const x = addsVal(f, adds, q); v.kcal += x.kcal; v.pro += x.pro; }
    if (!(editing && S.foods.some(x => x.id === f.id && x !== f))) rememberFood(f);   // an entry's old copy never overwrites the saved food
    if (f.cookOf && !S.foods.some(x => x.id === f.cookOf) && PKG_SEEN.has(f.cookOf)) rememberFood(PKG_SEEN.get(f.cookOf));   // v63: a new pack logged as Cooked is saved too
    pushRecent(f, q, unit); touchMeta(); renderSettings();
    if (picking) { pick = null; picking.onDone(f, q, unit, v, oil); return; }
    if (editing) {
      const moved = editEntry && slotOf(editEntry) !== slot;
      if (editEntry) { Object.assign(editEntry, { kcal: r1(v.kcal), pro: r1(v.pro), detail, food: f, qty: q, unit, slot }); setFib(editEntry, v.fib); if (oil) editEntry.oil = oil; else delete editEntry.oil; if (adds.length) editEntry.adds = adds; else delete editEntry.adds; }
      if (moved) { S.slotPref[f.id] = slot; touchMeta(); }      // moving a food teaches the app where it usually goes
      touchDay(day); renderTotals(); renderRows(); closeSheet();
      toast(moved ? `Moved to ${SLOTS.find(s => s[0] === slot)[1]}. It'll go there next time too.` : 'Entry updated'); return;
    }
    const r = logFood(f, q, unit, slot, oil, adds);   // v142: the same logging as Add several and Duplicate
    closeSheet();
    if (r.same) { replay(document.querySelector(`.row[data-id="${CSS.escape(r.same.id)}"]`), 'row-bump'); toast(`Now ${r.same.detail} · ${Math.round(r.same.kcal)} kcal`, { label: 'Undo', fn: r.undo }); return; }
    toast(`Added ${Math.round(r.v.kcal)} kcal · ${fmtG(r.v.pro)}g protein`, { label: 'Undo', fn: r.undo });   // v95
  };
}
/* v142: log a food at an amount into the day being viewed. Logging the same thing again in the same meal adds to the existing line
   (as How much? always did). Returns {v, same (the merged entry) or entry, undo}. */
function logFood(f, q, unit, slot, oil, adds) {
  oil = oil || null; adds = adds || [];
  const v = calc(f, q, unit), oilD = (oil ? ` · ${OIL[oil].d}` : '') + addsD(adds), detail = `${fmtQty(q)} ${unitWord(f, unit, q)}${oilD}`;
  if (oil) v.kcal += OIL[oil].k;
  if (adds.length) { const x = addsVal(f, adds, q); v.kcal += x.kcal; v.pro += x.pro; }
  S.slotPref[f.id] = slot;
  // logging the same thing again in the same meal adds to the existing line
  const same = entriesFor(day).find(x => x.food && x.food.id === f.id && x.unit === unit && slotOf(x) === slot && (x.oil || null) === oil && addsKey(x) === adds.join(',') && !(f.source === 'meal' && (x.mi ? JSON.stringify(x.mi) !== JSON.stringify(mealSnap(mealOf(f), f)) : mealOf(f)?.items?.length && !entryIngs(x))));   // v114: a meal whose recipe changed since gets its own line   // a different oil choice gets its own line
  if (same) {
    const prev = { kcal: same.kcal, pro: same.pro, qty: same.qty, detail: same.detail }, prevFib = same.fib, d = day;
    const had = entryFib(same);
    same.qty = r1(same.qty + q); same.kcal = r1(same.kcal + v.kcal); same.pro = r1(same.pro + v.pro);
    setFib(same, had != null && v.fib != null ? had + v.fib : null);   // only known when both parts are known
    same.detail = `${fmtQty(same.qty)} ${unitWord(f, unit, same.qty)}${oilD}`;
    if (day === todayIso()) flLogged(f.id);     // v97
    touchDay(day); renderTotals(); renderRows(); haptic();
    return { v, same, undo: () => { Object.assign(same, prev); setFib(same, prevFib); touchDay(d); renderTotals(); renderRows(); } };
  }
  const ne = addEntry(f.name, v.kcal, v.pro, detail, { food: f, qty: q, unit, fib: v.fib, oil, adds }, slot), nd = day;
  return { v, entry: ne, undo: () => unlogEntry(ne.id, nd) };
}

/* ---------- barcode ---------- */
function offToFood(p, code) {
  const n = p.nutriments || {};
  let k = n['energy-kcal_100g'];
  if (k == null && n['energy_100g'] != null) k = n['energy_100g'] / 4.184;
  const f = { id: 'p' + code, barcode: code, name: p.product_name || p.product_name_en || p.product_name_fr || 'Unnamed product',
    brand: (p.brands || '').split(',')[0].trim(), source: 'scan' };
  if (k != null) { f.kcal100 = +k; f.pro100 = +(n['proteins_100g'] || 0); }
  const sq = parseFloat(p.serving_quantity);
  if (sq > 0) { f.servingG = sq; f.servingLabel = p.serving_size || sq + ' g'; }
  if (f.kcal100 == null && n['energy-kcal_serving'] != null) { f.kcalServ = +n['energy-kcal_serving']; f.proServ = +(n['proteins_serving'] || 0); }
  offExtras(f, p); offDiet(f, p);   // v131
  fixServingSwap(f, n, sq);
  if (f.kcal100 > 900) {          // impossible (pure oil is about 884): a label rounded up on a tiny serving, e.g. 5 kcal on 0.5 g = 1,000
    if (sq > 0 && f.kcalServ == null) { f.kcalServ = f.kcal100 * sq / 100; f.proServ = (f.pro100 || 0) * sq / 100; }
    f.kcal100 = MAX_KCAL100;
  }
  const sqU = String(p.serving_quantity_unit || '').toLowerCase();
  if (sq > 0 && f.kcal100 != null && (sqU ? sqU === 'ml' : ML_OF(p.serving_size) != null)) {   // v104: Open Food Facts' own unit when it gives one
    const d = airyDens({ name: f.name, brand: f.brand, cats: (p.categories_tags || []).join(' ').replace(/[:-]/g, ' ') });
    if (d) airyApply(f, sq, d, p.serving_size);
  }
  return (f.kcal100 != null || f.kcalServ != null) ? f : null;
}
/* v60: Open Food Facts sometimes has a label's per-serving numbers typed into its "per 100 g" fields. Kan's Chosen Foods
   avocado oil spray (0815074022915) says 5 kcal and 0.5 g fat "per 100 g" with a 0.5 g serving, so one serving came out
   as 0.025 kcal and showed 0. Either of two signs is enough:
   1. The packaging's own per-serving calories don't match the per-100 g number scaled to the serving (beyond rounding).
   2. No usable per-serving calories, but the "per 100 g" fat + carbs + protein weigh about one serving (as copied from the
      label), the serving is small (30 g or less), and read per 100 g they'd come to under 1 kcal a serving.
   Then the label's serving numbers are used for "serving", and per 100 g is worked out from them, held to the most a food
   can have (pure oil, about 884 kcal per 100 g), because labels round tiny servings up (5 kcal on 0.5 g would be 1,000). */
const MAX_KCAL100 = 884;
const offNum = v => v == null || v === '' || !isFinite(+v) ? null : +v;
function fixServingSwap(f, n, sq) {
  if (!(sq > 0) || f.kcal100 == null) return false;
  const scaled = f.kcal100 * sq / 100;
  let ks = offNum(n['energy-kcal_serving']);
  if (ks == null && offNum(n['energy_serving']) != null) ks = n['energy_serving'] / 4.184;
  let kS, pS, fS, cS, tS;
  if (ks != null && ks >= 1 && Math.abs(ks - scaled) > Math.max(2, ks * 0.5)) {
    kS = ks; pS = offNum(n['proteins_serving']) ?? 0; fS = offNum(n['fiber_serving']); cS = offNum(n['carbohydrates_serving']); tS = offNum(n['fat_serving']);
  } else {
    const mass = ['fat_100g', 'carbohydrates_100g', 'proteins_100g'].reduce((s, k) => s + (offNum(n[k]) || 0), 0);
    if (!(sq <= 30 && f.kcal100 >= 1 && scaled < 1 && mass > 0 && Math.abs(mass - sq) <= sq * 0.25)) return false;
    kS = f.kcal100; pS = f.pro100 || 0; fS = offNum(n['fiber_100g']); cS = offNum(n['carbohydrates_100g']); tS = offNum(n['fat_100g']);
  }
  f.kcalServ = kS; f.proServ = pS;
  f.kcal100 = Math.min(kS / sq * 100, MAX_KCAL100); f.pro100 = Math.min(pS / sq * 100, 100);
  delete f.fib100; delete f.fibServ;
  if (fS != null && fS >= 0) { f.fibServ = fS; f.fib100 = Math.min(fS / sq * 100, 100); }
  delete f.carb100; delete f.fat100; delete f.carbServ; delete f.fatServ;      // v84: carbs and fat follow the serving numbers too
  if (cS != null && tS != null && cS >= 0 && tS >= 0) { f.carbServ = cS; f.fatServ = tS; f.carb100 = Math.min(cS / sq * 100, 100); f.fat100 = Math.min(tS / sq * 100, 100); }
  return true;
}
/* fibre and Nutri-Score, when Open Food Facts has them */
function offExtras(f, p) {
  const n = p.nutriments || {};
  if (n['fiber_100g'] != null && n['fiber_100g'] !== '' && +n['fiber_100g'] >= 0) f.fib100 = +n['fiber_100g'];
  else if (f.kcalServ != null && n['fiber_serving'] != null && n['fiber_serving'] !== '' && +n['fiber_serving'] >= 0) f.fibServ = +n['fiber_serving'];
  if (nsOk(p.nutriscore_grade)) f.nutri = p.nutriscore_grade;
  // v84: carbs and fat (both, or neither): per 100 g, or per serving for foods that only have serving numbers
  const c100 = offNum(n['carbohydrates_100g']), ft100 = offNum(n['fat_100g']), cS = offNum(n['carbohydrates_serving']), ftS = offNum(n['fat_serving']);
  if (f.kcal100 != null && c100 != null && ft100 != null && c100 >= 0 && ft100 >= 0) { f.carb100 = Math.min(c100, 100); f.fat100 = Math.min(ft100, 100); }
  else if (f.kcalServ != null && cS != null && ftS != null && cS >= 0 && ftS >= 0) { f.carbServ = cS; f.fatServ = ftS; }
  return f;
}
/* v103: fixing a food's numbers marks it 'label' (set by hand), and before v103 that could drop its Nutri-Score (a fresh scan
   or online result fixed before it was saved), after which nothing asked again. A hand-fixed food with a barcode and no
   grade asks Open Food Facts for the grade only, once a session; its numbers, fibre, carbs and fat are never touched. */
async function regrade(f) {
  if (!f?.barcode || f.source !== 'label' || f.nutri !== undefined || !navigator.onLine || enrichTried.has(f.id)) return;
  enrichTried.add(f.id);
  try {
    const res = await fetch(`${OFF}/api/v2/product/${f.barcode}.json?fields=nutriscore_grade`);
    if (!res.ok) { enrichTried.delete(f.id); return; }      // try again later
    const j = await res.json(), g = j.status === 1 ? j.product?.nutriscore_grade : null;
    if (!nsOk(g)) return;                                   // not on Open Food Facts, or no grade: nothing written
    const saved = S.foods.find(x => x.id === f.id);
    [f, saved].forEach(t => { if (t && t.nutri === undefined) t.nutri = g; });
    if (saved) { touchMeta(); renderSettings(); }
    if (SH.open && $('aNs') && $('aFood')?.dataset.id === f.id) $('aNs').innerHTML = nsBadge(f, true);
  } catch (e) { enrichTried.delete(f.id); }
}
function regradeAll() { S.foods.filter(f => f.source === 'label' && f.barcode && f.nutri === undefined).slice(0, 12).forEach(f => regrade(f)); }
const OFF_FIELDS = 'product_name,product_name_en,product_name_fr,brands,nutriments,serving_quantity,serving_size,nutriscore_grade,serving_quantity_unit,categories_tags,allergens_tags,traces_tags,ingredients_analysis_tags,labels_tags';   // v131: allergens and labels
/* Foods scanned before v41 have no fibre or grade. The first time one is opened, ask Open Food Facts once and add only
   those two things; calories and protein are never touched (they may have been fixed by hand). */
const enrichTried = new Set();
const macTried = new Set();     // v84: foods already asked for carbs and fat this session
async function enrichFood(f) {
  if (f?.source === 'label') return regrade(f);     // v103
  if (!f?.barcode || f.source !== 'scan' || !navigator.onLine) return;
  const needNs = f.nutri === undefined && !hasFib(f) && !enrichTried.has(f.id), needMac = !hasMac(f) && !macTried.has(f.id);   // v84: older scans get carbs and fat once too
  if (!needNs && !needMac) return;
  if (needNs) enrichTried.add(f.id); if (needMac) macTried.add(f.id);
  try {
    const res = await fetch(`${OFF}/api/v2/product/${f.barcode}.json?fields=${needMac ? OFF_FIELDS : 'nutriments,nutriscore_grade'}`);
    if (!res.ok) { macTried.delete(f.id); return; }
    const j = await res.json(); if (j.status !== 1 || !j.product) return;
    const add = offExtras({ kcalServ: f.kcalServ }, j.product);
    const saved = S.foods.find(x => x.id === f.id);
    if (needNs) [f, saved].forEach(t => { if (!t) return; t.nutri = add.nutri || ''; if (add.fib100 != null) t.fib100 = add.fib100; else if (add.fibServ != null && t.kcalServ != null) t.fibServ = add.fibServ; });
    /* carbs and fat only from a reading that gives this food's own calories (so a pack fixed by v60 or by hand isn't mixed up) */
    const fresh = needMac && offToFood(j.product, f.barcode), same = (a, b) => a != null && b != null && Math.abs(a - b) <= Math.max(1, b * 0.03);
    if (fresh && hasMac(fresh)) {
      const k100 = same(fresh.kcal100, f.kcal100), kS = same(fresh.kcalServ ?? (fresh.kcal100 != null && f.servingG ? fresh.kcal100 * f.servingG / 100 : null), f.kcalServ);
      if (k100 || kS) [f, saved].forEach(t => { if (!t || hasMac(t)) return;
        if (fresh.carb100 != null) { t.carb100 = fresh.carb100; t.fat100 = fresh.fat100; } if (fresh.carbServ != null) { t.carbServ = fresh.carbServ; t.fatServ = fresh.fatServ; } });
    }
    if (!needNs && !hasMac(f)) return;
    touchMeta(); renderTotals();
    if (SH.open && $('sheetTitle').textContent === 'How much?' && $('aFood')?.dataset.id === f.id) { $('aNs').innerHTML = nsBadge(f, true); $('aQty').dispatchEvent(new Event('input')); }
  } catch (e) { macTried.delete(f.id); /* offline or blocked: try again next visit (v85: carbs retry once back online) */ }
}
/* v60: a food scanned before the fix above may still hold the swapped numbers (0 kcal a serving). The first time it's opened,
   ask Open Food Facts once; if the corrected reading has per-serving numbers, update the saved food. Foods fixed by hand
   (source 'label') are never touched, and entries already logged keep the numbers they were logged with. */
const servTried = new Set();
const looksSwapped = f => !!f?.barcode && f.source === 'scan' && f.kcalServ == null && f.servingG > 0 && f.servingG <= 30 && f.kcal100 >= 1 && f.kcal100 * f.servingG / 100 < 1;
async function recheckServing(f, editing) {
  if (!looksSwapped(f) || servTried.has(f.id) || !navigator.onLine) return;
  servTried.add(f.id);
  try {
    const res = await fetch(`${OFF}/api/v2/product/${f.barcode}.json?fields=${OFF_FIELDS}`);
    if (!res.ok) return;
    const j = await res.json(); if (j.status !== 1 || !j.product) return;
    const g = offToFood(j.product, f.barcode); if (!g || g.kcalServ == null) return;
    const saved = S.foods.find(x => x.id === f.id);
    (editing ? [saved] : [...new Set([f, saved])]).forEach(t => {
      if (!t || t.source !== 'scan') return;
      ['kcal100', 'pro100', 'kcalServ', 'proServ'].forEach(k => { t[k] = g[k]; });
      delete t.fib100; delete t.fibServ;
      if (g.fib100 != null) t.fib100 = g.fib100;
      if (g.fibServ != null) t.fibServ = g.fibServ;
    });
    touchMeta(); renderTotals();
    if (!editing && SH.open && $('sheetTitle').textContent === 'How much?' && $('aFood')?.dataset.id === f.id) {
      $('aFood').children[1].textContent = [f.brand, perLine(f)].filter(Boolean).join(' · ');
      $('aQty').dispatchEvent(new Event('input'));
    }
    toast(`Fixed: ${Math.round(g.kcalServ)} kcal per serving`);
    if (!editing) setTimeout(() => offerRecount(f.id), 2700);
  } catch (e) { /* offline or blocked: try again next time the app starts */ }
}
async function lookupBarcode(code) {
  code = String(code).replace(/\D/g, '');
  const saved = S.foods.find(f => f.barcode && (f.barcode === code || f.barcode === '0' + code || '0' + f.barcode === code));
  if (saved) return { food: saved };
  const tries = code.length === 12 ? [code, '0' + code] : [code];
  for (const c of tries) {
    try {
      const res = await fetch(`${OFF}/api/v2/product/${c}.json?fields=${OFF_FIELDS}`);
      if (!res.ok) continue;
      const j = await res.json();
      if (j.status === 1 && j.product) {
        const f = offToFood(j.product, code);
        return f ? { food: f } : { found: true, name: j.product.product_name };
      }
    } catch (e) { return { offline: true }; }
  }
  return {};
}
const ZXW = 'https://cdn.jsdelivr.net/npm/zxing-wasm@2.2.4/dist/iife/reader/index.js';
const BC_OPTS = { formats: ['EAN-13', 'EAN-8', 'UPC-A', 'UPC-E'], tryHarder: true, maxNumberOfSymbols: 1 };
const scan = { stream: null, timer: null, stop: true, track: null };
function stopScan() {
  scan.stop = true; clearTimeout(scan.timer);
  if (scan.stream) { scan.stream.getTracks().forEach(t => t.stop()); scan.stream = null; scan.track = null; }
}
async function decodeBarcode(input) {
  const r = await ZXingWASM.readBarcodes(input, BC_OPTS);
  const ok = r.find(b => b.isValid && b.text);
  return ok ? ok.text : null;
}
let SCAN_SKIP = { code: null, until: 0 };   // v141: after Back to the scanner, the camera ignores that same barcode for a few seconds (it's usually still in front of it)
async function handleCode(code) {
  const vw = document.querySelector('.video-wrap');
  scan.stop = true;                               // no more reads while the flash plays
  if (vw) { vw.classList.add('hit'); haptic(); await new Promise(r => setTimeout(r, 220)); }
  stopScan();
  if (navigator.vibrate) navigator.vibrate(50);
  $('sheetBody').innerHTML = `<div class="loading"><div class="spinner"></div>Looking up ${esc(code)}…</div>`;
  const r = await lookupBarcode(code);
  if (r.food) { openAmount(r.food, S.recent.find(x => x.food.id === r.food.id), { back: { label: 'Back to the scanner', fn: () => { SCAN_SKIP = { code, until: Date.now() + 4000 }; openScan(); } } }); return; }
  const why = r.offline ? "Couldn't reach the food database. Check your connection."
    : r.found ? `Found "${esc(r.name)}" but it has no nutrition data yet.`
    : "This barcode isn't in the free database yet.";
  $('sheetBody').innerHTML = `<p>${why}</p><p class="hint">Snap the nutrition label instead. The app will save it under this barcode, so next time the scan works instantly.</p>
    <button class="btn" id="toLabel">Snap the label</button>`;
  $('toLabel').onclick = () => openLabel(code);
}
function openScan() {
  openSheet('Scan barcode', `
    <div class="video-wrap"><video id="scanVideo" playsinline muted autoplay></video><div class="aim"></div><div class="laser"></div>
      <button class="torch" id="torch" hidden aria-label="Flashlight">Light</button></div>
    <p class="hint" id="scanHint">Starting camera…</p>
    <button class="btn ghost" id="snapCode">Take a photo of the barcode instead</button>
    <div class="wrow"><input id="codeIn" inputmode="numeric" placeholder="Or type the barcode number" aria-label="Barcode number"><button class="btn" id="codeGo">Look up</button></div>`,
    stopScan);
  $('codeGo').onclick = () => { const c = $('codeIn').value.replace(/\D/g, ''); if (c.length >= 8) handleCode(c); else toast('Barcodes are 8 to 13 digits.'); };
  $('snapCode').onclick = () => pickPhoto(async file => {
    try {
      await loadScript(ZXW);
      const t = await decodeBarcode(file);
      if (t) handleCode(t); else toast("Couldn't find a barcode in that photo. Fill the frame with it and try again.");
    } catch (e) { toast("The scanner didn't load. Check your connection, or type the number."); }
  });
  startLiveScan();
}
async function startLiveScan() {
  const hint = $('scanHint'), v = $('scanVideo');
  scan.stop = false;
  try { await loadScript(ZXW); } catch (e) { hint.textContent = "The scanner didn't load. Check your connection, or type the number."; return; }
  if (!navigator.mediaDevices?.getUserMedia) { hint.textContent = "Live camera isn't available here. Use the photo button or type the number."; return; }
  try {
    scan.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
  } catch (e) { hint.textContent = 'Camera access was blocked. Allow the camera for this app, or use the photo button.'; return; }
  if (scan.stop || !$('scanVideo')) { stopScan(); return; }
  v.srcObject = scan.stream;
  try { await v.play(); } catch (e) {}
  if (scan.stop || !scan.stream) return;          // closed while the camera was starting
  scan.track = scan.stream.getVideoTracks()[0];
  try {
    const caps = scan.track.getCapabilities ? scan.track.getCapabilities() : {};
    if (caps.focusMode && caps.focusMode.includes('continuous')) await scan.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
    if (caps.torch) {
      let on = false; $('torch').hidden = false;
      $('torch').onclick = async () => { on = !on; try { await scan.track.applyConstraints({ advanced: [{ torch: on }] }); $('torch').classList.toggle('on', on); } catch (e) {} };
    }
  } catch (e) {}
  hint.textContent = 'Line the barcode up inside the box, about a hand-length away.';
  const c = document.createElement('canvas'), x = c.getContext('2d', { willReadFrequently: true });
  const hits = {};
  const tick = async () => {
    if (scan.stop) return;
    const vw = v.videoWidth, vh = v.videoHeight, cw = v.clientWidth, ch = v.clientHeight;
    if (v.readyState >= 2 && vw && cw) {
      // read only the strip inside the on-screen box (video is cropped to fill its frame)
      const s = Math.max(cw / vw, ch / vh), visW = cw / s, visH = ch / s;
      const sw = visW * 0.9, sh = visH * 0.5, sx = (vw - sw) / 2, sy = (vh - sh) / 2;
      const k = Math.min(1, 1280 / sw);
      c.width = Math.round(sw * k); c.height = Math.round(sh * k);
      x.drawImage(v, sx, sy, sw, sh, 0, 0, c.width, c.height);
      try {
        const t = await decodeBarcode(x.getImageData(0, 0, c.width, c.height));
        if (t && !(SCAN_SKIP.code === t && Date.now() < SCAN_SKIP.until)) { hits[t] = (hits[t] || 0) + 1; if (hits[t] >= 2) { handleCode(t); return; } }   // v141: not the code you just came back from   // two matching reads = no misreads
      } catch (e) {}
    }
    scan.timer = setTimeout(tick, 40);
  };
  tick();
}

/* ---------- photo input ---------- */
let photoCb = null;
// v139: lib = true opens the photo library (#photoLib has no capture, so iPhone offers Photo Library); otherwise the camera
function pickPhoto(cb, lib) { photoCb = cb; const el = $(lib ? 'photoLib' : 'photoIn'); el.value = ''; el.click(); }
['photoIn', 'photoLib'].forEach(id => { $(id).onchange = () => { const f = $(id).files[0]; if (f && photoCb) photoCb(f); }; });

/* ---------- label photo (on-device text reading) ---------- */
async function prepImage(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 1800 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  const x = c.getContext('2d'); x.drawImage(bmp, 0, 0, c.width, c.height); try { bmp.close(); } catch (e) {}
  const im = x.getImageData(0, 0, c.width, c.height), d = im.data;
  let min = 255, max = 0;
  for (let i = 0; i < d.length; i += 4) { const g = d[i] * .299 + d[i + 1] * .587 + d[i + 2] * .114; d[i] = g; if (g < min) min = g; if (g > max) max = g; }
  const span = Math.max(1, max - min);
  for (let i = 0; i < d.length; i += 4) { const g = (d[i] - min) / span * 255; d[i] = d[i + 1] = d[i + 2] = g; }
  x.putImageData(im, 0, 0);
  return c;
}
function parseLabel(text) {
  const lines = text.replace(/[|]/g, ' ').split(/\n+/).map(l => l.trim()).filter(Boolean);
  const num = s => parseFloat(String(s).replace(',', '.'));
  let kcal = null, pro = null, fib = null, carb = null, fat = null, servingG = null, servingText = '', servingUnit = null;
  for (const l of lines) {
    const low = l.toLowerCase().replace(/(\d)o\b/g, '$10').replace(/\bo(\d)/g, '0$1');
    if (kcal == null && /calor/.test(low) && !/from fat/.test(low)) {
      const m = low.slice(low.indexOf('calor')).match(/(\d{1,4})\b(?!\s?%)/);
      if (m) kcal = num(m[1]);
    }
    if (pro == null && /prot/.test(low)) {
      const after = low.slice(low.indexOf('prot'));
      const m = after.match(/(\d{1,3}(?:[.,]\d)?)\s*g/) || after.match(/(\d{1,3}(?:[.,]\d)?)/);
      if (m) pro = num(m[1]);
    }
    if (fib == null && /fib(re|er)/.test(low) && !/soluble|insoluble/.test(low)) {        // "Fibre / Fibres 4 g", "Dietary Fiber 3g"
      const after = low.slice(low.search(/fib(re|er)/));
      const m = after.match(/(\d{1,2}(?:[.,]\d)?)\s*g/);
      if (m) fib = num(m[1]);
    }
    if (carb == null && /(carbohydrate|glucides)/.test(low)) {     // v84: "Carbohydrate / Glucides 22 g", "Total Carbohydrate 22g"
      const after = low.slice(low.search(/carbohydrate|glucides/));
      const m = after.match(/(\d{1,3}(?:[.,]\d)?)\s*g/);
      if (m) carb = num(m[1]);
    }
    if (fat == null && /\b(fat|lipides)\b/.test(low) && !/satur|trans|from fat|calories/.test(low)) {   // "Fat / Lipides 7 g", not saturated or trans
      const after = low.slice(low.search(/\b(fat|lipides)\b/));
      const m = after.match(/(\d{1,3}(?:[.,]\d)?)\s*g/);
      if (m) fat = num(m[1]);
    }
    if (servingG == null && /(per|pour|serving|portion|size)/.test(low)) {
      const m = low.match(/\(?\s*(\d{1,4}(?:[.,]\d)?)\s*(g|ml|mℓ)\b/);
      if (m) { servingG = num(m[1]); servingUnit = m[2] === 'g' ? 'g' : 'ml'; servingText = l.replace(/\s+/g, ' ').slice(0, 60); }
    }
  }
  if (servingG == null) { const m = text.match(/\(\s*(\d{1,4})\s*(g|ml)\s*\)/i); if (m) { servingG = num(m[1]); servingUnit = /g/i.test(m[2]) ? 'g' : 'ml'; servingText = m[0]; } }
  return { kcal, pro, fib, carb, fat, servingG, servingText, servingUnit };
}
function openLabel(barcode) {
  if (pick && draft && barcode) { draft.pendingCode = barcode; draft.touched = true; saveDraft(draft); }   // remembered in case iOS restarts the app during the photo
  openSheet('Snap the label', `
    <p class="hint">Take a clear, straight-on photo of the Nutrition Facts table in good light. The reading happens on your phone and takes a few seconds. The first time, it downloads a small reader.</p>
    <button class="btn" id="takeLabel">Take photo</button>
    <button class="btn ghost" id="pickLabel">Choose from Photos</button>
    <p class="hint" id="pickLabelHint">No box? Look up the product's nutrition label online, take a screenshot, then choose it here.</p>
    <button class="btn ghost" id="typeLabel">Type the numbers instead</button>
    <div id="labelOut"></div>`);
  $('takeLabel').onclick = () => pickPhoto(file => runOcr(file, barcode));
  $('pickLabel').onclick = () => pickPhoto(file => runOcr(file, barcode), true);   // v139: a photo or screenshot already on the phone
  $('typeLabel').onclick = () => { $('labelOut').innerHTML = ''; labelForm($('labelOut'), {}, '', barcode); };
}
async function runOcr(file, barcode) {
  const out = $('labelOut');
  out.innerHTML = '<div class="loading"><div class="spinner"></div><span id="ocrMsg">Preparing photo…</span></div>';
  let text = '';
  try {
    if (!window.Tesseract) { $('ocrMsg').textContent = 'Loading reader…'; await loadScript(TESSERACT_URL); }
    const img = await prepImage(file);
    $('ocrMsg').textContent = 'Reading label…';
    const worker = await Tesseract.createWorker('eng');
    const r = await worker.recognize(img);
    await worker.terminate();
    text = r.data.text || '';
    out.innerHTML = '';
  } catch (e) {
    out.innerHTML = "<p class=\"err\">Couldn't read the photo. Type the numbers from the label below.</p>";
  }
  labelForm(out, parseLabel(text), text, barcode);
}
function labelForm(out, p, text, barcode, name, keepId, then) {
  const src0 = keepId && (S.foods.find(x => x.id === keepId) || PKG_SEEN.get(keepId) || (then?.src?.id === keepId ? then.src : null));
  if (isCan(src0) && p.servingUnit == null) p = { ...p, servingG: src0.servingMl || src0.servingG, servingUnit: 'ml', can: { ml: src0.canMl, g: src0.canG } };   // v149: fixing a canned food
  else if (src0?.servingMl && p.servingUnit == null) { p = { ...p, servingG: src0.servingMl, servingUnit: 'ml', servingW: src0.servingG || null, densEst: !!src0.densEst, dens: src0.dens }; }   // v104: fixing a food whose serving is in mL
  out.insertAdjacentHTML('beforeend', `
    ${text ? '<p class="hint">Check these against the label and fix anything that looks off.</p>' : ''}
    <label>Food name<input id="lName" value="${esc(name || '')}" placeholder="e.g. Greek yogurt 0%"></label>
    <div class="grid2">
      <label>Calories per serving<input id="lK" type="number" inputmode="decimal" value="${p.kcal ?? ''}"></label>
      <label>Protein per serving (g)<input id="lP" type="number" inputmode="decimal" value="${p.pro ?? ''}"></label>
    </div>
    <div class="grid2">
      <label>Carbs per serving (g)<input id="lC" type="number" inputmode="decimal" min="0" value="${p.carb ?? ''}" placeholder="Optional"></label>
      <label>Fat per serving (g)<input id="lFat" type="number" inputmode="decimal" min="0" value="${p.fat ?? ''}" placeholder="Optional"></label>
    </div>
    <label>Fibre per serving (g, optional)<input id="lF" type="number" inputmode="decimal" min="0" value="${p.fib ?? ''}" placeholder="Leave blank if the label doesn't say"></label>
    <div class="lserv"><label>Serving size<input id="lG" type="number" inputmode="decimal" value="${p.servingG ?? ''}" placeholder="Optional, e.g. 175"></label>
      <div class="seg2 st" id="lU" role="group" aria-label="Serving size in grams or millilitres"><button type="button" data-u="g" aria-pressed="true">g</button><button type="button" data-u="ml" aria-pressed="false">mL</button></div></div>
    <p class="field-note" id="lGNote">The number in brackets on the label. Adding it lets you log by spoon or gram.</p>
    <div class="lml" id="lMl" hidden>
      <label>Weight of one serving (g)<input id="lW" type="number" inputmode="decimal" min="0" placeholder="Weigh it, or pick an estimate"></label>
      <div class="chips wrap" id="lDens" role="group" aria-label="Estimate the weight"><button type="button" class="chip" data-d="1" aria-pressed="false">Drink or sauce</button><button type="button" class="chip" data-d="0.56" aria-pressed="false">Ice cream</button><button type="button" class="chip" data-d="0.3" aria-pressed="false">Whipped</button></div>
      <p class="field-note" id="lMlNote">mL is space, not weight. Ice cream is about half air, so 188 mL weighs about 105 g. Weigh one serving if you can, or pick an estimate.</p>
    </div>
    <div class="nt-row lcan-sw"><span class="nt-t"><b>Canned, and you drain it</b><small>Beans, chickpeas, corn. The label's serving includes the liquid.</small></span><button class="nt-sw" id="lCanSw" type="button" role="switch" aria-checked="false" aria-label="Canned, and you drain it"></button></div>
    <div class="lml" id="lCan" hidden>
      <div class="grid2"><label>Can size (mL)<input id="lCanMl" type="number" inputmode="decimal" min="0" value="${p.can?.ml ?? CAN_ML}"></label><label>Drained, one can (g)<input id="lCanG" type="number" inputmode="decimal" min="0" value="${p.can?.g != null ? r1(p.can.g) : canEstG(p.can?.ml ?? CAN_ML)}"></label></div>
      <p class="field-note" id="lCanNote">About 58% of a can is beans once drained, so 540 mL is about 313 g. Drain one can and weigh the beans to make it exact. You can do this later too.</p>
    </div>
    <button class="btn" id="lSave">Next: how much did you have?</button>
    ${text ? `<details><summary>What the reader saw</summary><div class="ocr">${esc(text)}</div></details>` : ''}`);
  /* v104: g or mL. A serving in mL needs its weight for the per-100 g numbers: weighed, or estimated from the kind of food */
  let su = 'g', dPick = null;
  const markD = () => [...$('lDens').children].forEach(b => b.setAttribute('aria-pressed', +b.dataset.d === dPick));
  const fillW = () => { const ml = parseFloat($('lG').value); if (dPick && ml > 0) $('lW').value = Math.round(ml * dPick); };
  const guessD = () => { const nm = { name: $('lName').value, brand: src0?.brand }, d = airyDens(nm) || (LIQ_NAME.test(pkgName(nm.name)) ? 1 : null); if (d) { dPick = d; markD(); fillW(); } };
  let canOn = false, canTouched = false, canGHand = p.can?.g != null && Math.abs(p.can.g - canEstG(p.can.ml)) >= 1;     // v149
  const setU = u => { su = u; [...$('lU').children].forEach(b => b.setAttribute('aria-pressed', b.dataset.u === u)); $('lMl').hidden = u !== 'ml' || canOn; $('lGNote').hidden = u === 'ml'; };
  const setCan = on => { canOn = on; $('lCanSw').setAttribute('aria-checked', on); $('lCan').hidden = !on; $('lMl').hidden = su !== 'ml' || on; };
  const guessCan = () => { if (!canTouched && su === 'ml' && canGuess($('lName').value) !== canOn) setCan(canGuess($('lName').value)); };
  $('lCanSw').onclick = () => { haptic(); canTouched = true; setCan(!canOn); };
  $('lCanMl').oninput = () => { const ml = parseFloat($('lCanMl').value); if (!canGHand && ml > 0) $('lCanG').value = canEstG(ml); };
  $('lCanG').oninput = () => { canGHand = true; };
  $('lU').onclick = e => { const b = e.target.closest('[data-u]'); if (!b || b.dataset.u === su) return; haptic(); setU(b.dataset.u); if (su === 'ml' && !$('lW').value) guessD(); guessCan(); };
  $('lDens').onclick = e => { const b = e.target.closest('[data-d]'); if (!b) return; haptic(); dPick = +b.dataset.d; markD(); fillW(); };
  $('lW').oninput = () => { dPick = null; markD(); };
  $('lG').addEventListener('input', fillW);
  $('lName').addEventListener('input', () => { if (su === 'ml' && dPick == null && !$('lW').value) guessD(); guessCan(); });
  if (p.can) { canTouched = true; setU('ml'); setCan(true); }
  else if (p.servingUnit === 'ml') {
    setU('ml'); guessCan();
    if (p.servingW) { $('lW').value = r1(p.servingW); if (p.densEst) { const ml = parseFloat($('lG').value); dPick = [...$('lDens').children].map(b => +b.dataset.d).find(d => Math.abs(ml * d - p.servingW) < 1) ?? null; markD(); } } else guessD();
  }
  $('lSave').onclick = () => {
    const nm = $('lName').value.trim(), k = parseFloat($('lK').value), pr = parseFloat($('lP').value) || 0, fb = parseFloat($('lF').value);
    const ml = su === 'ml' ? parseFloat($('lG').value) : NaN, w = parseFloat($('lW').value);
    let g = su === 'ml' ? (ml > 0 && w > 0 ? w : NaN) : parseFloat($('lG').value);     // v104: grams of one serving
    if (!nm) { toast('Give the food a name.'); return; }
    if (!(k >= 0)) { toast('Enter the calories per serving.'); return; }
    const sv = parseFloat($('lG').value), cm = parseFloat($('lCanMl').value), cg = parseFloat($('lCanG').value);     // v149
    if (canOn) {
      if (!(sv > 0)) { toast('Enter the serving size, like 125 mL.'); return; }
      if (!(cm > 0 && cm <= 5000)) { toast('Enter the can size in mL.'); return; }
      if (!(cg >= cm * 0.2 && cg <= cm * 1.1)) { toast('Enter the drained grams from one can.'); return; }
    }
    const f = { id: keepId || (barcode ? 'p' + barcode : 'c' + uid()), name: nm, source: 'label', kcalServ: k, proServ: pr };
    if (barcode) f.barcode = barcode;
    if (fb >= 0 && fb < 100) f.fibServ = fb;
    const cb = parseFloat($('lC').value), ft = parseFloat($('lFat').value);     // v84: carbs and fat count only as a pair
    if (cb >= 0 && cb < 1000 && ft >= 0 && ft < 1000) { f.carbServ = cb; f.fatServ = ft; }
    if (canOn) {     // v149: the serving (with liquid) in drained grams: 125 mL of a 540 mL can that drains to 313 g is 72.5 g of beans
      g = Math.round(sv * cg / cm * 10) / 10; f.servingMl = sv; f.servingLabel = `${sv} ${su === 'ml' ? 'mL' : 'g'} with liquid`; f.canMl = cm; f.canG = r1(cg);
      if (Math.abs(cg - canEstG(cm)) < 1) f.canEst = true;
    } else if (ml > 0) { f.servingMl = ml; f.servingLabel = `${ml} mL`;     // v104: without a weight it logs by serving only
      if (g > 0) { const d = Math.round(g / ml * 1000) / 1000; if (d !== 1) { f.dens = d; f.servingLabel = `${ml} mL (${r1(g)} g)`; } if (dPick && Math.abs(g - ml * dPick) < 1 && dPick !== 1) f.densEst = true; } }
    if (g > 0) { f.servingG = g; if (!f.servingLabel) f.servingLabel = g + ' g'; f.kcal100 = k / g * 100; f.pro100 = pr / g * 100; if (f.fibServ != null) f.fib100 = fb / g * 100;
      if (f.carbServ != null) { f.carb100 = cb / g * 100; f.fat100 = ft / g * 100; } }
    const old = keepId && (S.foods.find(x => x.id === keepId) || PKG_SEEN.get(keepId));
    const was = old || (keepId && then?.src?.id === keepId ? then.src : null);   // v103: a fresh scan or online result isn't saved yet: keep from the food being fixed
    if (was && (nsOk(was.nutri) || was.nutri === '')) f.nutri = was.nutri;      // keep the grade when fixing numbers ('' = checked, no grade)
    if (was?.brand) f.brand = was.brand;     // v65: and the brand
    rememberFood(f); touchMeta(); renderSettings();
    const to = then?.cooked ? (pkgPair(f) ? cookedOf(f) : f) : f;     // v65: fixed from the Cooked view -> back to Cooked
    const back = then && unitsFor(to).some(u => u.key === then.preset.unit) ? then.preset : to.cookOf || isCan(to) ? { qty: 100, unit: 'g' } : { qty: 1, unit: 'serving' };   // v149: a can opens on 100 g drained
    openAmount(to, back, { ...(then?.opts || {}), asIs: true });
    if (old) offerRecount(f.id, then?.opts?.editId);
  };
}

/* v66: the amounts you usually log for this food (from the last 90 days), most frequent first, up to 3 */
function usualAmounts(f) {
  const id = f.id, keys = unitsFor(f).map(u => u.key), seen = new Map(), since = shift(todayIso(), -90);
  Object.keys(S.log).filter(d => d >= since).sort().forEach(d => S.log[d].forEach(e => {
    if (!e.food || e.food.id !== id || !(e.qty > 0) || !keys.includes(e.unit)) return;
    const k = `${r1(e.qty)}|${e.unit}`, x = seen.get(k) || { qty: r1(e.qty), unit: e.unit, n: 0, at: '' };
    x.n++; x.at = d; seen.set(k, x);
  }));
  return [...seen.values()].sort((a, b) => b.n - a.n || (a.at < b.at ? 1 : -1)).slice(0, 3);
}
function usualHtml(f, q, u) {
  const list = usualAmounts(f); if (!list.length) return '';
  return `<div class="chips usual" id="aUsual" role="group" aria-label="Your usual amounts"><span class="usual-k">Usual</span>${list.map(x =>
    `<button type="button" class="chip" data-q="${fmtQty(x.qty)}" data-u="${x.unit}" aria-pressed="${fmtQty(x.qty) === String(q) && x.unit === u}">${fmtQty(x.qty)} ${esc(unitWord(f, x.unit, x.qty))}</button>`).join('')}</div>`;
}

/* ---------- search ---------- */
/* v66: pinned foods (S.pins: food ids, saved or built-in; synced in settings, created on the first pin) */
const isPinned = id => !!S.pins?.includes(id);
function togglePin(f) {
  const id = f.cookOf || f.id; S.pins ||= [];
  if (isPinned(id)) S.pins = S.pins.filter(x => x !== id); else S.pins.unshift(id);
  if (!NOT_SAVED.includes(f.source) && !S.foods.some(x => x.id === id)) rememberFood(f);   // a pinned new scan is kept
  touchMeta(); haptic(); return isPinned(id);
}
const pinnedFoods = () => (S.pins || []).map(id => S.foods.find(f => f.id === id) || BUILTIN_FOODS.find(f => f.id === id) || CHAIN_FOODS.find(f => f.id === id) || ideaFoods().find(f => f.id === id)).filter(Boolean);
/* v66: protein per 100 kcal, so the lean choice stands out (chicken breast about 19, oats about 3.5) */
function proPer100(f) {
  const k = f.kcal100 != null ? f.kcal100 : f.kcalServ, p = f.kcal100 != null ? f.pro100 : f.proServ;
  return k > 0 && p != null ? p / k * 100 : null;
}
function ppBadge(f) {
  const v = proPer100(f); if (v == null || v < 1) return '';
  return `<span class="pp${v >= 8 ? ' hi' : ''}" title="grams of protein per 100 kcal">${v >= 10 ? Math.round(v) : r1(v)}g protein / 100 kcal</span>`;
}
function listHtml(items) {
  return items.map((it, i) => `<button class="item" data-i="${i}"><span class="nm">${isPinned(it.f.cookOf || it.f.id) ? '<i class="pin-dot" aria-label="Pinned">★</i>' : ''}${esc(it.f.name)}${it.f.brand ? `<small>${esc(it.f.brand)}</small>` : ''}${ppBadge(it.f)}${avBadge(it.f)}</span>
    ${nsBadge(it.f)}<span class="meta">${esc(it.meta || (it.f.kcal100 != null ? Math.round(it.f.kcal100) + ' kcal/100g' : Math.round(it.f.kcalServ) + ' kcal/serv'))}</span></button>`).join('');
}
/* =================== v154: SEARCH PACKAGED FOODS ONLINE, BY BRAND =================== */
/* Kan, 18 Dec 2026: "When searching packaged foods online we should also have the option to search by brand. I'm trying to search
   for the Classico Tomato and Basil pasta sauce but it won't come up." Two things were wrong:
   1. Open Food Facts now blocks anonymous name searches (cgi/search.pl and /api/v2/search answer a "Page accessible to users with an
      Open Food Facts account" page after a few searches, which a web page can't read), so the app said "Couldn't reach the food
      database". Barcode lookups (/api/v2/product) still work.
   2. That old search only matched product names, and Classico's jars are named "Tomato & Basil Pasta Sauce", with the brand apart.
   Now: Open Food Facts' own newer search (search.openfoodfacts.org, free, no key), which can filter by brand (brands:"xx:classico").
   An optional Brand box sits under the search box. With no brand typed, the first word (and the first two) are also tried as a brand,
   so "Classico tomato and basil pasta sauce" finds it on its own. Brand chips under the results narrow a search to one brand.
   Words like "and" and "&" are dropped (the new search needs every word in the name). If the new search finds nothing or can't be
   reached, the old one is still tried. A result only has part of the record, so tapping one fetches the whole product by its barcode
   (per-serving numbers, allergens, the brand as written), and uses the search result if that fails. */
const OFF_SEARCH = 'https://search.openfoodfacts.org/search';
const OS_FIELDS = 'code,' + OFF_FIELDS;
const OS_STOP = new Set(['and', 'the', 'with', 'of', 'a', 'de', 'et', 'la', 'le', 'les', 'du', 'des', 'au', 'aux', 'avec']);
const OSRUN = { n: 0 };
/* Open Food Facts keeps a brand as a tag: lower case, accents off, anything else becomes a hyphen ("New World Pasta" → new-world-pasta) */
const brandSlug = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
/* the words to search for: no search symbols, no little words like "and" */
const osWords = q => String(q || '').toLowerCase().replace(/[+\-!(){}\[\]^"~*?:\\/&|<>=,.;]/g, ' ').split(/\s+/).filter(w => w && !OS_STOP.has(w));
/* "xx:new-world-pasta-company" → "New World Pasta Company" (only used when Open Food Facts doesn't send the brand as written) */
const osBrandName = t => String(t || '').replace(/^[a-z]{2}:/, '').replace(/-/g, ' ').trim().replace(/(^|\s)(\S)/g, (m, a, b) => a + b.toUpperCase());
function osQueries(q, brand) {
  const w = osWords(q), out = [];
  if (brand) { const b = brandSlug(brand); if (b) out.push({ q: [`brands:"xx:${b}"`, ...w].join(' '), brand: true }); return out; }
  if (w.length >= 3) out.push({ q: [`brands:"xx:${brandSlug(w[0] + ' ' + w[1])}"`, ...w.slice(2)].join(' '), brand: true });   // "great value …", "kirkland signature …"
  if (w.length >= 1 && brandSlug(w[0])) out.push({ q: [`brands:"xx:${brandSlug(w[0])}"`, ...w.slice(1)].join(' '), brand: true });   // "classico …"
  if (w.length) out.push({ q: w.join(' ') });
  return out;
}
async function osFetch(query) {
  const url = `${OFF_SEARCH}?q=${encodeURIComponent(query)}&langs=en,fr&page_size=24&fields=${OS_FIELDS}`;
  const res = await fetch(url); if (!res.ok) throw new Error('search ' + res.status);
  const j = await res.json(); if (j.errors?.length) throw new Error('search error');
  return (j.hits || []).map(p => { const f = offToFood({ ...p, brands: Array.isArray(p.brands) ? p.brands.map(osBrandName).join(', ') : p.brands }, p.code); return f; }).filter(Boolean);
}
async function offSearch(q, brand) {
  const qs = osQueries(q, brand); let failed = 0, foods = [];
  const add = list => list.forEach(f => { if (!foods.some(x => x.barcode === f.barcode)) foods.push(f); });
  const res = await Promise.allSettled(qs.map(x => osFetch(x.q)));
  res.forEach(r => { if (r.status === 'fulfilled') add(r.value); else failed++; });
  if (!foods.length && qs.length && failed < qs.length) {   // nothing with every word: try again with the first three
    const w = osWords(q);
    if (w.length > 3) { const r2 = await Promise.allSettled(osQueries(w.slice(0, 3).join(' '), brand).map(x => osFetch(x.q))); r2.forEach(r => { if (r.status === 'fulfilled') add(r.value); }); }
  }
  if (foods.length) return { foods: foods.slice(0, 30) };
  try {   // the old search (blocked for most people since Dec 2026, but it may still answer)
    const terms = [brand, q].filter(Boolean).join(' ');
    const url = `${OFF}/cgi/search.pl?search_terms=${encodeURIComponent(terms)}&search_simple=1&action=process&json=1&page_size=20&fields=code,${OFF_FIELDS}`;
    const res2 = await fetch(url); if (!res2.ok) throw new Error('old search ' + res2.status);
    const j = await res2.json();
    add((j.products || []).map(p => offToFood(p, p.code)).filter(Boolean));
    if (brand) { const b = brandSlug(brand); const m = foods.filter(f => brandSlug(f.brand).includes(b)); if (m.length) foods = m; }
    return { foods: foods.slice(0, 30) };
  } catch (e) { return failed && failed === qs.length ? { foods: [], failed: true } : { foods: [] }; }
}
/* the whole product by its barcode, for a search result (null if it can't be had in about 4 seconds) */
async function offFull(f) {
  if (!f?.barcode) return null;
  const saved = S.foods.find(x => x.barcode === f.barcode); if (saved) return saved;
  try {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null, tm = ctl && setTimeout(() => ctl.abort(), 4000);
    const res = await fetch(`${OFF}/api/v2/product/${f.barcode}.json?fields=${OFF_FIELDS}`, ctl ? { signal: ctl.signal } : {}); clearTimeout(tm);
    if (!res.ok) return null;
    const j = await res.json(); if (j.status !== 1 || !j.product) return null;
    const g = offToFood(j.product, f.barcode); if (!g) return null;
    if (!g.brand) g.brand = f.brand;
    return g;
  } catch (e) { return null; }
}
/* brand chips over online results: the brands found, most results first (only when no brand was typed and there's a choice) */
function osBrandChips(foods, brand) {
  if (brand) return '';
  const n = new Map(); foods.forEach(f => { const b = (f.brand || '').trim(); if (b) n.set(b, (n.get(b) || 0) + 1); });
  const top = [...n.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6); if (top.length < 2) return '';
  return `<div class="q-brands"><span class="usual-k">Brand</span><div class="chips" id="qBrands" role="group" aria-label="Show only one brand">${top.map(([b]) =>
    `<button type="button" class="chip" data-brand="${esc(b)}">${esc(b)}</button>`).join('')}</div></div>`;
}
function openSearch(st) {   // v141: st = what the search showed when a food was opened (Back from How much? brings it back)
  if (!st || st.q == null) st = null;
  if (!st?.sel || pick) { MSEL.on = false; MSEL.list = []; }   // v142: a fresh search starts with nothing ticked
  openSheet(pick ? (pick.title || 'Add an ingredient') : 'Search foods', `
    ${pick ? '<button class="btn ghost" id="pickScan">Scan a barcode instead</button>' : ''}
    ${pick?.back ? '<button class="btn ghost" id="pickBack">Back</button>' : ''}
    <input id="q" type="search" placeholder="Sweet potato, eggs, yogurt…" aria-label="Search foods" autocomplete="off">
    ${pick ? '' : '<div class="q-sel" id="qSelRow"><span id="qSelN" aria-live="polite"></span><button type="button" class="pl-btn" id="qSel" aria-pressed="false">Select several</button></div>'}
    <div class="list" id="results"></div>
    ${pick ? '' : '<button class="btn sel-go" id="qSelGo" type="button" hidden></button>'}
    <input id="qBrand" type="search" placeholder="Brand (optional): Classico, Kirkland…" aria-label="Brand, for searching packaged foods online" autocomplete="off" hidden>
    <button class="btn ghost" id="online" hidden>Search packaged foods online</button>
    <button class="btn ghost" id="custom">Enter a food by hand</button>
    ${pick ? '' : '<button class="btn ghost" id="quick">Quick add: just calories and protein</button>'}`);
  let items = [];
  if ($('pickScan')) $('pickScan').onclick = openScan;
  if ($('pickBack')) { const bk = pick.back; $('pickBack').onclick = () => { haptic(); pick = null; bk(); }; }   // v128: back to Change ingredients
  const show = () => {
    const q = $('q').value.trim().toLowerCase();
    if (!q) {
      const pins = pinnedFoods(), pinIds = new Set(pins.map(f => f.id));
      const lastOf = id => S.recent.find(r => (r.food.cookOf || r.food.id) === id);
      const pItems = pins.map(f => { const r = lastOf(f.id); return r ? { f: r.food.cookOf ? r.food : f, preset: r, meta: `last: ${fmtQty(r.qty)} ${unitWord(r.food, r.unit, r.qty)}` } : { f }; });
      const rItems = S.recent.filter(r => !pinIds.has(r.food.cookOf || r.food.id)).map(r => ({ f: r.food, preset: r, meta: `last: ${fmtQty(r.qty)} ${unitWord(r.food, r.unit, r.qty)}` }));
      items = [...pItems, ...rItems];
      const ph = pItems.length ? '<h3>Pinned</h3>' + listHtml(pItems) : '';
      const rh = rItems.length ? '<h3>Recent</h3>' + listHtml(rItems).replace(/data-i="(\d+)"/g, (m, i) => `data-i="${+i + pItems.length}"`) : '';
      if (items.length) $('results').innerHTML = ph + rh;
      else { items = BUILTIN_FOODS.slice(0, 10).map(f => ({ f })); $('results').innerHTML = '<h3>Common foods</h3>' + listHtml(items); }
      $('online').hidden = true; $('qBrand').hidden = true;
    } else {
      const words = q.split(/\s+/);
      const match = f => words.every(w => (f.name + ' ' + (f.brand || '') + ' ' + (f.alias || '')).toLowerCase().includes(w));
      // best matches first: name starts with it, then a word starts with it, then anywhere. Saved foods lead within each group.
      const rank = f => { const n = f.name.toLowerCase(); return n.startsWith(q) ? 0 : n.split(/[^a-z0-9%]+/).some(w => w.startsWith(words[0])) ? 1 : n.includes(words[0]) ? 2 : 3; };
      items = [...S.foods.filter(match), ...BUILTIN_FOODS.filter(match)].map((f, i) => ({ f, r: rank(f), i }))
        .sort((a, b) => (isPinned(b.f.id) - isPinned(a.f.id)) || a.r - b.r || a.i - b.i).slice(0, 30).map(x => ({ f: x.f }));   // v66: pinned first
      $('results').innerHTML = items.length ? listHtml(items) : '<p class="empty">No match in your foods. Try searching online (add the brand if you know it).</p>';
      $('online').hidden = false; $('qBrand').hidden = false;
    }
    paint();
  };
  const paint = () => { $('results')._items = items; selMark(); };   // v142: ticks for Select several
  $('results').onclick = async e => {
    const bc = e.target.closest('[data-brand]');   // v154: a brand chip under online results
    if (bc) { haptic(); $('qBrand').value = bc.dataset.brand; $('online').click(); return; }
    const b = e.target.closest('[data-i]'); if (!b) return; let it = items[+b.dataset.i];
    if (it.online && !(MSEL.on && !pick)) {   // v154: a search result has only part of the record (no per-serving numbers or allergens): fetch the whole product
      if (b.getAttribute('aria-busy') === 'true') return;
      b.setAttribute('aria-busy', 'true'); const full = await offFull(it.f); b.removeAttribute('aria-busy');
      if (!SH.open || !$('results') || items[+b.dataset.i] !== it) return;   // closed or searched again while it loaded
      if (full) { it = { ...it, f: full }; items[+b.dataset.i] = it; }
    }
    if (MSEL.on && !pick) { selToggle(it); return; }   // v142: Select several
    const was = { q: $('q').value, brand: $('qBrand').value, items, html: $('results').innerHTML, onl: !$('online').hidden, top: sheetBody.scrollTop };
    openAmount(it.f, it.preset, { back: { label: 'Back to search', fn: () => openSearch(was) } }); };
  $('q').oninput = () => { holdSheetHeight(); show(); };
  if (st) { $('q').value = st.q; $('qBrand').value = st.brand || ''; items = st.items; $('results').innerHTML = st.html; $('online').hidden = $('qBrand').hidden = !st.onl; paint(); requestAnimationFrame(() => { sheetBody.scrollTop = st.top; }); }
  else show();
  if ($('qSel')) {   // v142: tick several foods, check the amounts, add them together
    $('qSel').onclick = () => { MSEL.on = !MSEL.on; if (!MSEL.on) MSEL.list = []; haptic(); selMark(); };
    $('qSelGo').onclick = () => { haptic(); const was = { q: $('q').value, brand: $('qBrand').value, items, html: $('results').innerHTML, onl: !$('online').hidden, top: sheetBody.scrollTop, sel: true }; openSelReview(() => openSearch(was)); };
  }
  $('online').onclick = async () => {
    const q = $('q').value.trim(), brand = $('qBrand').value.trim(); if (!q && !brand) return;
    holdSheetHeight();
    const run = OSRUN.n = OSRUN.n + 1;
    $('results').innerHTML = `<div class="loading"><div class="spinner"></div>Searching Open Food Facts${brand ? ' for ' + esc(brand) : ''}…</div>`;
    const r = await offSearch(q, brand);
    if (run !== OSRUN.n || !SH.open || !$('results')) return;   // a newer search, or the panel closed
    if (r.failed) { items = []; $('results').innerHTML = "<p class=\"empty\">Couldn't reach the food database. Check your connection.</p>"; paint(); return; }
    items = r.foods.map(f => ({ f, online: true }));
    $('results').innerHTML = items.length ? osBrandChips(r.foods, brand) + listHtml(items)
      : `<p class="empty">${brand ? `Nothing found online for ${esc(brand)}. Check the brand's spelling, or try fewer words.` : 'Nothing found online. Try fewer words, or put the brand in the Brand box.'}</p>`;
    paint();
  };
  $('qBrand').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); $('qBrand').blur(); $('online').click(); } };
  if ($('quick')) $('quick').onclick = () => openQuick(items.length ? '' : $('q').value.trim());   // carry the text over only if nothing matched
  $('custom').onclick = () => { const typed = $('q').value.trim(); openSheet('Enter a food', '<div id="labelOut"></div>'); labelForm($('labelOut'), {}, '', null, typed); };
}

/* ---------- quick add: one-off numbers, nothing saved to your foods ---------- */
function openQuick(typed) {
  const dn = $('dayLabel').textContent;
  let slot = defaultSlot();
  openSheet('Quick add', `
    <p class="hint">For one-offs like a restaurant meal, a sample or a friend's cooking. Nothing is added to your saved foods.</p>
    <label>What was it? (optional)<input id="qName" maxlength="40" value="${esc(typed || '')}" placeholder="e.g. Sample cup at work"></label>
    <div class="grid2"><label>Calories<input id="qK" type="number" inputmode="decimal" min="0"></label><label>Protein (g)<input id="qP" type="number" inputmode="decimal" min="0"></label></div>
    ${slotChips(slot)}
    <button class="btn" id="qAdd">Add to ${dn === 'Today' ? 'today' : esc(dn)}</button>`);
  $('aSlot').onclick = e => { const b = e.target.closest('[data-s]'); if (!b) return; slot = b.dataset.s; haptic();
    [...$('aSlot').children].forEach(c => c.setAttribute('aria-pressed', c.dataset.s === slot)); };
  $('qAdd').onclick = () => {
    const k = parseFloat($('qK').value) || 0, pr = parseFloat($('qP').value) || 0;
    if (!(k > 0 || pr > 0) || k > 10000 || pr > 1000) { toast('Enter the calories, the protein, or both.'); return; }
    addEntry($('qName').value.trim() || 'Quick add', k, pr, 'quick add', null, slot);
    closeSheet(); toast(`Added ${Math.round(k)} kcal · ${fmtG(pr)}g protein`);
  };
  setTimeout(() => $('qK')?.focus(), 350);
}

/* ---------- meals ---------- */
function mealFood(m) {
  const f = { id: m.one ? m.id : 'meal-' + m.id, name: m.name, source: 'meal', kcalServ: m.kcal, proServ: m.pro };
  if (m.one) { f.one = true; f.items = m.items; if (m.grp) f.grp = m.grp; if (m.adj) f.adj = m.adj; }   // v127: a one-time meal (grouped, or changed for one copy)
  const n = Math.max(1, m.servings || 1);
  if (m.cookedG > 0) {        // weighed batch: log any amount by grams or hand portions
    f.servingG = m.cookedG / n; f.servingLabel = `${Math.round(f.servingG)} g`;
    f.kcal100 = (m.totalK ?? m.kcal * n) / m.cookedG * 100; f.pro100 = (m.totalP ?? m.pro * n) / m.cookedG * 100;
  }
  // fibre only when every ingredient has it (worked out from the saved ingredients, nothing new is stored)
  const fibs = (m.items || []).map(itemFib);
  if (fibs.length && fibs.every(x => x != null)) {
    const tot = fibs.reduce((a, b) => a + b, 0);
    f.fibServ = tot / n; if (m.cookedG > 0) f.fib100 = tot / m.cookedG * 100;
  }
  // v84: carbs and fat the same way, only when every ingredient has them
  const macs = (m.items || []).map(itemMac);
  if (macs.length && macs.every(x => x)) {
    const c = macs.reduce((a, x) => a + x.carb, 0), ft = macs.reduce((a, x) => a + x.fat, 0);
    f.carbServ = c / n; f.fatServ = ft / n; if (m.cookedG > 0) { f.carb100 = c / m.cookedG * 100; f.fat100 = ft / m.cookedG * 100; }
  }
  return f;
}
function entryFood(e) { return e.food || { id: 'entry-' + e.id, name: e.name, source: 'entry', kcalServ: e.kcal, proServ: e.pro }; }
/* =================== v114: WHAT'S IN A LOGGED MEAL =================== */
/* Kan, 11 Nov 2026: "Logged built meals should have an info icon showing what the ingredients are and their macros" (view only).
   From v114 a meal entry keeps a copy of its ingredients from when it was logged (e.mi: {s servings, k whole-recipe kcal, g cooked
   weight?, items: [{n name, q amount, w unit word (w1 for one), k, p, c?, f?}]}, the whole recipe), so changing the recipe later never
   changes an older day. Entries logged before v114 use the saved meal as it is now, only while it still gives the calories that were
   logged (like v49's fibre). Amounts are scaled to what the entry logged (servings, or grams of a weighed pot). */
const MI_WHOLE = new Set(['g', 'ml']);
function mealSnap(m, f) {
  const items = (m?.items || []).filter(it => it.food); if (!items.length) return null;
  const n = Math.max(1, m.servings || 1), out = { s: n, k: r1(calc(f || mealFood(m), n, 'serving').kcal), items: [] };
  if (m.cookedG > 0) out.g = m.cookedG;
  items.forEach(it => {
    const v = calc(it.food, it.qty, it.unit), x = { n: it.food.name, q: it.qty, w: unitWord(it.food, it.unit, 2) || it.unit, k: r1(v.kcal), p: r1(v.pro) };
    const w1 = unitWord(it.food, it.unit, 1); if (w1 && w1 !== x.w) x.w1 = w1;
    const mc = itemMac(it); if (mc) { x.c = r1(mc.carb); x.f = r1(mc.fat); }
    out.items.push(x);
  });
  return out;
}
/* a meal being logged keeps its ingredients, but only when the food logged is the saved meal as it is now (not an old Recent copy) */
function snapMealEntry(e) {
  if (e.food?.source !== 'meal' || e.mi || e.food.one) return;   // v127: a one-time meal carries its own ingredients
  const m = mealOf(e.food); if (!m) return;
  const now = mealFood(m); if (now.kcalServ !== e.food.kcalServ || (now.kcal100 ?? null) !== (e.food.kcal100 ?? null)) return;
  const s = mealSnap(m, e.food); if (s) e.mi = s;
}
/* the ingredients of a logged meal, scaled to what was logged; null when they can't be shown exactly */
function entryIngs(e) {
  if (!hasIngs(e?.food) || !(e.qty > 0) || !(e.kcal >= 0)) return null;
  let s = e.mi, live = false;
  if (!s) {
    const m = ingMeal(e.food); if (!m) return null;
    const f = m.idea ? ideaFoods().find(x => x.id === m.id) : mealFood(m);   // v138 if (!unitsFor(f).some(u => u.key === e.unit)) return null;
    if (Math.abs(calc(f, e.qty, e.unit).kcal - e.kcal) > Math.max(3, e.kcal * 0.03)) return null;   // changed since it was logged
    s = mealSnap(m, f); live = true;
  }
  if (!s?.items?.length) return null;
  const u = unitsFor(e.food).find(x => x.key === e.unit);
  const frac = e.unit === 'serving' ? e.qty / s.s : s.g > 0 && u?.g ? e.qty * u.g / s.g : s.k > 0 ? e.kcal / s.k : null;
  if (!(frac > 0)) return null;
  const items = s.items.map(x => { const q = x.q * frac, qs = MI_WHOLE.has(x.w) ? String(Math.max(1, Math.round(q))) : fmtQty(q);
    return { n: x.n, amt: `${qs} ${+qs <= 1 ? x.w1 || x.w : x.w}`, k: x.k * frac, p: x.p * frac, c: x.c != null ? x.c * frac : null, f: x.f != null ? x.f * frac : null }; });
  return { items, frac, s, live };
}
/* v116: also from Plan my day (Kan, 13 Nov: "Add the information icon too here in the plan my day"): a logged meal there, or a
   planned one (opts.planned = its meal: worked out from the saved meal at the planned amount). opts.back reopens Plan my day. */
function openMealInfo(id, opts = {}) {
  const e = typeof id === 'object' ? id : entriesFor(opts.d || day).find(x => x.id === id), r = entryIngs(e); if (!r) return;
  const verb = opts.planned ? 'planned' : 'logged';
  const allMac = r.items.every(x => x.c != null), sum = k => r.items.reduce((a, x) => a + x[k], 0);
  const time = opts.planned ? `Planned for ${slotLabel(opts.planned).toLowerCase()}` : e.at ? new Date(e.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
  const amt = (e.detail || '').split(' · ')[0];
  const whole = Math.abs(r.frac - 1) < 0.005;
  const note = whole ? (r.s.s > 1 ? `The whole recipe (${r.s.s} servings).` : '')
    : r.s.g > 0 && e.unit !== 'serving' ? `Scaled to the ${amt} you ${verb}, from a ${kc(r.s.g)} g pot.`
    : `Scaled to the ${amt} you ${verb}. The recipe makes ${r.s.s} serving${r.s.s === 1 ? '' : 's'}.`;
  /* v127: a one-time meal says what it is; a logged meal can be copied to another day or put in a plan (its ingredients changed for
     that copy if you like), and a grouped one can be ungrouped */
  const one = e.food?.one ? (e.food.adj ? `Changed just for this ${opts.planned ? 'plan' : 'day'} from “${e.food.adj}”. That meal stays as it is.` : e.food.grp ? `Grouped from ${e.food.grp} foods you logged.` : '') : '';
  const logged = !opts.planned && e.id !== 'plan' && !!entriesFor(opts.d || day).find(x => x === e);
  const shareable = (m => m?.items?.some(it => it.food) ? m : null)(mealOf(e.food));   // v133
  /* v148: each of your own foods in the list can be shared on its own (matched to the meal's ingredients by name) */
  const ingF = ((ingMeal(e.food) || {}).items || []).filter(it => it.food).map(it => it.food);
  const shf = r.items.map(x => { const f = ingF.find(y => y.name === x.n); return f && shfOk(f) ? shfBase(f) : null; });
  openSheet('Ingredients', `
    <div class="food-head" id="miHead"><strong>${esc(e.name)}</strong><span>${esc([amt, time].filter(Boolean).join(' · '))}</span></div>
    ${note ? `<p class="hint" id="miNote">${esc(note)}</p>` : ''}${one ? `<p class="hint" id="miOne">${esc(one)}</p>` : ''}
    <div class="mi-list" id="miList">${r.items.map((x, i) => `<div class="mi-r"><span class="n">${esc(x.n)}${shf[i] ? `<button class="mi-b mi-sh" type="button" data-shf="${i}" aria-label="Share ${esc(x.n)}">${icon('i-share')}</button>` : ''}<small>${esc(x.amt)}${x.c != null ? ` · ${fmtG(x.c)}g carbs · ${fmtG(x.f)}g fat` : ''}</small></span><span class="c">${Math.round(x.k)}<small>kcal</small></span><span class="pill">${fmtG(x.p)}g</span></div>`).join('')}</div>
    <div class="mi-tot" id="miTot"><span class="n">Total<small>${allMac ? `${fmtG(sum('c'))}g carbs · ${fmtG(sum('f'))}g fat` : 'Carbs and fat aren\'t known for every ingredient'}</small></span><span class="c">${Math.round(e.kcal)}<small>kcal</small></span><span class="pill">${fmtG(e.pro)}g</span></div>
    ${opts.pi != null ? `<div class="pl-btns mi-acts" id="miActs"><button type="button" class="pl-btn" id="miAdj">${icon('i-adjust')}Change ingredients</button></div>` : ''}
    ${logged ? `<div class="pl-btns mi-acts" id="miActs"><button type="button" class="pl-btn" id="miAdj">${icon('i-adjust')}Change ingredients</button><button type="button" class="pl-btn" id="miCopy">${icon('i-plus')}Copy to another day</button><button type="button" class="pl-btn" id="miPlan">${icon('i-plan')}Add to a plan</button>${e.parts?.length ? `<button type="button" class="pl-btn" id="miUngroup">${icon('i-grip')}Ungroup</button>` : ''}</div>` : ''}
    ${shareable ? '<button class="btn ghost" id="miShare">Share this meal</button>' : ''}
    ${opts.back ? '<button class="btn ghost" id="miBack">Back to Plan my day</button>' : ''}`);
  if ($('miBack')) $('miBack').onclick = () => { haptic(); opts.back(); };
  if (opts.back) sheetBackTo({ label: 'Back to Plan my day', fn: opts.back });   // v141: the same Back beside the title
  if ($('miShare')) $('miShare').onclick = () => { haptic(); openShareMeal(shareable, { label: 'Back to ingredients', fn: () => openMealInfo(id, opts) }); };   // v133: the whole recipe
  $('miList').onclick = ev => { const b = ev.target.closest('[data-shf]'); if (!b) return; haptic(); openShareFood(shf[+b.dataset.shf], { label: 'Back to ingredients', fn: () => openMealInfo(id, opts) }); };   // v148: just one food
  /* v127b (Kan, 23 Nov: "What I want is being able to adjust the ingredients" in Plan my day): Change ingredients right here, for this
     planned meal (only the plan changes) or this logged entry (only that entry changes); the saved meal stays the same */
  if (opts.pi != null && $('miAdj')) $('miAdj').onclick = () => {
    const d = opts.pd, i = opts.pi, x = planStore().plans?.[d]?.items?.[i]; if (!x) return; haptic();
    const lab = slotLabel(x.slot), f = freshFood(x.food);
    openAdjust({ food: f, qty: x.qty, unit: x.unit, label: `Update ${lab.toLowerCase()}`, back: () => openMealInfo(id, opts), done: r => {
      if (r.same) { opts.back(); return; }
      let prev, prevLater;
      planEdit(d, p => { prev = p.items.map(y => ({ ...y })); prevLater = p.later ? [...p.later] : null; const y = p.items[i]; if (!y) return;
        p.items[i] = { ...y, food: r.f, qty: r.qty, unit: r.unit, oil: null, idea: false }; p.items.forEach(z => { if (z.slot === y.slot) z.lock = true; }); });
      makePlan(planCtx(d)); renderPlanBtn(); opts.back();
      toast(`${lab} updated, locked`, { label: 'Undo', fn: () => planUndo(d, prev, prevLater) });
    } });
  };
  if (logged) {
    const d = opts.d || day, again = () => openMealInfo(e.id, opts), base = entryAdjBase(e);
    $('miAdj').hidden = !base;
    $('miAdj').onclick = () => { haptic(); openAdjust({ food: e.food, qty: e.qty, unit: e.unit, base, label: 'Save changes', back: again, done: r => {
      if (r.same) { again(); return; }
      const was = JSON.parse(JSON.stringify(e));
      Object.assign(e, { name: r.f.name, kcal: r1(r.v.kcal), pro: r1(r.v.pro), detail: r.detail, food: r.f, qty: r.qty, unit: r.unit }); setFib(e, r.v.fib);
      delete e.mi; delete e.parts; snapMealEntry(e);
      touchDay(d); closeSheet(); renderTotals(); renderRows(); haptic();
      toast('Entry updated', { label: 'Undo', fn: () => { const l = entriesFor(d), j = l.indexOf(e); if (j >= 0) { l[j] = was; touchDay(d); renderTotals(); renderRows(); } } });
    } }); };
    const go = dest => { haptic(); openAdjust({ food: e.food, qty: e.qty, unit: e.unit, base, sub: e.detail, kcal: e.kcal, pro: e.pro, dest, from: d, slot: slotOf(e), back: again,
      title: dest === 'day' ? 'Copy to another day' : 'Add to a plan',
      done: x => dest === 'day' ? copyEntryTo(e, x, d) : addToPlan(x.d, x.slot, x.f, x.qty, x.unit) }); };
    $('miCopy').onclick = () => go('day'); $('miPlan').onclick = () => go('plan');
    if ($('miUngroup')) $('miUngroup').onclick = () => ungroupEntry(e.id, d);
  }
}
/* v116: a planned meal as an entry, so its ingredients show at the planned amount (null when it isn't a built meal with ingredients) */
function planMealEntry(x) {
  const f = freshFood(x.food); if (!hasIngs(f)) return null;   // v138: or a home idea
  const v = planVal({ ...x, food: f });
  return { id: 'plan', name: f.name, food: f, qty: x.qty, unit: x.unit, kcal: v.kcal, pro: v.pro, detail: `${fmtQty(x.qty)} ${unitWord(f, x.unit, x.qty)}` };
}
/* =================== v127: GROUP FOODS INTO ONE MEAL, AND CHANGE A MEAL JUST FOR ONE COPY ===================
   Kan, 23 Nov 2026 (his Today screenshot: a breakfast of 8 foods, 751 kcal): "a feature where after adding ingredients like this we
   can group them and name it… we can save it to our meals or it's just a one time thing so we can always copy it into another day or
   even in plan my day", then "adjust the macros when I select a meal in plan my day or copy it… reduce the grams of maybe say chicken
   or cereal… it won't affect the saved meal itself and it's only in that instance". He chose: Save to My meals off by default, a
   grouped meal copies over as 1 serving (no amount question), and a Save as new meal button.
   A one-time meal is a food that carries its own ingredients (source 'meal', one: true, items like a saved meal's, 1 serving; grp =
   how many foods were grouped, adj = the meal it was changed from). It lives only on the entry or plan item that uses it, never in
   S.meals or S.foods, and mealOf() treats it like a saved meal, so the ⓘ, carbs, fat, fibre, Plan my day and Copy work as they do
   for saved meals. A grouped entry also keeps the entries it was made from (e.parts), so Ungroup puts them back. Nothing new at the
   top level of saved data. */
function makeOne(name, items, tag = {}) {
  const its = JSON.parse(JSON.stringify(items)), t = its.reduce((a, it) => { const v = calc(it.food, it.qty, it.unit); return { k: a.k + v.kcal, p: a.p + v.pro }; }, { k: 0, p: 0 });
  return mealFood({ id: 'one-' + uid(), one: true, name, servings: 1, items: its, kcal: tag.kcal ?? r1(t.k), pro: tag.pro ?? r1(t.p), ...(tag.grp ? { grp: tag.grp } : {}), ...(tag.adj ? { adj: tag.adj } : {}) });
}
/* one logged entry as meal ingredients: its own food at its amount (plus the cooking oil as its own line), or, when its numbers
   can't be rebuilt from a food (a quick add, Subway extras, numbers changed since), exactly what was logged as one serving */
function groupItems(e) {
  const f = e.food, oil = OIL[e.oil]?.k || 0;
  if (f && e.qty > 0 && !e.adds?.length && unitsFor(f).some(u => u.key === e.unit)) {
    const v = calc(f, e.qty, e.unit), logged = e.kcal - oil;
    if (Math.abs(v.kcal - logged) <= Math.max(3, logged * 0.03)) {
      const out = [{ food: JSON.parse(JSON.stringify(f)), qty: e.qty, unit: e.unit }];
      if (oil) out.push({ food: { id: 'oil-' + e.oil, name: `Cooking oil (${e.oil === 'lot' ? 'plenty' : 'a little'})`, source: 'entry', kcalServ: oil, proServ: 0, carbServ: 0, fatServ: r1(oil / 9) }, qty: 1, unit: 'serving' });
      return out;
    }
  }
  const sf = { id: 'entry-' + e.id, name: e.name, source: 'entry', kcalServ: r1(e.kcal), proServ: r1(e.pro) };
  const fb = entryFib(e), mc = entryMac(e);
  if (fb != null) sf.fibServ = r1(fb);
  if (mc) { sf.carbServ = r1(mc.carb); sf.fatServ = r1(mc.fat); }
  return [{ food: sf, qty: 1, unit: 'serving' }];
}
function openGroup(slot) {
  const d = day, es = entriesFor(d).filter(e => slotOf(e) === slot); if (es.length < 2) return;
  const sel = new Set(es.map(e => e.id)), lab = slotLabel(slot).toLowerCase();
  let save = false;
  openSheet(`Group ${lab}`, `
    <p class="hint" id="grHint">Pick what goes together and give it a name. It becomes one line on ${d === todayIso() ? 'today' : 'that day'}, with its ingredients under the <b>ⓘ</b>.</p>
    <div class="list gr-list" id="grList">${es.map(e => `<button type="button" class="item gr-i" data-gr="${esc(e.id)}" aria-pressed="true"><i class="gr-c" aria-hidden="true"></i><span class="nm">${esc(e.name)}<small>${esc(e.detail || '')}</small></span><span class="meta">${kc(e.kcal)} kcal${entryPcf(e)}</span></button>`).join('')}</div>
    <label>Name<input id="grName" maxlength="60" placeholder="Like Protein pancakes" autocomplete="off"></label>
    <div class="nt-row gr-sw"><span class="nt-t"><b>Save to My meals</b><small id="grSwT"></small></span><button class="nt-sw" id="grSave" type="button" role="switch" aria-checked="false" aria-label="Save to My meals"></button></div>
    <p class="hint" id="grSum"></p>
    <button class="btn" id="grGo">Group these</button>`);
  const upd = () => {
    const g = es.filter(e => sel.has(e.id));
    $('grSum').textContent = g.length < 2 ? 'Pick at least 2 foods.' : `${g.length} foods · ${kc(g.reduce((a, e) => a + e.kcal, 0))} kcal · ${fmtG(g.reduce((a, e) => a + e.pro, 0))}g protein`;
    $('grSwT').textContent = save ? 'It’s added to My meals too, so you can log it again with one tap.' : 'Off: just for this day. You can still copy it to another day or add it to a plan.';
  };
  upd();
  $('grList').onclick = ev => { const b = ev.target.closest('[data-gr]'); if (!b) return; haptic();
    if (sel.has(b.dataset.gr)) sel.delete(b.dataset.gr); else sel.add(b.dataset.gr); b.setAttribute('aria-pressed', sel.has(b.dataset.gr)); upd(); };
  $('grSave').onclick = () => { save = !save; haptic(); $('grSave').setAttribute('aria-checked', save); upd(); };
  $('grGo').onclick = () => {
    const g = es.filter(e => sel.has(e.id)), name = $('grName').value.trim().replace(/\s+/g, ' ');
    if (g.length < 2) { toast('Pick at least 2 foods.'); return; }
    if (!name) { toast('Give it a name first.'); $('grName').focus(); return; }
    if (save && S.meals.some(m => m.name.toLowerCase() === name.toLowerCase())) { toast('You have a meal with that name'); return; }
    const items = g.flatMap(groupItems), k = r1(g.reduce((a, e) => a + e.kcal, 0)), p = r1(g.reduce((a, e) => a + e.pro, 0)), fibs = g.map(entryFib);
    let m = null, f;
    if (save) { m = { id: uid(), name, servings: 1, items: JSON.parse(JSON.stringify(items)) }; const t = mealTotals(m); m.kcal = Math.round(t.kcal); m.pro = Math.round(t.pro); S.meals.push(m); f = mealFood(m); S.slotPref[f.id] = slot; }
    else f = makeOne(name, items, { kcal: k, pro: p, grp: g.length });
    const ne = { id: uid(), name, kcal: k, pro: p, detail: '1 serving', at: Math.min(...g.map(e => e.at || Date.now())), slot, food: f, qty: 1, unit: 'serving', parts: JSON.parse(JSON.stringify(g)) };
    if (fibs.every(x => x != null)) ne.fib = r1(fibs.reduce((a, b) => a + b, 0));
    if (m) snapMealEntry(ne);
    const list = entriesFor(d), before = list.slice(), i0 = list.findIndex(e => sel.has(e.id));
    S.log[d] = list.filter(e => !sel.has(e.id)); S.log[d].splice(Math.min(i0, S.log[d].length), 0, ne);
    touchDay(d); if (m) touchMeta(); closeSheet(); renderTotals(); renderRows(); haptic();
    toast(`Grouped: ${name}`, { label: 'Undo', fn: () => { S.log[d] = before; if (m) { S.meals = S.meals.filter(x => x !== m); delete S.slotPref[f.id]; touchMeta(); } touchDay(d); renderTotals(); renderRows(); } });
  };
}
/* Ungroup: the entries it was made from come back (scaled if the grouped line's amount was changed since) */
function ungroupEntry(id, d) {
  const list = entriesFor(d), i = list.findIndex(x => x.id === id), e = list[i]; if (!e?.parts?.length) return;
  const pk = e.parts.reduce((a, x) => a + x.kcal, 0), fr = pk > 0 ? e.kcal / pk : 1, same = Math.abs(fr - 1) < 0.01, before = list.slice();
  const back = e.parts.map(x => { const c = JSON.parse(JSON.stringify(x)); c.id = uid(); c.slot = slotOf(e);
    if (!same) { c.kcal = r1(c.kcal * fr); c.pro = r1(c.pro * fr); if (c.fib != null) c.fib = r1(c.fib * fr);
      if (c.food && c.qty > 0) { c.qty = r1(c.qty * fr); c.detail = `${fmtQty(c.qty)} ${unitWord(c.food, c.unit, c.qty)}${c.oil ? ` · ${OIL[c.oil].d}` : ''}`; delete c.mi; } }
    return c; });
  list.splice(i, 1, ...back); touchDay(d); closeSheet(); renderTotals(); renderRows(); haptic();
  toast(`Ungrouped ${back.length} foods`, { label: 'Undo', fn: () => { S.log[d] = before; touchDay(d); renderTotals(); renderRows(); } });
}
/* The ingredients of a meal food at an amount, as editable amounts (null when it has none, or they can't be worked out exactly) */
const adjRound = (q, u) => bigUnit(u) ? Math.max(1, Math.round(q)) : Math.round(q * 100) / 100;
function adjBase(f, qty, unit) {   // v138: a home idea too
  const m = ingMeal(f); if (!m?.items?.length || !(qty > 0)) return null;
  const n = Math.max(1, m.servings || 1), u = unitsFor(f).find(x => x.key === unit);
  const frac = unit === 'serving' ? qty / n : m.cookedG > 0 && u?.g ? qty * u.g / m.cookedG : null; if (!(frac > 0)) return null;
  const items = m.items.filter(it => it.food && it.qty > 0 && unitsFor(it.food).some(x => x.key === it.unit)); if (items.length !== m.items.length) return null;
  return { m, frac, items: items.map(it => ({ food: it.food, unit: it.unit, q0: adjRound(it.qty * frac, it.unit) })) };
}
/* a logged entry can be changed from its meal only while it's still the meal as it is now (else it's copied exactly as logged) */
function entryAdjBase(e) {
  const m = ingMeal(e.food); if (!m) return null;
  if (e.mi && JSON.stringify(e.mi) !== JSON.stringify(mealSnap(m, e.food))) return null;
  if (!e.mi && !m.one && !entryIngs(e)) return null;
  return adjBase(e.food, e.qty, e.unit);
}
/* The Adjust screen: each ingredient's amount for this copy only (the saved meal never changes). o = {food, qty, unit, base?, title,
   label, dest: null | 'day' | 'plan', slot, from (the entry's day), back, done(r)}. r = {f, qty, unit, v, detail, same, d, slot}. */
/* v128 (Kan, 23 Nov: "swipe and remove an ingredient I do not want in the plan my day grouped meal and also maybe add an ingredient"):
   the list is this panel's own copy: A.items = [{food, unit, q0, q, add?, gone?}]. Swipe a row left to take it out (Undo puts it back),
   + Add ingredient opens the food search and comes back here with it. The saved meal never changes. A0 = the state when coming back. */
const ingCount = n => `${n} ingredient${n === 1 ? '' : 's'}`;
function openAdjust(o, A0) {
  const b = o.base !== undefined ? o.base : adjBase(o.food, o.qty, o.unit), t = todayIso(), tm = shift(t, 1);
  const A = A0 || { items: b ? b.items.map(x => ({ food: x.food, unit: x.unit, q0: x.q0, q: x.q0 })) : [], d: null, slot: o.slot || 'lunch', saved: null };
  const live = () => A.items.filter(x => !x.gone);
  const dn = d => d === t ? 'today' : d === tm ? 'tomorrow' : d === shift(t, -1) ? 'yesterday' : shortDate(d);
  let days = [];
  if (o.dest === 'day') { days = [t, shift(t, -1)].filter(d => d !== o.from); if (!A0) A.d = days[0]; else if (!days.includes(A.d)) days.push(A.d); }
  const avail = d => o.dest === 'plan' && d === t ? planCtx(t).avail : SLOTS.map(x => x[0]);
  if (o.dest === 'plan') { const c = planCtx(t); days = c.closed || !c.avail.length ? [tm] : [t, tm]; if (!A0) A.d = days.includes(t) && avail(t).includes(A.slot) ? t : tm; }   // its own meal, tomorrow if that's done today
  const fixSlot = () => { const av = avail(A.d); if (!av.includes(A.slot)) A.slot = av[0]; };
  if (o.dest) fixSlot();
  const head = o.dest ? '' : '<p class="hint" id="ajOnly">Only for this time. Your saved meal stays as it is.</p>';
  openSheet(o.title || 'Change ingredients', `
    <div class="food-head" id="ajHead"><strong>${esc(o.food.name)}</strong><span id="ajCount">${b ? ingCount(live().length) : esc(o.sub || '')}</span></div>
    ${head}
    ${o.dest ? `<div class="chips" id="ajDays" role="group" aria-label="Which day">${days.map(d => `<button class="chip" data-ad="${d}" aria-pressed="${d === A.d}">${esc(quipCap(dn(d)))}</button>`).join('')}</div>
      ${o.dest === 'day' ? `<label class="aj-date">Or pick a date<input type="date" id="ajDate" min="${shift(t, -90)}" max="${t}" value="${A.d}"></label>` : ''}
      ${slotChips(A.slot)}` : ''}
    <div class="result"><div><span class="num" id="ajK">0</span><small>kcal</small></div><div class="pro"><span class="num" id="ajP">0g</span><small>protein</small></div></div>
    ${b ? `<div class="aj-list" id="ajList">${A.items.map((x, i) => x.gone ? '' : `<div class="aj-r${x.add ? ' add' : ''}" data-aj="${i}"><button type="button" class="aj-rm" data-ajx="${i}" aria-label="Remove ${esc(x.food.name)}" tabindex="-1">Remove</button><div class="aj-in"><span class="n">${esc(x.food.name)}<small id="ajV-${i}"></small></span><span class="aj-q"><span class="aj-st"><button type="button" class="aj-s" data-ajm="${i}" aria-label="Less ${esc(x.food.name)}">−</button><input type="number" inputmode="decimal" step="any" min="0" id="ajQ-${i}" data-ajq="${i}" value="${x.q}" aria-label="${esc(x.food.name)}, in ${esc(unitWord(x.food, x.unit, 2))}"><button type="button" class="aj-s" data-ajp="${i}" aria-label="More ${esc(x.food.name)}">+</button></span><span class="aj-u" id="ajU-${i}"></span></span></div></div>`).join('')}</div>
      <button class="btn ghost aj-add" id="ajAdd" type="button">+ Add ingredient</button>
      <p class="hint" id="ajHint">${o.dest ? 'Change an amount to have more or less of it this time; your saved meal stays as it is. ' : ''}Swipe an ingredient left to remove it.</p>
      <button class="linkbtn" id="ajReset" type="button" hidden>Back to the usual ingredients</button>`
    : `<p class="hint" id="ajFixed">This meal has changed since you logged it, so it’s copied exactly as it was.</p>`}
    <button class="btn" id="ajGo"></button>
    ${b ? `<button class="btn ghost" id="ajSave" type="button">Save as new meal</button>
      <div class="aj-new" id="ajNew" hidden><label>Name for the new meal<input id="ajName" maxlength="60" autocomplete="off"></label><button class="btn" id="ajSaveGo" type="button">Save to My meals</button></div>
      <p class="hint" id="ajSaved" hidden></p>` : ''}
    ${o.back ? '<button class="btn ghost" id="ajBack" type="button">Back</button>' : ''}`);
  const changed = () => b && A.items.some(x => x.add ? !x.gone && x.q > 0 : x.gone || Math.abs(x.q - x.q0) > 1e-9);
  const result = () => {
    if (A.saved) { const f = mealFood(A.saved); return { f, qty: 1, unit: 'serving', detail: '1 serving' }; }
    if (!changed()) return { f: o.food, qty: o.qty, unit: o.unit, same: true, detail: `${fmtQty(o.qty)} ${unitWord(o.food, o.unit, o.qty)}` };
    const items = live().map(x => ({ food: x.food, qty: x.q, unit: x.unit })).filter(x => x.qty > 0);
    return { f: makeOne(o.food.name, items, { adj: b.m.adj || o.food.name, grp: b.m.grp }), qty: 1, unit: 'serving', detail: '1 serving · changed' };
  };
  const goLabel = () => o.dest === 'day' ? `Copy to ${dn(A.d)}` : o.dest === 'plan' ? `Add to ${dn(A.d)}’s ${slotLabel(A.slot).toLowerCase()}` : o.label;
  const upd = () => {
    let k = 0, p = 0;
    if (b) { A.items.forEach((x, i) => { if (x.gone) return; const v = calc(x.food, x.q, x.unit); k += v.kcal; p += v.pro;
      $(`ajV-${i}`).textContent = x.q > 0 ? `${kc(v.kcal)} kcal · ${fmtG(v.pro)}g${x.add ? ' · added' : ''}` : 'Left out';
      $(`ajU-${i}`).textContent = unitWord(x.food, x.unit, x.q === 1 ? 1 : 2);
      document.querySelector(`.aj-r[data-aj="${i}"]`).classList.toggle('ch', !x.add && Math.abs(x.q - x.q0) > 1e-9); });
      $('ajCount').textContent = ingCount(live().length); }
    else { const v = calc(o.food, o.qty, o.unit); k = o.kcal ?? v.kcal; p = o.pro ?? v.pro; }
    animateNum($('ajK'), k, undefined, 180); animateNum($('ajP'), p, fmtP, 180);
    if ($('ajReset')) $('ajReset').hidden = !changed() || !!A.saved;
    $('ajGo').textContent = goLabel();
  };
  upd();
  if (b) {
    $('ajList').oninput = ev => { const i = ev.target.dataset.ajq; if (i == null) return; const q = parseFloat(ev.target.value); A.items[+i].q = q > 0 ? q : 0; upd(); };
    const remove = i => { const x = A.items[i]; if (!x || x.gone) return;
      if (live().length < 2) { toast('Keep at least one ingredient.'); swipeBack(i); return; }
      haptic(); x.gone = true; openAdjust(o, A);
      toast(`Removed ${x.food.name}`, { label: 'Undo', fn: () => { if (SH.open && $('ajList') && !A.saved) { x.gone = false; openAdjust(o, A); } } }); };
    const swipeBack = i => { const r = document.querySelector(`.aj-r[data-aj="${i}"] .aj-in`); if (r) { r.style.transition = ''; r.style.transform = ''; setTimeout(() => r.parentElement.classList.remove('sw'), 200); } };
    $('ajList').onclick = ev => { const x0 = ev.target.closest('[data-ajx]'); if (x0) { remove(+x0.dataset.ajx); return; }
      const m = ev.target.closest('[data-ajm]'), pl = ev.target.closest('[data-ajp]'); if (!m && !pl) return;
      const i = +(m || pl).dataset[m ? 'ajm' : 'ajp'], x = A.items[i], st = stepFor(x.unit); haptic();
      x.q = adjRound(Math.max(0, (x.q || 0) + (m ? -st : st)), x.unit); if (x.q < 0.01) x.q = 0; $(`ajQ-${i}`).value = x.q; upd(); };
    // swipe left on a row: it slides with the finger; past a third of its width it's removed, otherwise it springs back
    let sw = null;
    $('ajList').addEventListener('pointerdown', ev => { const r = ev.target.closest('.aj-r'); if (!r || A.saved || ev.target.closest('input, button')) return;
      sw = { i: +r.dataset.aj, x0: ev.clientX, y0: ev.clientY, el: r.querySelector('.aj-in'), w: r.offsetWidth, on: false, id: ev.pointerId }; });
    $('ajList').addEventListener('pointermove', ev => { if (!sw || ev.pointerId !== sw.id) return; const dx = ev.clientX - sw.x0, dy = ev.clientY - sw.y0;
      if (!sw.on) { if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { sw = null; return; } if (dx < -10 && Math.abs(dx) > Math.abs(dy)) { sw.on = true; sw.el.parentElement.classList.add('sw'); sw.el.style.transition = 'none'; try { ev.target.setPointerCapture?.(ev.pointerId); } catch (e) {} } else return; }
      ev.preventDefault(); sw.el.style.transform = `translateX(${Math.min(0, dx)}px)`; });
    const swEnd = ev => { if (!sw || ev.pointerId !== sw.id) return; const s0 = sw; sw = null; if (!s0.on) return;
      const dx = ev.clientX - s0.x0; s0.el.style.transition = '';
      if (ev.type === 'pointerup' && dx < -Math.min(120, s0.w / 3)) { s0.el.style.transform = `translateX(-${s0.w}px)`; setTimeout(() => remove(s0.i), 160); } else { s0.el.style.transform = ''; setTimeout(() => s0.el.parentElement.classList.remove('sw'), 200); } };
    $('ajList').addEventListener('pointerup', swEnd); $('ajList').addEventListener('pointercancel', swEnd);
    $('ajList').addEventListener('keydown', ev => { if ((ev.key === 'Delete' || ev.key === 'Backspace') && ev.target.closest('.aj-r') && !ev.target.matches('input')) { ev.preventDefault(); remove(+ev.target.closest('.aj-r').dataset.aj); } });
    $('ajAdd').onclick = () => { haptic();
      pick = { label: 'Add to this meal', back: () => openAdjust(o, A), onDone: (f, q, u) => { A.items.push({ food: f, unit: u, q0: 0, q, add: true }); openAdjust(o, A); } };
      openSearch(); };
    $('ajReset').onclick = () => { haptic(); A.items = A.items.filter(x => !x.add); A.items.forEach(x => { x.q = x.q0; delete x.gone; }); openAdjust(o, A); };
    $('ajSave').onclick = () => { haptic(); $('ajNew').hidden = false; $('ajSave').hidden = true;
      $('ajName').value = changed() ? `${o.food.name} (changed)` : o.food.name; $('ajName').focus(); $('ajName').select?.(); };
    $('ajSaveGo').onclick = () => {
      const name = $('ajName').value.trim().replace(/\s+/g, ' ');
      if (!name) { toast('Give it a name first.'); return; }
      if (S.meals.some(m => m.name.toLowerCase() === name.toLowerCase())) { toast('You have a meal with that name'); return; }
      const items = live().map(x => ({ food: JSON.parse(JSON.stringify(x.food)), qty: x.q, unit: x.unit })).filter(x => x.qty > 0);
      if (!items.length) { toast('Keep at least one ingredient.'); return; }
      const m = { id: uid(), name, servings: 1, items }, tt = mealTotals(m); m.kcal = Math.round(tt.kcal); m.pro = Math.round(tt.pro);
      S.meals.push(m); touchMeta(); haptic(); A.saved = m;
      $('ajNew').hidden = true; $('ajSaved').hidden = false;
      $('ajSaved').textContent = `Saved to My meals as “${name}”.${mealOf(o.food) && !mealOf(o.food).one ? ` “${o.food.name}” stays as it was.` : ''}`;
      $('ajList').querySelectorAll('input, button').forEach(x => { x.disabled = true; }); $('ajAdd').disabled = true;
      upd(); toast('Saved to My meals');
    };
  }
  if ($('ajDays')) $('ajDays').onclick = ev => { const c = ev.target.closest('[data-ad]'); if (!c) return; haptic(); A.d = c.dataset.ad;
    [...$('ajDays').children].forEach(x => x.setAttribute('aria-pressed', x.dataset.ad === A.d)); if ($('ajDate')) $('ajDate').value = A.d; slotsUpd(); upd(); };
  if ($('ajDate')) $('ajDate').onchange = () => { const v = $('ajDate').value; if (!v) return; A.d = v; [...$('ajDays').children].forEach(x => x.setAttribute('aria-pressed', x.dataset.ad === A.d)); upd(); };
  const slotsUpd = () => { if (!$('aSlot')) return; fixSlot(); const av = avail(A.d);
    [...$('aSlot').children].forEach(c => { c.disabled = !av.includes(c.dataset.s); c.setAttribute('aria-pressed', c.dataset.s === A.slot); }); };
  if ($('aSlot')) { slotsUpd(); $('aSlot').onclick = ev => { const c = ev.target.closest('[data-s]'); if (!c || c.disabled) return; haptic(); A.slot = c.dataset.s;
    [...$('aSlot').children].forEach(x => x.setAttribute('aria-pressed', x.dataset.s === A.slot)); upd(); }; }
  if ($('ajBack')) $('ajBack').onclick = () => { haptic(); o.back(); };
  $('ajGo').onclick = () => {
    if (b && !live().some(x => x.q > 0)) { toast('Keep at least one ingredient.'); return; }
    if (o.dest === 'day' && (!A.d || A.d > t)) { toast("That date hasn't happened yet."); return; }
    if (o.dest === 'day' && daysBetween(A.d, t) > 90) { toast('Pick a date within the last 3 months.'); return; }
    const r = b ? result() : { f: o.food, qty: o.qty, unit: o.unit, same: true };
    r.v = calc(r.f, r.qty, r.unit); r.d = A.d; r.slot = A.slot;
    o.done(r);
  };
}
/* a logged meal copied to another day: exactly as it was, or with the ingredients changed for that copy */
function copyEntryTo(e, r, fromD) {
  const nd = r.d, now = Date.now(), dt = parseIso(nd), at0 = new Date(e.at || now);
  dt.setHours(at0.getHours(), at0.getMinutes(), 0, 0);
  const at = nd === todayIso() ? now : dt.getTime();
  let c;
  if (r.same) { c = JSON.parse(JSON.stringify(e)); Object.assign(c, { id: uid(), at, slot: r.slot }); }
  else { c = { id: uid(), name: r.f.name, kcal: r1(r.v.kcal), pro: r1(r.v.pro), detail: r.detail, at, slot: r.slot, food: r.f, qty: r.qty, unit: r.unit }; setFib(c, r.v.fib); snapMealEntry(c); }
  (S.log[nd] ||= []).push(c); touchDay(nd); closeSheet(); renderTotals(); renderRows(); haptic();
  const name = nd === todayIso() ? 'today' : nd === shift(todayIso(), -1) ? 'yesterday' : shortDate(nd);
  toast(`Copied to ${name}`, { label: 'Undo', fn: () => { S.log[nd] = entriesFor(nd).filter(x => x.id !== c.id); if (!S.log[nd].length) delete S.log[nd]; touchDay(nd); renderTotals(); renderRows(); } });
}
/* a meal put in a day's plan (today or tomorrow), locked like Add food in Plan my day */
function addToPlan(d, s, f, q, u) {
  if (!planStore().plans?.[d]) makePlan(planCtx(d));
  let prev, prevLater;
  planEdit(d, p => { prev = p.items.map(x => ({ ...x })); prevLater = p.later ? [...p.later] : null;
    p.items = p.items.filter(x => x.slot !== s || x.lock);   // what the app suggested for that meal makes way; foods you chose stay
    p.items.forEach(x => { if (x.slot === s) x.lock = true; }); p.items.push({ slot: s, food: f, qty: q, unit: u, oil: null, idea: false, lock: true });
    if (p.later) { p.later = p.later.filter(x => x !== s); if (!p.later.length) delete p.later; } });
  makePlan(planCtx(d)); renderPlanBtn(); openPlan(d === todayIso() ? 'today' : 'tomorrow');
  toast(`Added to ${slotLabel(s).toLowerCase()}, locked`, { label: 'Undo', fn: () => planUndo(d, prev, prevLater) });
}
function openMeals(org) {
  /* v113: Organize (Kan, 10 Nov 2026: "drag and reposition built meals just in case we wanted to reorganize"): the order of S.meals is
     the order everywhere (this list, Plan my day's picker, search), so moving a meal just reorders that list (it syncs with the meals). */
  const many = S.meals.length > 1; org = !!org && many;
  openSheet('My meals', `
    ${org ? '' : draftRow()}
    ${many ? `<div class="ml-h"><span class="ml-n">${org ? 'Drag a meal by its handle' : `${S.meals.length} meals`}</span><button class="pl-btn" id="mOrg" type="button" aria-pressed="${org}">${org ? 'Done' : 'Organize'}</button></div>` : ''}
    <div class="list${org ? ' ml-org' : ''}" id="mealList">${S.meals.length ? S.meals.map((m, i) => `<div class="meal-row" data-mi="${i}">
        <button class="item" data-m="${i}"${org ? ' tabindex="-1"' : ''}><span class="nm">${esc(m.name)}<small>${m.items?.length ? `${m.items.length} ingredient${m.items.length > 1 ? 's' : ''}${m.servings > 1 ? ` · makes ${m.servings}` : ''}${m.cookedG ? ` · weighed ${Math.round(m.cookedG).toLocaleString()} g` : ''}` : 'quick meal'}</small></span>
        <span class="meta">${m.kcal} kcal${(mf => pcfHtml(m.pro, mf.carbServ != null ? { carb: mf.carbServ, fat: mf.fatServ } : null))(mealFood(m))}</span></button>
        ${org ? `<button class="ml-grip" data-grip="${i}" type="button" aria-label="Move ${esc(m.name)}. Use the up and down arrow keys.">${icon('i-grip')}</button>`
          : `<button class="edit" data-edit="${i}" aria-label="Edit ${esc(m.name)}">Edit</button>`}</div>`).join('') : '<p class="empty">No saved meals yet. Build one from the foods you cook with.</p>'}</div>
    ${org ? '<p class="hint" id="mOrgHint">Hold the handle and drag a meal up or down. The new order is saved as you go and shows wherever you pick a meal.</p>'
      : `<p class="hint">Tap a meal, choose how many, and add it.</p>
    <button class="btn" id="newMeal">Build a new meal</button>
    <button class="btn ghost" id="mShared">Add a shared meal</button>`}`);
  if (many) $('mOrg').onclick = () => {
    haptic();
    if (!org) { MORG = S.meals.map(m => m.id); openMeals(true); return; }
    const before = MORG; MORG = null; openMeals();
    if (before && before.join() !== S.meals.map(m => m.id).join()) {
      const back = before.map(id => S.meals.find(m => m.id === id)).filter(Boolean);
      toast('New meal order saved', { label: 'Undo', fn: () => { if (back.length === S.meals.length) { S.meals = back; touchMeta(); if (SH.open && $('sheetTitle').textContent === 'My meals') openMeals(); } } });
    }
  };
  if (org) { mealDrag($('mealList')); return; }
  if ($('mDraft')) $('mDraft').onclick = () => { const x = loadDraft(); if (x) resumeDraft(x.d); };
  if ($('mDraftX')) $('mDraftX').onclick = () => { clearDraft(); haptic(); openMeals(); };
  $('mealList').onclick = e => {
    const ed = e.target.closest('[data-edit]');
    if (ed) { const m = S.meals[+ed.dataset.edit], fresh = () => JSON.parse(JSON.stringify({ ...m, items: m.items || [] }));
      // v53: a change made but not saved (closed without Save meal) used to vanish here: Edit showed the old saved meal
      const x = loadDraft();
      if (x && x.d.id === m.id && x.d.touched) { openMealEditor(x.d);
        toast('Unsaved changes are back', { label: 'Discard', fn: () => { clearDraft(); openMealEditor(fresh()); } }); }
      else openMealEditor(fresh());
      return; }
    const b = e.target.closest('[data-m]'); if (!b) return;
    const m = S.meals[+b.dataset.m], top = sheetBody.scrollTop;
    openAmount(mealFood(m), { qty: 1, unit: 'serving' }, { back: { label: 'Back to My meals', fn: () => { openMeals(); requestAnimationFrame(() => { sheetBody.scrollTop = top; }); } } });
  };
  $('newMeal').onclick = () => openMealEditor({ id: null, name: '', servings: 1, items: [], kcal: '', pro: '' });
  $('mShared').onclick = () => { haptic(); openAddShared(); };   // v133
}
function mealTotals(d) {
  const t = d.items.reduce((a, it) => { const v = calc(it.food, it.qty, it.unit); return { kcal: a.kcal + v.kcal, pro: a.pro + v.pro }; }, { kcal: 0, pro: 0 });
  const n = Math.max(1, +d.servings || 1);
  return { kcal: t.kcal / n, pro: t.pro / n, totalK: t.kcal, totalP: t.pro };
}
/* The meal being built is kept on this phone as it changes. iOS sometimes restarts a home-screen app after the camera
   or the label reader (they use a lot of memory), which used to wipe a half-built meal. Per device, not synced, and not
   part of the saved data. */
const DRAFT_KEY = 'cutlog.mealDraft', DRAFT_RESUME_MS = 15 * 60 * 1000;
const draftWorth = d => !!(d && Array.isArray(d.items) && ((d.name || '').trim() || d.items.length));
/* v48: 'at' only moves on a real change, and a draft is picked up by itself once, only if the builder was still open
   when the app went away. Before, just opening the builder restamped the time, so it popped up on every launch. */
function saveDraft(d, changed = true) { try {
  if (!(draftWorth(d) && d.touched)) return;
  const old = changed ? null : JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
  localStorage.setItem(DRAFT_KEY, JSON.stringify({ d, at: old?.at || Date.now(), open: true, resumed: !!old?.resumed }));
} catch (e) {} }
function markDraft(k, v) { try { const x = JSON.parse(localStorage.getItem(DRAFT_KEY)); if (x) { x[k] = v; localStorage.setItem(DRAFT_KEY, JSON.stringify(x)); } } catch (e) {} }
const autoResume = x => !!(x && x.open && !x.resumed && Date.now() - x.at < DRAFT_RESUME_MS);
function loadDraft() { try { const x = JSON.parse(localStorage.getItem(DRAFT_KEY)); return x && draftWorth(x.d) ? x : null; } catch (e) { return null; } }
function clearDraft() { try { localStorage.removeItem(DRAFT_KEY); } catch (e) {} }
/* v113: drag a meal by its handle (finger or mouse), or move it with the arrow keys. The row follows the finger, the others slide
   out of its way, and the list scrolls when the finger is near the top or bottom of the panel. */
let MORG = null;
function mealMove(from, to) {
  if (from === to || to < 0 || to >= S.meals.length) return false;
  const [m] = S.meals.splice(from, 1); S.meals.splice(to, 0, m); touchMeta(); return true;
}
function mealDrag(list) {
  const rows = () => [...list.querySelectorAll('.meal-row')];
  list.addEventListener('keydown', e => {
    const g = e.target.closest('[data-grip]'); if (!g || !/^Arrow(Up|Down)$/.test(e.key)) return;
    e.preventDefault(); const i = +g.dataset.grip, j = i + (e.key === 'ArrowUp' ? -1 : 1);
    if (!mealMove(i, j)) return; haptic(); openMeals(true);
    const n = $('mealList').querySelector(`[data-grip="${j}"]`); if (n) n.focus();
  });
  list.addEventListener('pointerdown', e => {
    const g = e.target.closest('[data-grip]'); if (!g || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    const from = +g.dataset.grip, rs = rows(), row = rs[from], boxes = rs.map(r => r.getBoundingClientRect());
    const h = boxes[from].height, body = sheetBody, s0 = body.scrollTop;
    let y0 = e.clientY, y = y0, to = from, raf = 0, done = false;
    try { g.setPointerCapture(e.pointerId); } catch (x) {}
    row.classList.add('ml-lift'); list.classList.add('ml-busy'); haptic();
    const place = () => {
      const dy = y - y0 + (body.scrollTop - s0), mid = boxes[from].top + h / 2 + dy;
      let t = from;
      boxes.forEach((b, k) => { if (k < from && mid < b.top + b.height / 2) t = Math.min(t, k); if (k > from && mid > b.top + b.height / 2) t = Math.max(t, k); });
      if (t !== to) { to = t; haptic(); }
      row.style.transform = `translateY(${dy}px)`;
      rs.forEach((r, k) => { if (k === from) return; r.style.transform = k > from && k <= to ? `translateY(${-h}px)` : k < from && k >= to ? `translateY(${h}px)` : ''; });
    };
    const edge = () => {   // scroll the panel while the finger is near its top or bottom edge
      if (done) return; const b = body.getBoundingClientRect(), z = 56;
      const v = y < b.top + z ? -Math.ceil((b.top + z - y) / 6) : y > b.bottom - z ? Math.ceil((y - (b.bottom - z)) / 6) : 0;
      if (v) { body.scrollTop += v; place(); }
      raf = requestAnimationFrame(edge);
    };
    raf = requestAnimationFrame(edge);
    const mv = ev => { if (ev.pointerId !== e.pointerId) return; y = ev.clientY; place(); };
    const up = ev => {
      if (ev.pointerId !== e.pointerId) return;
      done = true; cancelAnimationFrame(raf);
      g.removeEventListener('pointermove', mv); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up);
      const moved = mealMove(from, to); if (moved) haptic();
      const st = body.scrollTop; openMeals(true); sheetBody.scrollTop = st;
      const n = $('mealList').querySelector(`[data-grip="${to}"]`); if (n && ev.pointerType !== 'touch') n.focus({ preventScroll: true });
    };
    g.addEventListener('pointermove', mv); g.addEventListener('pointerup', up); g.addEventListener('pointercancel', up);
  });
}
function draftRow() {
  const x = loadDraft(); if (!x) return '';
  const d = x.d, n = d.items.length, what = [(d.name || '').trim() || 'No name yet', n ? `${n} ingredient${n > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · ');
  return `<div class="draft-row"><button class="food-open" id="mDraft"><span><b>${d.id ? 'Finish editing your meal' : 'Finish your unsaved meal'}</b><small>${esc(what)}</small></span>${icon('i-chev-r')}</button>
    <button class="linkbtn" id="mDraftX">Discard it</button></div>`;
}
/* Back to the meal as it was. If a label photo was in progress for an unknown barcode, go straight back to it. */
function resumeDraft(d, afterRestart) {
  openMealEditor(d);
  if (d.pendingCode) {
    const code = d.pendingCode;
    pick = { label: 'Add to meal', onDone: (f, q, u) => { draft = d; delete d.pendingCode; d.touched = true; d.items.push({ food: f, qty: q, unit: u }); saveDraft(d); openMealEditor(d); } };
    openLabel(code);
    toast(afterRestart ? "Picked up your meal. The label photo didn't finish, so try it again." : 'Back to the label for that barcode');
  } else if (afterRestart) toast('Picked up your meal where you left off');
}
/* Saves the meal being built or edited. Shared by the Save meal button and v53's "Save" on the not-saved-yet message. */
function saveMealFrom(d) {
  const name = (d.name || '').trim(); if (!name) { toast('Give the meal a name.'); return false; }
  let kcal, pro;
  let totalK = null, totalP = null;
  if (d.items.length) { const t2 = mealTotals(d); kcal = Math.round(t2.kcal); pro = Math.round(t2.pro); totalK = t2.totalK; totalP = t2.totalP; }
  else { kcal = Math.round(parseFloat(d.kcal)); pro = Math.round(parseFloat(d.pro) || 0); if (!(kcal >= 0)) { toast('Add ingredients or type the calories.'); return false; } }
  const m = { id: d.id || uid(), name, servings: d.servings || 1, items: d.items, kcal, pro };
  if (d.items.length && d.cookedG) { m.cookedG = d.cookedG; m.totalK = Math.round(totalK); m.totalP = r1(totalP); }
  const i = S.meals.findIndex(x => x.id === m.id);
  if (i >= 0) S.meals[i] = m; else S.meals.push(m);
  d.id = m.id; clearDraft(); touchMeta(); return true;
}
function openMealEditor(d) {
  draft = d; saveDraft(d, false);
  const hasItems = d.items.length > 0, t = mealTotals(d);
  const es = entriesFor(day);
  openSheet(d.id ? 'Edit meal' : 'Build a meal', `
    <label>Meal name<input id="mName" value="${esc(d.name)}" placeholder="e.g. Chicken sweet potato bowl"></label>
    <h3>Ingredients</h3>
    <div class="list" id="ingList">${hasItems ? d.items.map((it, i) => `<div class="meal-row">
        <button class="item" data-ing="${i}"><span class="nm">${esc(it.food.name)}<small>${fmtQty(it.qty)} ${esc(unitWord(it.food, it.unit, it.qty))}</small></span>
        <span class="meta">${(v => `${Math.round(v.kcal)} kcal${pcfHtml(v.pro, itemMac(it))}`)(calc(it.food, it.qty, it.unit))}</span></button>
        <button class="x" data-rm="${i}" aria-label="Remove ${esc(it.food.name)}">${icon('i-x')}</button></div>`).join('') : '<p class="empty">Add what goes into it, like 200 g ground chicken and 2 sweet potatoes.</p>'}</div>
    <button class="btn ghost" id="addIng">+ Add ingredient</button>
    ${es.length && !hasItems ? `<button class="btn ghost" id="fromDay">Use everything logged ${day === todayIso() ? 'today' : 'this day'}</button>` : ''}
    <label>Makes how many servings?<input id="mServ" type="number" inputmode="decimal" min="1" step="1" value="${d.servings || 1}"></label>
    ${hasItems ? `<label>Total cooked weight in grams (optional)<input id="mCooked" type="number" inputmode="numeric" min="1" value="${d.cookedG || ''}" placeholder="e.g. 1400"></label>
    <p class="field-note">Weigh everything once it's cooked, without the pot. Then you can log any amount you dish out by grams or by hand portion.</p>
    <p class="hint" id="mPer"></p>` : ''}
    ${hasItems ? `<div class="result"><div><span class="num" id="mK">${Math.round(t.kcal)}</span><small>kcal / serving</small></div><div class="pro"><span class="num" id="mP">${Math.round(t.pro)}g</span><small>protein / serving</small></div></div>`
      : `<p class="hint">No ingredients? Type the totals for one serving instead.</p>
         <div class="grid2"><label>Calories<input id="mKin" type="number" inputmode="numeric" value="${d.kcal ?? ''}"></label><label>Protein (g)<input id="mPin" type="number" inputmode="numeric" value="${d.pro ?? ''}"></label></div>`}
    <button class="btn" id="mSave">Save meal</button>
    ${d.id ? '<button class="btn ghost" id="mShare">Share this meal</button><button class="btn danger" id="mDelete">Delete meal</button>' : ''}
    <button class="btn ghost" id="mBack">Back to My meals</button>`);
  const keep = () => { d.name = $('mName').value; d.servings = Math.max(1, parseFloat($('mServ').value) || 1); if ($('mKin')) { d.kcal = $('mKin').value; d.pro = $('mPin').value; }
    if ($('mCooked')) d.cookedG = parseFloat($('mCooked').value) > 0 ? parseFloat($('mCooked').value) : null; };
  const per = () => { if (!$('mPer')) return; keep(); const t3 = mealTotals(d);
    $('mPer').textContent = d.cookedG ? `${Math.round(t3.totalK / d.cookedG * 100)} kcal and ${fmtG(t3.totalP / d.cookedG * 100)}g protein per 100 g. One serving is about ${Math.round(d.cookedG / (d.servings || 1))} g.` : ''; };
  const back = () => { saveDraft(d); openMealEditor(d); };   // back to the builder after a change
  /* Undo for a removed or changed ingredient: puts the list back the way it was */
  const undoIng = (msg, prev) => toast(msg, { label: 'Undo', fn: () => {
    d.items = prev; d.touched = true;
    if (draft === d && SH.open && /^(Edit meal|Build a meal)$/.test($('sheetTitle').textContent)) { keep(); back(); }
    else if (loadDraft()) saveDraft(d);
  } });
  const touch = () => { d.touched = true; saveDraft(d); };   // only real changes count as an unsaved meal
  $('mName').oninput = () => { keep(); touch(); };
  if ($('mKin')) $('mKin').oninput = $('mPin').oninput = () => { keep(); touch(); };
  $('mServ').oninput = () => { keep(); touch(); if (hasItems) { const t2 = mealTotals(d); $('mK').textContent = Math.round(t2.kcal); $('mP').textContent = Math.round(t2.pro) + 'g'; } };
  if ($('mCooked')) { $('mCooked').oninput = () => { per(); touch(); }; per(); }
  $('addIng').onclick = () => {
    keep(); delete d.pendingCode; if (d.touched) saveDraft(d);
    pick = { label: 'Add to meal', onDone: (f, q, u) => { draft = d; delete d.pendingCode; d.touched = true; d.items.push({ food: f, qty: q, unit: u }); back(); } };
    openSearch();
  };
  $('ingList').onclick = e => {
    const rm = e.target.closest('[data-rm]');
    if (rm) { keep(); const prev = d.items.slice(), gone = d.items[+rm.dataset.rm]; d.touched = true; d.items.splice(+rm.dataset.rm, 1); back();
      undoIng(`Removed ${gone.food.name}`, prev); return; }
    const b = e.target.closest('[data-ing]'); if (!b) return;
    keep(); const i = +b.dataset.ing, it = d.items[i];
    pick = { label: 'Update ingredient', onDone: (f, q, u) => { draft = d; const prev = d.items.slice(); d.touched = true; d.items[i] = { food: f, qty: q, unit: u }; back();
      if (q !== it.qty || u !== it.unit || f.id !== it.food.id) undoIng(`${f.name}: now ${fmtQty(q)} ${unitWord(f, u, q)}`, prev); } };
    openAmount(it.food, { qty: it.qty, unit: it.unit }, { back: { label: 'Back to the meal', fn: () => { pick = null; draft = d; back(); } } });   // v141
  };
  if ($('fromDay')) $('fromDay').onclick = () => {
    keep();
    es.forEach(e => d.items.push({ food: entryFood(e), qty: e.food ? e.qty : 1, unit: e.food ? e.unit : 'serving' }));
    d.touched = true; back();
  };
  $('mSave').onclick = () => { keep(); if (saveMealFrom(d)) { openMeals(); toast('Meal saved'); } };
  /* v133: share the meal as it is on screen (a picture, the recipe as text, or a Cut Log link) */
  if ($('mShare')) $('mShare').onclick = () => { haptic(); keep(); openShareMeal(d, { label: 'Back to the meal', fn: () => openMealEditor(d) }); };
  /* v123: back to the list (Kan, 20 Nov: "We need a back to edit meal button"). Like closing: an unsaved change is kept (My meals
     shows "Finish editing your meal", Edit brings it back) and the message offers Save. */
  $('mBack').onclick = () => {
    haptic(); keep(); markDraft('open', false);
    const unsaved = d.touched && loadDraft() ? d : null;
    draft = null; pick = null; openMeals();
    if (unsaved) toast(unsaved.id ? 'Meal changes not saved yet' : 'New meal not saved yet',
      { label: 'Save', fn: () => { if (saveMealFrom(unsaved)) { toast('Meal saved'); if (SH.open && $('sheetTitle').textContent === 'My meals') openMeals(); } } }, { wait: true });
  };
  if ($('mDelete')) $('mDelete').onclick = () => {
    const i = S.meals.findIndex(x => x.id === d.id); if (i < 0) return;
    const [gone] = S.meals.splice(i, 1); clearDraft(); touchMeta(); openMeals();
    toast(`Deleted ${gone.name}`, { label: 'Undo', fn: () => { S.meals.splice(i, 0, gone); touchMeta(); if (SH.open && $('sheetTitle').textContent === 'My meals') openMeals(); } });
  };
}

/* =================== v133: SHARE A MEAL ===================
   Kan, 2 Dec 2026: "a feature where we can share our planned meals or our created meals… basically sharing recipes to other people
   using the app or even to social media", then "for the recipe text we can also make it an image too… so we can choose image or text
   and the link should only open to anyone that has cutlog".
   From a saved meal (Edit meal → Share this meal) or any built meal's ⓘ (Today, Plan my day): a picture card (1080 x 1350, drawn on a
   canvas like the recap, in one of its three palettes), the recipe as text, or a Cut Log link. (v136: signed in, the link is short; see SHORT LINKS below.) Long links: the whole recipe
   travels inside the link, after the # (which browsers never send to a server), as base64url JSON: {v:1, n name, s servings, g cooked
   weight?, k/p (a meal typed in without ingredients), i: [{b built-in id | c chain id | h home idea id | f the food's numbers, q, u}]}.
   Opening the link opens Cut Log, never a web page with the recipe: someone set up sees the meal and Add to My meals; someone who isn't
   (or a phone whose link opened in Safari instead of the home-screen app) is told how to add it, and the meal waits until setup is done
   (localStorage cutlog.sharedIn, this browser only). Everything read from a link is checked and rebuilt from a fixed list of fields.
   An added meal is an ordinary saved meal (same as one built by hand), so it logs, plans, syncs and shows its ⓘ like any other. */
const SHM_KEYS_S = { name: 80, brand: 40, servingLabel: 40, pieceLabel: 20 };
const SHM_KEYS_N = { kcal100: 900, pro100: 100, fib100: 100, carb100: 100, fat100: 100, kcalServ: 5000, proServ: 500, fibServ: 200, carbServ: 1000, fatServ: 500,
  servingG: 5000, servingMl: 5000, dens: 3, piece: 5000, cup: 1000, dchk: 9e12, canMl: 5000, canG: 5000 };
const SHM_MAX = 40, SHM_PENDING = 'cutlog.sharedIn';
const SHM = { m: null, back: null, file: null, tok: 0, short: null, stok: 0 };
/* one ingredient for the link: built-ins, chain items and home ideas by id (everyone has them), anything else by its numbers */
function shmRef(f) {
  if (!f) return null;
  if (f.source === 'built-in') { const b = BUILTIN_FOODS.find(x => x.id === f.id && x.name === f.name); if (b) return { b: b.id }; }
  if (f.source === 'chain' && CHAIN_FOODS.some(x => x.id === f.id)) return { c: f.id };
  if (f.source === 'idea' && ideaFoods().some(x => x.id === f.id)) return { h: f.id };
  const src = f.source === 'meal' ? (mealOf(f) ? mealFood(mealOf(f)) : f) : freshFood(f), o = {};
  [...Object.keys(SHM_KEYS_S), ...Object.keys(SHM_KEYS_N), 'barcode', 'state', 'liquid', 'cook', 'densEst', 'canEst', 'nutri', 'alg', 'dok'].forEach(k => { const v = src[k]; if (v != null && v !== '') o[k] = v; });
  if (src.cookOf) { o.state = 'cooked'; delete o.barcode; }
  if (f.source === 'meal' || f.source === 'entry') delete o.barcode;
  return o.name && (o.kcal100 != null || o.kcalServ != null) ? { f: o } : null;
}
function shmEncode(o) {
  const b = new TextEncoder().encode(JSON.stringify(o)); let s = ''; b.forEach(x => { s += String.fromCharCode(x); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function shmCode(m) {
  const items = (m.items || []).filter(it => it.food).slice(0, SHM_MAX).map(it => { const r = shmRef(it.food); return r && { ...r, q: +(+it.qty).toFixed(3), u: it.unit }; }).filter(Boolean);
  const o = { v: 1, n: String(m.name || '').slice(0, 60), s: Math.max(1, m.servings || 1), i: items };
  if (items.length && m.cookedG > 0) o.g = Math.round(m.cookedG);
  if (!items.length) { o.k = Math.round(m.kcal || 0); o.p = Math.round(m.pro || 0); }
  return shmEncode(o);
}
const shmLink = m => location.origin + location.pathname + '#meal-' + shmCode(m);   // v135: no '=' (Messages cut links off at it)
const SHM_RE = /meal(?:=|-|%3D)([A-Za-z0-9_-]{8,12000})/i;   // v135: new links (meal-), v133 links (meal=), and an = turned into %3D
/* v136: SHORT LINKS. Kan, 3 Dec: a link sent to his girlfriend arrived cut off at "#meal" (Messages keeps only the start of a very long
   link on the other person's phone). Signed in, the recipe is saved in Cut Log's cloud under shared/{id} (only invited people can save or
   open one; nobody can change one; only who shared it can delete it), and the link carries just that id: …/cutlog/#m-K7pQ2xW9aB3c.
   Not signed in, or the cloud can't be reached: the long link as before. */
const SHM_SHORT_RE = /(?:^|[#\s\/=])m-([A-Za-z0-9]{12})(?![A-Za-z0-9_-])/;
const shmShortId = t => { const s = String(t || ''); if (SHM_RE.test(s)) return null; const m = s.match(SHM_SHORT_RE); return m ? m[1] : null; };
const shmShortLink = id => location.origin + location.pathname + '#m-' + id;
const shmCloud = () => (Sync.ready && Sync.user && Sync.db && Sync.state !== 'denied' ? Sync.db.collection('shared') : null);
async function shmId(code) {   // the same recipe always gets the same id (sharing it twice makes one copy)
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code))), A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let id = ''; for (let i = 0; i < 12; i++) id += A[h[i] % 62]; return id;
}
const shmTimeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), ms))]);
async function shmShort(m, code0) {   // v148: code0 = a food's code (the same cloud doc, the same rule)
  const col = shmCloud(); if (!col) return null;
  try {
    const code = code0 || shmCode(m), id = await shmId(code), ref = col.doc(id);
    const snap = await shmTimeout(ref.get(), 8000);
    if (!snap.exists) await shmTimeout(ref.set({ by: Sync.user.uid, at: Date.now(), code }), 8000);
    return shmShortLink(id);
  } catch (e) { return null; }   // rules not published yet, offline, not invited: the long link still works
}
/* a short link's recipe: {m} or {err: 'signin' | 'denied' | 'gone' | 'net'} */
async function shmFetch(id) {
  for (let i = 0; i < 40 && !(Sync.user && Sync.ready) && Sync.state !== 'signedout' && Sync.state !== 'local' && Sync.state !== 'offline'; i++) await new Promise(r => setTimeout(r, 250));
  const col = shmCloud();
  if (!col) return { err: Sync.state === 'denied' ? 'denied' : Sync.user || ['offline', 'error'].includes(Sync.state) ? 'net' : 'signin' };
  try {
    const snap = await shmTimeout(col.doc(id).get(), 10000);
    if (!snap.exists) return { err: 'gone' };
    const code = String(snap.data()?.code || ''), food = shfParse('food-' + code);   // v148: a shared food or a meal
    if (food) return { food };
    const m = shmParse('meal-' + code);
    return m ? { m } : { err: 'gone' };
  } catch (e) { return { err: e?.code === 'permission-denied' ? 'denied' : 'net' }; }
}
const SHM_ERR = { signin: 'Sign in to Cut Log (You → Account and sync) to open this shared meal.', denied: 'This shared meal can only be opened by people on the Cut Log invite list.',
  gone: 'That meal link didn’t work. Ask for a new one.', net: 'Couldn’t reach Cut Log’s cloud to open this meal. Check your connection and try again.' };
/* reading a link: every value is checked, and foods are rebuilt from the fields above only */
const shmNum = (x, max) => { const n = typeof x === 'number' ? x : NaN; return isFinite(n) && n >= 0 && n <= max ? n : null; };
const shmStr = (x, n) => typeof x === 'string' ? x.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n) : '';
function shmFood(x) {
  const f = { source: 'label' };
  Object.entries(SHM_KEYS_S).forEach(([k, n]) => { const v = shmStr(x[k], n); if (v) f[k] = v; });
  Object.entries(SHM_KEYS_N).forEach(([k, n]) => { const v = shmNum(x[k], n); if (v != null) f[k] = v; });
  if (!f.name || (f.kcal100 == null && f.kcalServ == null)) return null;
  if (typeof x.barcode === 'string' && /^\d{6,14}$/.test(x.barcode)) f.barcode = x.barcode;
  if (['raw', 'dry', 'cooked'].includes(x.state)) f.state = x.state;
  ['liquid', 'cook', 'densEst', 'canEst'].forEach(k => { if (x[k] === true) f[k] = true; });
  if (!(f.canMl > 0 && f.canG > 0 && f.canG <= f.canMl * 1.1)) { delete f.canMl; delete f.canG; delete f.canEst; }   // v149: a can needs both, and sensible
  if (typeof x.nutri === 'string' && /^[a-e]?$/.test(x.nutri)) f.nutri = x.nutri;
  ['alg', 'dok'].forEach(k => { if (Array.isArray(x[k])) { const a = x[k].filter(t => typeof t === 'string' && /^[a-z]{2,20}\??$/.test(t)).slice(0, 20); if (a.length) f[k] = a; } });
  f.id = f.barcode ? 'p' + f.barcode : 'sh' + uid();
  return f;
}
function shmParse(text) {
  const mm = String(text || '').match(SHM_RE); if (!mm) return null;
  let o;
  try { const b = atob(mm[1].replace(/-/g, '+').replace(/_/g, '/')); o = JSON.parse(new TextDecoder().decode(Uint8Array.from(b, c => c.charCodeAt(0)))); } catch (e) { return null; }
  if (!o || typeof o !== 'object' || o.v !== 1) return null;
  const name = shmStr(o.n, 60); if (!name) return null;
  const raw = Array.isArray(o.i) ? o.i.slice(0, SHM_MAX) : [], items = [];
  raw.forEach(x => {
    if (!x || typeof x !== 'object') return;
    let f = null;
    if (typeof x.b === 'string') f = BUILTIN_FOODS.find(y => y.id === x.b);
    else if (typeof x.c === 'string') f = CHAIN_FOODS.find(y => y.id === x.c);
    else if (typeof x.h === 'string') f = ideaFoods().find(y => y.id === x.h);
    else if (x.f && typeof x.f === 'object') f = shmFood(x.f);
    const q = shmNum(x.q, 1e5);
    if (!f || !(q > 0) || typeof x.u !== 'string' || !unitsFor(f).some(u => u.key === x.u)) return;
    items.push({ food: JSON.parse(JSON.stringify(f)), qty: q, unit: x.u });
  });
  const sv = typeof o.s === 'number' && isFinite(o.s) ? o.s : 1, m = { name, servings: Math.min(100, Math.max(1, Math.round(sv))), items, skipped: raw.length - items.length };
  if (items.length) {
    const g = shmNum(o.g, 1e5); if (g > 0) m.cookedG = g;
    const t = mealTotals(m); m.kcal = Math.round(t.kcal); m.pro = Math.round(t.pro);
    if (m.cookedG) { m.totalK = Math.round(t.totalK); m.totalP = r1(t.totalP); }
  } else {
    if (raw.length) return null;   // every ingredient was unreadable
    const k = shmNum(o.k, 2e4); if (k == null) return null;
    m.kcal = Math.round(k); m.pro = Math.round(shmNum(o.p, 2e3) || 0);
  }
  return m;
}
/* the meal as it should travel: a saved meal, a one-time meal, or the meal being edited (what's on screen) */
function shmFrom(d) {
  const items = (d.items || []).filter(it => it.food), m = { name: (d.name || '').trim() || 'My meal', servings: Math.max(1, +d.servings || 1), items };
  if (items.length) { const t = mealTotals(m); m.kcal = Math.round(t.kcal); m.pro = Math.round(t.pro); if (d.cookedG > 0) m.cookedG = d.cookedG; }
  else { m.kcal = Math.round(+d.kcal || 0); m.pro = Math.round(+d.pro || 0); }
  return m;
}
const shmAmt = it => `${fmtQty(it.qty)} ${unitWord(it.food, it.unit, it.qty)}`;
function shmMac(m) { const f = mealFood(m); return f.carbServ != null ? { c: f.carbServ, f: f.fatServ } : null; }
function shmSub(m) {
  const n = m.servings; return [`Makes ${n} serving${n === 1 ? '' : 's'}`, m.cookedG ? `${kc(m.cookedG)} g cooked` : ''].filter(Boolean).join(' · ');
}
function shmText(m) {
  const mc = shmMac(m), L = [m.name, shmSub(m), `Per serving: ${kc(m.kcal)} kcal · ${m.pro} g protein${mc ? ` · ${fmtG(mc.c)} g carbs · ${fmtG(mc.f)} g fat` : ''}`];
  if (m.items.length) L.push('', m.servings > 1 ? 'Ingredients (whole recipe):' : 'Ingredients:', ...m.items.map(it => `• ${it.food.name}: ${shmAmt(it)}`));
  L.push('', 'Shared from Cut Log'); return L.join('\n');
}
/* ---- the picture: 1080 x 1350 (fits Messages, WhatsApp and an Instagram post), the recap's palettes and fonts ---- */
const SHM_W = 1080, SHM_H = 1350;
const shmPalKey = () => { let k = ''; try { k = localStorage.getItem('cutlog.sharePal') || ''; } catch (e) {} return RC_PAL[k] ? k : 'aurora'; };
function shmFit(ctx, t, w) { t = String(t); if (ctx.measureText(t).width <= w) return t; while (t.length > 1 && ctx.measureText(t + '…').width > w) t = t.slice(0, -1); return t.trimEnd() + '…'; }
function shmWrap(ctx, t, w, max) {
  const words = String(t).split(' '), lines = []; let cur = '';
  words.forEach(x => { const nx = cur ? cur + ' ' + x : x; if (ctx.measureText(nx).width <= w || !cur) cur = nx; else { lines.push(cur); cur = x; } });
  if (cur) lines.push(cur);
  if (lines.length > max) { const keep = lines.slice(0, max); keep[max - 1] = shmFit(ctx, lines.slice(max - 1).join(' '), w); return keep; }
  return lines.map(l => shmFit(ctx, l, w));
}
function shmPaint(cv, m, pal) {
  cv.width = SHM_W; cv.height = SHM_H; const c = cv.getContext('2d'), X = 84, W = SHM_W - X * 2;
  c.fillStyle = pal.base; c.fillRect(0, 0, SHM_W, SHM_H);
  pal.blobs.forEach(([col, x, y]) => { const g = c.createRadialGradient(x * SHM_W, y * SHM_H, 0, x * SHM_W, y * SHM_H, SHM_W * 0.8); g.addColorStop(0, col); g.addColorStop(1, col + '00'); c.fillStyle = g; c.fillRect(0, 0, SHM_W, SHM_H); });
  const s = c.createLinearGradient(0, 0, 0, SHM_H); s.addColorStop(0, 'rgba(6,7,24,.30)'); s.addColorStop(.5, 'rgba(6,7,24,.45)'); s.addColorStop(1, 'rgba(6,7,24,.62)'); c.fillStyle = s; c.fillRect(0, 0, SHM_W, SHM_H);
  const grad = (y0, y1) => { const g = c.createLinearGradient(X, y0, X + W, y1); g.addColorStop(0, pal.num[0]); g.addColorStop(1, pal.num[1]); return g; };
  const said = [];
  c.textBaseline = 'alphabetic'; c.textAlign = 'left';
  c.font = `700 30px ${RCF.b}`; c.fillStyle = pal.soft; c.letterSpacing = '6px'; c.fillText('CUT LOG · RECIPE', X, 118); c.letterSpacing = '0px';
  c.font = `800 92px ${RCF.d}`; const nl = shmWrap(c, m.name, W, 2); c.fillStyle = grad(150, 330);
  nl.forEach((l, i) => c.fillText(l, X, 222 + i * 92)); said.push(m.name);
  let y = 222 + (nl.length - 1) * 92 + 62;
  c.font = `500 36px ${RCF.b}`; c.fillStyle = pal.soft; c.fillText(shmFit(c, shmSub(m), W), X, y); said.push(shmSub(m));
  y += 42;
  const tw = (W - 24) / 2, th = 178;
  [[kc(m.kcal), 'kcal a serving'], [`${m.pro}g`, 'protein a serving']].forEach(([v, k], i) => {
    const tx = X + i * (tw + 24);
    c.fillStyle = 'rgba(255,255,255,.09)'; c.beginPath(); c.roundRect ? c.roundRect(tx, y, tw, th, 28) : c.rect(tx, y, tw, th); c.fill();
    c.font = `800 100px ${RCF.d}`; c.fillStyle = grad(y, y + th); c.fillText(v, tx + 32, y + 108);
    c.font = `500 32px ${RCF.b}`; c.fillStyle = pal.soft; c.fillText(k, tx + 32, y + 152); said.push(`${v} ${k}`);
  });
  y += th + 54;
  const mc = shmMac(m);
  if (mc) { const t = `${fmtG(mc.c)} g carbs · ${fmtG(mc.f)} g fat a serving`; c.font = `500 34px ${RCF.b}`; c.fillStyle = pal.ink; c.fillText(t, X, y); said.push(t); y += 66; }
  if (m.items.length) {
    c.font = `700 28px ${RCF.b}`; c.fillStyle = pal.soft; c.letterSpacing = '5px'; c.fillText(m.servings > 1 ? 'INGREDIENTS · WHOLE RECIPE' : 'INGREDIENTS', X, y); c.letterSpacing = '0px'; y += 22;
    const big = m.items.length <= 6, rowH = big ? 78 : 64, room = Math.floor((SHM_H - 110 - y) / rowH), show = m.items.length > room ? room - 1 : m.items.length;
    m.items.slice(0, show).forEach((it, i) => {
      const ry = y + i * rowH; c.fillStyle = 'rgba(255,255,255,.12)'; c.fillRect(X, ry + 6, W, 2);
      c.font = `500 ${big ? 40 : 36}px ${RCF.b}`; const a = shmAmt(it), aw = Math.min(c.measureText(a).width, W * 0.42);
      const by = ry + (big ? 60 : 52);
      c.fillStyle = pal.ink; c.textAlign = 'left'; c.fillText(shmFit(c, it.food.name, W - aw - 28), X, by);
      c.fillStyle = pal.soft; c.textAlign = 'right'; c.fillText(shmFit(c, a, W * 0.42), X + W, by); c.textAlign = 'left';
      said.push(`${it.food.name}, ${a}`);
    });
    if (show < m.items.length) { c.font = `600 34px ${RCF.b}`; c.fillStyle = pal.soft; const t = `+ ${m.items.length - show} more`; c.fillText(t, X, y + show * rowH + 52); said.push(t); }
  }
  c.font = `600 28px ${RCF.b}`; c.fillStyle = pal.soft; c.fillText('Made with Cut Log', X, SHM_H - 64);
  cv.setAttribute('aria-label', said.join('. '));
}
async function shmPrepare(tok) {
  const cv = document.createElement('canvas'); (SHM.kind === 'food' ? shfPaint : shmPaint)(cv, SHM.m, RC_PAL[shmPalKey()]);   // v148: a food's card
  const blob = await new Promise(r => cv.toBlob(r, 'image/png')); if (tok !== SHM.tok || !blob) return;
  const slug = SHM.m.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'meal';
  SHM.file = new File([blob], `cut-log-${slug}.png`, { type: 'image/png' });
}
function shmDraw() {
  const tok = ++SHM.tok; SHM.file = null;
  const paint = () => { if (tok === SHM.tok && $('smCanvas')) (SHM.kind === 'food' ? shfPaint : shmPaint)($('smCanvas'), SHM.m, RC_PAL[shmPalKey()]); };
  paint(); rcFonts().then(() => { paint(); shmPrepare(tok); });
}
async function shmCopy(text, ok) {
  try { await navigator.clipboard.writeText(text); toast(ok); return true; } catch (e) { toast('Couldn’t copy. Try again.'); return false; }
}
/* the panel: Share this meal */
function openShareMeal(d, back) {
  SHM.m = shmFrom(d); SHM.back = back || null; SHM.kind = 'meal';
  const pk = shmPalKey();
  openSheet('Share this meal', `
    <div class="sm-card" id="smCard"><canvas id="smCanvas" role="img"></canvas></div>
    <div class="rc-pals" id="smPals" role="group" aria-label="Colours">${Object.entries(RC_PAL).map(([k, x]) => `<button type="button" class="rc-pal" data-sp="${k}" aria-pressed="${k === pk}" style="background:${x.blobs.slice(0, 3).map((b, i) => `radial-gradient(70% 70% at ${[20, 85, 40][i]}% ${[20, 30, 90][i]}%, ${b[0]} 0%, transparent 75%)`).join(', ')}, ${x.base}"><span>${esc(x.name)}</span></button>`).join('')}</div>
    <button class="btn" id="smPic">Share as a picture</button>
    <button class="btn ghost" id="smText">Share as text</button>
    <button class="btn ghost" id="smLink">Send a Cut Log link</button>
    <p class="hint" id="smHint">The picture and the text work anywhere: Messages, WhatsApp, Instagram. The link only opens in Cut Log, where whoever gets it can add the meal to their own My meals. ${shmCloud() ? 'The recipe is saved with your Cut Log account, so the link stays short and works in any app.' : 'Sign in to Cut Log for a short link that works in any app.'}</p>
    ${back ? `<button class="btn ghost" id="smBack">${esc(back.label)}</button>` : ''}`);
  shmDraw();
  const stok = ++SHM.stok; SHM.short = null; SHM.shortP = null;
  if (shmCloud()) {   // v137: the button waits for the short link (Kan's phone took over 1.2 s, so v136 sent the long one)
    const lb = $('smLink'); lb.disabled = true; lb.textContent = 'Making a short link…';
    SHM.shortP = shmShort(SHM.m).then(u => {
      if (stok !== SHM.stok) return u; SHM.short = u;
      if ($('smLink')) { $('smLink').disabled = false; $('smLink').textContent = 'Send a Cut Log link'; }
      if (!u && $('smHint')) $('smHint').textContent = 'The picture and the text work anywhere. Cut Log couldn’t make a short link right now (check your connection), so this link is long and Messages may cut it off. Try again in a moment.';
      return u; });
  }

  sheetBody.onclick = async e => {
    const p = e.target.closest('[data-sp]');
    if (p) { try { localStorage.setItem('cutlog.sharePal', p.dataset.sp); } catch (x) {} haptic(); sheetBody.querySelectorAll('[data-sp]').forEach(b => b.setAttribute('aria-pressed', b === p)); shmDraw(); return; }
    if (e.target.closest('#smBack')) { haptic(); back.fn(); return; }
    if (e.target.closest('#smPic')) {
      haptic();
      if (!SHM.file) { for (let i = 0; i < 40 && !SHM.file; i++) await new Promise(r => setTimeout(r, 100)); }
      const f = SHM.file; if (!f) return;
      if (navigator.canShare && navigator.share && navigator.canShare({ files: [f] })) {
        try { await navigator.share({ files: [f] }); } catch (x) { if (x && x.name !== 'AbortError') toast('Sharing didn’t work. Try again.'); }
        return;
      }
      const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast('Saved the picture'); return;
    }
    if (e.target.closest('#smText')) {
      haptic(); const t = shmText(SHM.m);
      if (navigator.share) { try { await navigator.share({ text: t }); } catch (x) { if (x && x.name !== 'AbortError') shmCopy(t, 'Recipe copied'); } return; }
      shmCopy(t, 'Recipe copied'); return;
    }
    if (e.target.closest('#smLink')) {
      haptic();
      const url = SHM.short || shmLink(SHM.m), t = `${SHM.m.name}: a meal from Cut Log. Open the link in Cut Log to add it to your meals.`;
      if (navigator.share) { try { await navigator.share({ title: SHM.m.name, text: t, url }); } catch (x) { if (x && x.name !== 'AbortError') shmCopy(url, 'Link copied'); } return; }
      shmCopy(url, 'Link copied'); return;
    }
  };
}
/* ---- receiving ---- */
const shmSame = (a, b) => a.name === b.name && Math.max(1, a.servings || 1) === b.servings && JSON.stringify((a.items || []).map(it => [it.food?.name, +it.qty, it.unit])) === JSON.stringify(b.items.map(it => [it.food.name, +it.qty, it.unit]))
  && (a.items?.length ? true : a.kcal === b.kcal && a.pro === b.pro);
const shmStandalone = () => !!(navigator.standalone || matchMedia?.('(display-mode: standalone)').matches);
function shmPending(code) { try { if (code) localStorage.setItem(SHM_PENDING, code); else localStorage.removeItem(SHM_PENDING); } catch (e) {} }
function shmPendingCode() { try { return localStorage.getItem(SHM_PENDING) || ''; } catch (e) { return ''; } }
function shmInbound(code) {
  if (SHF_RE.test(code)) return shfInbound(code);   // v148: a shared food
  const sid = shmShortId(code);
  if (sid) {   // v136: a short link needs this Cut Log to be set up and signed in to fetch the recipe
    if (!S.onboarded) { shmPending(code); openShareWelcome(null, code); return true; }
    shmPending(null); toast('Opening the shared meal…');
    shmFetch(sid).then(r => { hideToast(); if (r.food) openSharedFood(r.food); else if (r.m) openSharedMeal(r.m); else { if (r.err === 'net') shmPending(code); toast(SHM_ERR[r.err]); } });
    return true;
  }
  const m = shmParse(code);
  if (!m) { shmPending(null); toast('That meal link didn’t work. Ask for a new one.'); return false; }
  if (!S.onboarded) { shmPending(code); openShareWelcome(m, code); return true; }
  shmPending(null); openSharedMeal(m); return true;
}
/* someone who isn't set up here (or a link that opened in Safari instead of the home-screen app): the meal's name only */
function openShareWelcome(m, code) {
  const fd = !shmShortId(code) && SHF_RE.test(code);   // v148: a shared food (long link)
  const sid = shmShortId(code), link = sid ? shmShortLink(sid) : fd ? location.origin + location.pathname + '#food-' + String(code).match(SHF_RE)[1] : location.origin + location.pathname + '#meal-' + (String(code).match(SHM_RE) || [, ''])[1];
  openSheet(fd ? 'A shared food' : 'A shared meal', `
    <div class="food-head" id="swHead"><strong>${m ? esc(m.name) : 'A meal from Cut Log'}</strong><span>${m ? `A ${fd ? 'food' : 'meal'} shared with you from Cut Log` : 'Shared with you from someone\'s Cut Log'}</span></div>
    ${shmStandalone() ? '' : `<p class="hint" id="swApp">Already use Cut Log from your home screen? Links open in your browser instead, so copy this one, open Cut Log, and go to <b>${fd ? 'You → Saved foods → Add a shared food' : 'My meals → Add a shared meal'}</b>.</p>
    <button class="btn" id="swCopy">Copy the link</button>`}
    <p class="hint" id="swNew">New to Cut Log? Set it up here (it's free). The ${fd ? 'food' : 'meal'} will be ready to add when you're done.</p>
    <button class="btn${shmStandalone() ? '' : ' ghost'}" id="swSetup">Set up Cut Log</button>`);
  if ($('swCopy')) $('swCopy').onclick = () => { haptic(); shmCopy(link, 'Link copied'); };
  $('swSetup').onclick = () => { haptic(); closeSheet(); };
}
function openSharedMeal(m) {
  const have = S.meals.find(x => shmSame(x, m)), mc = shmMac(m), warn = m.items.some(it => clashes(it.food));
  openSheet('Shared meal', `
    <div class="food-head" id="smHead"><strong>${esc(m.name)}</strong><span>${esc(shmSub(m))}</span></div>
    <p class="hint" id="smFrom">Shared with you from Cut Log. Add it to My meals to log it, plan it or change it.</p>
    ${m.items.length ? `<h3 id="smIngH">${m.servings > 1 ? 'Ingredients · whole recipe' : 'Ingredients'}</h3><div class="mi-list" id="smList">${m.items.map(it => { const v = calc(it.food, it.qty, it.unit);
      return `<div class="mi-r"><span class="n">${esc(it.food.name)}<small>${esc(shmAmt(it))}</small>${avBadge(it.food)}</span><span class="c">${Math.round(v.kcal)}<small>kcal</small></span><span class="pill">${fmtG(v.pro)}g</span></div>`; }).join('')}</div>` : ''}
    <div class="mi-tot" id="smTot"><span class="n">Per serving<small>${mc ? `${fmtG(mc.c)}g carbs · ${fmtG(mc.f)}g fat` : m.items.length ? 'Carbs and fat aren\'t known for every ingredient' : 'Typed in without ingredients'}</small></span><span class="c">${kc(m.kcal)}<small>kcal</small></span><span class="pill">${m.pro}g</span></div>
    ${warn ? '<p class="gwarn av-w" id="smAvoid">⚠ Something in this meal is on your list of foods you avoid. It\'s marked above.</p>' : ''}
    ${m.skipped ? `<p class="gwarn" id="smSkip">${m.skipped} ingredient${m.skipped === 1 ? '' : 's'} couldn't be read and ${m.skipped === 1 ? 'was' : 'were'} left out.</p>` : ''}
    ${have ? `<p class="hint" id="smHave">You already have this meal in My meals.</p><button class="btn" id="smOpen">Open My meals</button>` : '<button class="btn" id="smAdd">Add to My meals</button>'}
    <button class="btn ghost" id="smNo">${have ? 'Close' : 'Not now'}</button>`);
  $('smNo').onclick = () => { haptic(); closeSheet(); };
  if ($('smOpen')) $('smOpen').onclick = () => { haptic(); openMeals(); };
  if ($('smAdd')) $('smAdd').onclick = () => {
    const taken = S.meals.some(x => x.name === m.name), meal = { id: uid(), name: taken ? `${m.name} (shared)` : m.name, servings: m.servings, items: m.items, kcal: m.kcal, pro: m.pro };
    if (m.cookedG) { meal.cookedG = m.cookedG; meal.totalK = m.totalK; meal.totalP = m.totalP; }
    S.meals.push(meal); touchMeta(); haptic(); openMeals();
    toast('Added to My meals', { label: 'Undo', fn: () => { S.meals = S.meals.filter(x => x !== meal); touchMeta(); if (SH.open && $('sheetTitle').textContent === 'My meals') openMeals(); } });
  };
}
/* My meals → Add a shared meal: paste a link (for a link that opened in the browser instead of the home-screen app) */
function openAddShared(food) {   // v148: food = from Saved foods (either kind of link works in both)
  openSheet(food ? 'Add a shared food' : 'Add a shared meal', `
    <p class="hint" id="asWhat">${food ? 'Got a Cut Log food link? Paste it here to see the food and add it to your Saved foods.' : 'Got a Cut Log meal link? Paste it here to see the meal and add it to My meals.'}</p>
    <label>${food ? 'Food link' : 'Meal link'}<input id="asIn" type="url" inputmode="url" autocomplete="off" placeholder="Paste the link"></label>
    ${navigator.clipboard?.readText ? '<button class="btn ghost" id="asPaste">Paste from clipboard</button>' : ''}
    <p class="gwarn" id="asErr" hidden>That doesn't look like a Cut Log ${food ? 'food' : 'meal'} link.</p>
    <button class="btn" id="asGo">${food ? 'Show the food' : 'Show the meal'}</button>
    <button class="btn ghost" id="asBack">${food ? (S.foods.length ? 'Back to saved foods' : 'Close') : 'Back to My meals'}</button>`);
  const go = async v => {
    const sid = shmShortId(v);
    if (sid) { haptic(); $('asGo').disabled = true; const r = await shmFetch(sid); if ($('asGo')) $('asGo').disabled = false; if (r.food) openSharedFood(r.food); else if (r.m) openSharedMeal(r.m); else if ($('asErr')) { $('asErr').textContent = SHM_ERR[r.err]; $('asErr').hidden = false; } return; }
    const sf = shfParse(v); if (sf) { haptic(); openSharedFood(sf); return; }   // v148: a food link pasted here works too
    const m = shmParse(v); if (!m) { $('asErr').textContent = /#meal\s*$/.test(String(v).trim()) ? 'That link was cut off before the meal part. Ask for the meal to be shared again.' : `That doesn't look like a Cut Log ${food ? 'food' : 'meal'} link.`; $('asErr').hidden = false; return; } haptic(); openSharedMeal(m); };
  $('asIn').oninput = () => { $('asErr').hidden = true; };
  $('asGo').onclick = () => go($('asIn').value);
  if ($('asPaste')) $('asPaste').onclick = async () => { haptic(); let t = ''; try { t = await navigator.clipboard.readText(); } catch (e) {} if (t) { $('asIn').value = t; go(t); } else toast('Nothing to paste'); };
  $('asBack').onclick = () => { haptic(); if (!food) openMeals(); else if (S.foods.length) openSavedFoods(); else closeSheet(); };
}
/* =================== v148: SHARE A FOOD ===================
   Kan, 13 Dec 2026, 11:26 pm: "Make a feature where we can also share ingredients and not just meals", then "Built as a second copy.
   Can be both ingredient list option and shared from saved food". One of your own foods (a scanned pack, a label you typed in) can be
   sent on its own, from Saved foods (the food's page) or from a meal's ⓘ list (the share button next to an ingredient). The same three
   ways as a meal: a picture card, text, or a Cut Log link (#food-<code>, or the same short #m-<id> link when signed in: the cloud doc
   holds the code, and {t:'f'} inside it says it's a food). Built-in, restaurant and home-idea foods aren't shared: everyone has them.
   A cooked pack shares the pack itself (the person gets the Raw / Cooked switch). Opening one shows the food and Add to Saved foods. If
   they already have a food with that name or barcode and different numbers, it's added as a second copy, "Name (shared)", after theirs,
   so their own food (and what a barcode scan finds) stays as it is. Same rules as meals: every value is checked (shmFood). */
const SHF_RE = /food(?:=|-|%3D)([A-Za-z0-9_-]{8,12000})/i;
const shfBase = f => { const g = freshFood(f); return g?.cookOf ? S.foods.find(x => x.id === g.cookOf) || PKG_SEEN.get(g.cookOf) || null : g; };
function shfOk(f) { const g = shfBase(f); return !!(g && !NOT_SAVED.includes(g.source) && shmRef(g)?.f); }
function shfCode(f) { const r = shmRef(shfBase(f)); return r?.f ? shmEncode({ v: 1, t: 'f', f: r.f }) : null; }
const shfLink = f => location.origin + location.pathname + '#food-' + shfCode(f);
function shfParse(text) {
  const mm = String(text || '').match(SHF_RE); if (!mm) return null;
  let o; try { const b = atob(mm[1].replace(/-/g, '+').replace(/_/g, '/')); o = JSON.parse(new TextDecoder().decode(Uint8Array.from(b, c => c.charCodeAt(0)))); } catch (e) { return null; }
  if (!o || typeof o !== 'object' || o.v !== 1 || o.t !== 'f' || !o.f || typeof o.f !== 'object') return null;
  return shmFood(o.f);
}
/* a serving (or 100 g when there's no serving): kcal, protein, carbs, fat, fibre (null = not known) */
function shfPer(f, unit) {
  unit = unit || (unitsFor(f).some(u => u.key === 'serving') ? 'serving' : 'g'); const q = unit === 'g' ? 100 : 1;
  const v = calc(f, q, unit), m = entryMac({ food: f, qty: q, unit, kcal: v.kcal });
  return { lab: unit === 'g' ? '100 g' : 'serving', k: v.kcal, p: v.pro, c: m ? m.carb : null, f: m ? m.fat : null, fib: v.fib ?? null };
}
const shfHas100 = f => f.kcal100 != null && unitsFor(f).some(u => u.key === 'g');
const shfSub = f => [f.brand, f.servingG || f.servingLabel ? `Serving: ${servLabel(f)}` : ''].filter(Boolean).join(' · ');
const shfLine = x => [x.c != null ? `${fmtG(x.c)} g carbs` : '', x.f != null ? `${fmtG(x.f)} g fat` : '', x.fib != null ? `${fmtG(x.fib)} g fibre` : ''].filter(Boolean).join(' · ');
function shfText(f) {
  const a = shfPer(f), L = [f.name]; if (shfSub(f)) L.push(shfSub(f));
  L.push(`Per ${a.lab}: ${kc(a.k)} kcal · ${fmtG(a.p)} g protein${shfLine(a) ? ' · ' + shfLine(a) : ''}`);
  if (a.lab !== '100 g' && shfHas100(f)) { const b = shfPer(f, 'g'); L.push(`Per 100 g: ${kc(b.k)} kcal · ${fmtG(b.p)} g protein${shfLine(b) ? ' · ' + shfLine(b) : ''}`); }
  if (nsOk(f.nutri)) L.push(`Nutri-Score ${f.nutri.toUpperCase()}`);
  if (f.barcode) L.push(`Barcode ${f.barcode}`);
  L.push('', 'Shared from Cut Log'); return L.join('\n');
}
/* the picture: the meal card's size, palettes and fonts */
function shfPaint(cv, f, pal) {
  cv.width = SHM_W; cv.height = SHM_H; const c = cv.getContext('2d'), X = 84, W = SHM_W - X * 2;
  c.fillStyle = pal.base; c.fillRect(0, 0, SHM_W, SHM_H);
  pal.blobs.forEach(([col, x, y]) => { const g = c.createRadialGradient(x * SHM_W, y * SHM_H, 0, x * SHM_W, y * SHM_H, SHM_W * 0.8); g.addColorStop(0, col); g.addColorStop(1, col + '00'); c.fillStyle = g; c.fillRect(0, 0, SHM_W, SHM_H); });
  const s = c.createLinearGradient(0, 0, 0, SHM_H); s.addColorStop(0, 'rgba(6,7,24,.30)'); s.addColorStop(.5, 'rgba(6,7,24,.45)'); s.addColorStop(1, 'rgba(6,7,24,.62)'); c.fillStyle = s; c.fillRect(0, 0, SHM_W, SHM_H);
  const grad = (y0, y1) => { const g = c.createLinearGradient(X, y0, X + W, y1); g.addColorStop(0, pal.num[0]); g.addColorStop(1, pal.num[1]); return g; };
  const said = [], a = shfPer(f);
  c.textBaseline = 'alphabetic'; c.textAlign = 'left';
  c.font = `700 30px ${RCF.b}`; c.fillStyle = pal.soft; c.letterSpacing = '6px'; c.fillText('CUT LOG · FOOD', X, 118); c.letterSpacing = '0px';
  c.font = `800 92px ${RCF.d}`; const nl = shmWrap(c, f.name, W, 2); c.fillStyle = grad(150, 330);
  nl.forEach((l, i) => c.fillText(l, X, 222 + i * 92)); said.push(f.name);
  let y = 222 + (nl.length - 1) * 92 + 62;
  if (shfSub(f)) { c.font = `500 36px ${RCF.b}`; c.fillStyle = pal.soft; c.fillText(shmFit(c, shfSub(f), W), X, y); said.push(shfSub(f)); y += 42; } else y -= 20;
  const tw = (W - 24) / 2, th = 178;
  [[kc(a.k), `kcal a ${a.lab}`], [`${fmtG(a.p)}g`, `protein a ${a.lab}`]].forEach(([v, k], i) => {
    const tx = X + i * (tw + 24);
    c.fillStyle = 'rgba(255,255,255,.09)'; c.beginPath(); c.roundRect ? c.roundRect(tx, y, tw, th, 28) : c.rect(tx, y, tw, th); c.fill();
    c.font = `800 100px ${RCF.d}`; c.fillStyle = grad(y, y + th); c.fillText(shmFit(c, v, tw - 64), tx + 32, y + 108);
    c.font = `500 32px ${RCF.b}`; c.fillStyle = pal.soft; c.fillText(k, tx + 32, y + 152); said.push(`${v} ${k}`);
  });
  y += th + 70;
  const rows = [], b = a.lab !== '100 g' && shfHas100(f) ? shfPer(f, 'g') : null;
  if (a.c != null) rows.push(['Carbs', `${fmtG(a.c)} g`, b?.c != null ? `${fmtG(b.c)} g` : '']);
  if (a.f != null) rows.push(['Fat', `${fmtG(a.f)} g`, b?.f != null ? `${fmtG(b.f)} g` : '']);
  if (a.fib != null) rows.push(['Fibre', `${fmtG(a.fib)} g`, b?.fib != null ? `${fmtG(b.fib)} g` : '']);
  if (b) rows.unshift(['Calories', kc(a.k), kc(b.k)], ['Protein', `${fmtG(a.p)} g`, `${fmtG(b.p)} g`]);
  if (rows.length) {
    c.font = `700 28px ${RCF.b}`; c.fillStyle = pal.soft; c.letterSpacing = '5px'; c.fillText(`PER ${a.lab.toUpperCase()}`, b ? X + W * 0.42 : X + W * 0.62, y); if (b) c.fillText('PER 100 G', X + W * 0.74, y); c.letterSpacing = '0px';
    y += 20;
    rows.forEach((r, i) => { const ry = y + i * 74; c.fillStyle = 'rgba(255,255,255,.12)'; c.fillRect(X, ry + 6, W, 2);
      c.font = `500 40px ${RCF.b}`; c.fillStyle = pal.ink; c.fillText(r[0], X, ry + 58);
      c.fillStyle = pal.ink; c.fillText(r[1], b ? X + W * 0.42 : X + W * 0.62, ry + 58); if (b) { c.fillStyle = pal.soft; c.fillText(r[2], X + W * 0.74, ry + 58); }
      said.push(`${r[0]} ${r[1]}${b ? ` (${r[2]} per 100 g)` : ''}`); });
    y += rows.length * 74 + 40;
  }
  if (nsOk(f.nutri) && y < SHM_H - 140) { const t = `Nutri-Score ${f.nutri.toUpperCase()}`; c.font = `600 34px ${RCF.b}`; c.fillStyle = pal.ink; c.fillText(t, X, y + 24); said.push(t); }
  c.font = `600 28px ${RCF.b}`; c.fillStyle = pal.soft; c.fillText('Made with Cut Log', X, SHM_H - 64);
  cv.setAttribute('aria-label', said.join('. '));
}
/* Share this food: the meal panel's layout, ids and palettes */
function openShareFood(f0, back) {
  const f = shfBase(f0); if (!f || !shfOk(f)) return;
  SHM.m = f; SHM.kind = 'food'; SHM.back = back || null;
  const pk = shmPalKey(), code = shfCode(f);
  openSheet('Share this food', `
    <div class="sm-card" id="smCard"><canvas id="smCanvas" role="img"></canvas></div>
    <div class="rc-pals" id="smPals" role="group" aria-label="Colours">${Object.entries(RC_PAL).map(([k, x]) => `<button type="button" class="rc-pal" data-sp="${k}" aria-pressed="${k === pk}" style="background:${x.blobs.slice(0, 3).map((b, i) => `radial-gradient(70% 70% at ${[20, 85, 40][i]}% ${[20, 30, 90][i]}%, ${b[0]} 0%, transparent 70%)`).join(',')},${x.base}" aria-label="${k[0].toUpperCase() + k.slice(1)}"></button>`).join('')}</div>
    <button class="btn" id="smPic">Share as a picture</button>
    <button class="btn ghost" id="smText">Share as text</button>
    <button class="btn ghost" id="smLink">Send a Cut Log link</button>
    <p class="hint" id="smHint">The picture and the text work anywhere. The link only opens in Cut Log, where whoever gets it can add this food to their own Saved foods. ${shmCloud() ? 'It’s saved with your Cut Log account, so the link stays short and works in any app.' : 'Sign in to Cut Log for a short link that works in any app.'}</p>
    ${back ? `<button class="btn ghost" id="smBack">${esc(back.label)}</button>` : ''}`);
  if (back) sheetBackTo(back);
  shmDraw();
  const stok = ++SHM.stok; SHM.short = null;
  if (shmCloud()) {
    const lb = $('smLink'); lb.disabled = true; lb.textContent = 'Making a short link…';
    shmShort(null, code).then(u => { if (stok !== SHM.stok) return; SHM.short = u;
      if ($('smLink')) { $('smLink').disabled = false; $('smLink').textContent = 'Send a Cut Log link'; }
      if (!u && $('smHint')) $('smHint').textContent = 'The picture and the text work anywhere. Cut Log couldn’t make a short link right now (check your connection), so this link is long and Messages may cut it off. Try again in a moment.'; });
  }
  sheetBody.onclick = async e => {
    const p = e.target.closest('[data-sp]');
    if (p) { try { localStorage.setItem('cutlog.sharePal', p.dataset.sp); } catch (x) {} haptic(); sheetBody.querySelectorAll('[data-sp]').forEach(b => b.setAttribute('aria-pressed', b === p)); shmDraw(); return; }
    if (e.target.closest('#smBack')) { haptic(); back.fn(); return; }
    if (e.target.closest('#smPic')) {
      haptic(); if (!SHM.file) { for (let i = 0; i < 40 && !SHM.file; i++) await new Promise(r => setTimeout(r, 100)); }
      const fl = SHM.file; if (!fl) return;
      if (navigator.canShare && navigator.share && navigator.canShare({ files: [fl] })) { try { await navigator.share({ files: [fl] }); } catch (x) { if (x && x.name !== 'AbortError') toast('Sharing didn’t work. Try again.'); } return; }
      const a = document.createElement('a'); a.href = URL.createObjectURL(fl); a.download = fl.name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast('Saved the picture'); return;
    }
    if (e.target.closest('#smText')) {
      haptic(); const t = shfText(f);
      if (navigator.share) { try { await navigator.share({ text: t }); } catch (x) { if (x && x.name !== 'AbortError') shmCopy(t, 'Food copied'); } return; }
      shmCopy(t, 'Food copied'); return;
    }
    if (e.target.closest('#smLink')) {
      haptic(); const url = SHM.short || shfLink(f), t = `${f.name}: a food from Cut Log. Open the link in Cut Log to add it to your Saved foods.`;
      if (navigator.share) { try { await navigator.share({ title: f.name, text: t, url }); } catch (x) { if (x && x.name !== 'AbortError') shmCopy(url, 'Link copied'); } return; }
      shmCopy(url, 'Link copied'); return;
    }
  };
}
/* ---- receiving a food ---- */
const shfNums = f => { const a = shfPer(f); return [Math.round(a.k), r1(a.p), a.lab].join('/'); };
const shfSame = (a, b) => [b.name.toLowerCase(), `${b.name} (shared)`.toLowerCase()].includes(String(a.name || '').toLowerCase()) && shfNums(a) === shfNums(b);
function shfInbound(code) {
  const f = shfParse(code);
  if (!f) { shmPending(null); toast('That food link didn’t work. Ask for a new one.'); return false; }
  if (!S.onboarded) { shmPending(code); openShareWelcome(f, code); return true; }
  shmPending(null); openSharedFood(f); return true;
}
function openSharedFood(f) {
  const have = S.foods.find(x => shfSame(x, f));
  const clash = !have && S.foods.find(x => (f.barcode && x.barcode === f.barcode) || x.id === f.id || x.name.toLowerCase() === f.name.toLowerCase());
  const a = shfPer(f), b = a.lab !== '100 g' && shfHas100(f) ? shfPer(f, 'g') : null, warn = clashes(f);
  openSheet('Shared food', `
    <div class="food-head" id="sfHead"><strong>${esc(f.name)}</strong><span>${esc(shfSub(f))}</span>${nsOk(f.nutri) ? `<span class="ns-row">${nsBadge(f, true)}</span>` : ''}</div>
    <p class="hint" id="sfFrom">Shared with you from Cut Log. Add it to your Saved foods to log it or use it in your meals.</p>
    <div class="result">
      <div><span class="num">${kc(a.k)}</span><small>kcal per ${a.lab}</small></div>
      <div class="pro"><span class="num">${fmtG(a.p)}g</span><small>protein</small></div>
    </div>
    ${shfLine(a) || b ? `<p class="hint" id="sfMore">${[shfLine(a) ? `Per ${a.lab}: ${shfLine(a)}.` : '', b ? `Per 100 g: ${kc(b.k)} kcal, ${fmtG(b.p)} g protein.` : ''].filter(Boolean).join(' ')}</p>` : ''}
    ${warn ? `<p class="gwarn av-w" id="sfAvoid">⚠ ${esc(clashTxt(warn))}, which is on your list of foods you avoid.</p>` : ''}
    ${have ? `<p class="hint" id="sfHave">You already have this food in Saved foods.</p><button class="btn" id="sfOpen">Open it</button>`
      : `${clash ? `<p class="hint" id="sfCopy">You already have “${esc(clash.name)}” with different numbers. This one is added as a second copy, “${esc(f.name)} (shared)”, so yours stays as it is.</p>` : ''}<button class="btn" id="sfAdd">Add to Saved foods</button>`}
    <button class="btn ghost" id="sfNo">${have ? 'Close' : 'Not now'}</button>`);
  $('sfNo').onclick = () => { haptic(); closeSheet(); };
  if ($('sfOpen')) $('sfOpen').onclick = () => { haptic(); openFoodDetail(have, ''); };
  if ($('sfAdd')) $('sfAdd').onclick = () => {
    const food = JSON.parse(JSON.stringify(f));
    if (clash) { food.name = `${f.name} (shared)`; food.id = 'sh' + uid(); S.foods.push(food); }   // after theirs, so a scan still finds their own
    else S.foods.unshift(food);
    touchMeta(); renderSettings(); haptic(); openFoodDetail(food, '');
    toast('Added to Saved foods', { label: 'Undo', fn: () => { S.foods = S.foods.filter(x => x !== food); S.recent = S.recent.filter(r => r.food.id !== food.id); touchMeta(); renderSettings(); if (SH.open && $('sheetTitle').textContent === 'Saved food') closeSheet(); } });
  };
}
/* a link opened while the app was already open (Safari reuses the page and only the # changes) */
const shmHash = () => { const h = location.hash || ''; if (!/^#(meal|food)(=|-|%3D)/i.test(h) && !/^#m-[A-Za-z0-9]{12}$/.test(h)) return null; return h.slice(1); };
function shmClearHash() { try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {} }
addEventListener('hashchange', () => { const c = shmHash(); if (!c) return; if (S.onboarded) shmClearHash(); if (SH.open) closeSheet(); setTimeout(() => safe(() => shmInbound(c)), 300); });
/* after setup, a meal that was waiting opens */
function shmAfterSetup() { const c = shmPendingCode(); if (c && S.onboarded) { shmClearHash(); setTimeout(() => safe(() => shmInbound(c)), 900); } }

/* =================== CLOUD SYNC (Firebase) =================== */
const Sync = { ready: false, auth: null, db: null, user: null, unsub: [], state: 'local', flushing: false, timer: null };
function setSync(state) { Sync.state = state; renderSync(); }
function renderAcct() {
  if (!$('acctText')) return;
  const cfg = window.FIREBASE_CONFIG;
  $('acctState').textContent = $('syncText').textContent;
  $('acctText').textContent = !cfg?.apiKey ? 'Everything is saved on this phone.'
    : Sync.user && Sync.state === 'denied' ? `Signed in as ${Sync.user.email}, but this email isn't on the invite list yet. Your log is saved on this phone.`
    : Sync.user ? `Signed in as ${Sync.user.email}. Your log syncs to the cloud and your other devices.`
    : 'Sign in to back up your log and use it on your laptop too.';
  $('acctBtn').textContent = Sync.user ? 'Manage account' : 'Sign in';
}
function renderSync() {
  const b = $('syncBtn'); if (!b) return;
  const map = {
    local: ['', 'This phone'], loading: ['busy', 'Connecting…'], signedout: ['bad', 'Sign in to sync'],
    syncing: ['busy', 'Saving…'], synced: ['ok', 'Synced'], offline: ['bad', 'Offline'], error: ['bad', 'Sync paused'], denied: ['bad', 'Not invited'],
  };
  const [cls, txt] = map[Sync.state] || map.local;
  b.className = 'sync ' + cls; $('syncText').textContent = txt; renderAcct();
}
function dayDoc(d) { return { entries: S.log[d] || [], weight: S.weights[d] ?? null, waist: S.waist?.[d] ?? null, updatedAt: S.stamps.days[d] || Date.now() }; }
function metaDoc() { return { targets: S.targets, meals: S.meals, foods: S.foods, recent: S.recent, theme: S.theme || 'cobalt', slotPref: S.slotPref || {}, name: S.name || '', scale: S.scale || 'daily', units: S.units || 'imperial', startWeight: S.startWeight ?? null, milestones: S.milestones || {}, msInit: !!S.msInit, pins: S.pins || [], updatedAt: S.stamps.meta || Date.now() }; }
function applyDay(id, data) {
  if (data.entries && data.entries.length) S.log[id] = data.entries; else delete S.log[id];
  if (data.weight != null) S.weights[id] = data.weight; else delete S.weights[id];
  S.waist ||= {}; if (data.waist != null) S.waist[id] = data.waist; else delete S.waist[id];
  S.stamps.days[id] = data.updatedAt || 0;
  S.dirty = S.dirty.filter(k => k !== 'd:' + id);
}
function applyMeta(data) {
  ['targets', 'meals', 'foods', 'recent', 'theme', 'slotPref', 'name', 'scale', 'units', 'startWeight', 'milestones', 'msInit', 'pins'].forEach(k => { if (data[k] !== undefined) S[k] = data[k]; });
  S.onboarded = true; delete S.metaUnsynced;   // this account was already set up somewhere
  S.targets = Object.assign({ mode: 'lose' }, S.targets); S.milestones ||= {}; if (!S.targets.rng) noteTargets();   // v115
  applyTheme(); if (typeof hideOnboarding === 'function') hideOnboarding();
  if (shmPendingCode()) shmAfterSetup();   // v133: set up by signing in, with a shared meal waiting
  S.stamps.meta = data.updatedAt || 0;
  S.dirty = S.dirty.filter(k => k !== 'meta');
  if (histFix118()) { S.stamps.meta = Date.now(); markDirty('meta'); }   // v118: an older copy from another device gets the same repair
  if (easeTick()) { noteTargets(); S.stamps.meta = Date.now(); markDirty('meta'); }   // v130: a step that came due while away
}
/* Merge one remote document: newer side wins. Returns true when local data changed. */
function mergeRemote(kind, id, data) {
  if (kind === 'meta' && S.metaUnsynced && data) { applyMeta(data); return true; }
  const local = kind === 'meta' ? S.stamps.meta : (S.stamps.days[id] || 0);
  const remote = data?.updatedAt || 0;
  if (remote > local) { kind === 'meta' ? applyMeta(data) : applyDay(id, data); return true; }
  if (local > remote) markDirty(kind === 'meta' ? 'meta' : 'd:' + id);
  return false;
}
function scheduleFlush() {
  if (!Sync.user) return;
  clearTimeout(Sync.timer); Sync.timer = setTimeout(flush, 700);
}
async function flush() {
  if (!Sync.user || Sync.flushing || !S.dirty.length) { if (Sync.user && !S.dirty.length && Sync.state !== 'offline') setSync('synced'); return; }
  if (!navigator.onLine) { setSync('offline'); return; }
  Sync.flushing = true; setSync('syncing');
  const keys = S.dirty.slice(0, 400);
  const sent = {};
  const base = Sync.db.collection('users').doc(Sync.user.uid);
  const batch = Sync.db.batch();
  keys.forEach(k => {
    if (k === 'meta') { const m = metaDoc(); sent[k] = m.updatedAt; batch.set(base.collection('meta').doc('main'), m); }
    else { const d = k.slice(2), doc = dayDoc(d); sent[k] = doc.updatedAt; batch.set(base.collection('days').doc(d), doc); }
  });
  try {
    await batch.commit();
    // clear only what didn't change again while uploading
    S.dirty = S.dirty.filter(k => !(k in sent) || sent[k] !== (k === 'meta' ? S.stamps.meta : S.stamps.days[k.slice(2)]));
    persist();
    Sync.flushing = false;
    if (S.dirty.length) flush(); else setSync('synced');
  } catch (e) {
    Sync.flushing = false;
    if (e?.code === 'permission-denied') { setSync('denied'); return; }
    setSync(navigator.onLine ? 'error' : 'offline');
    clearTimeout(Sync.timer); Sync.timer = setTimeout(flush, 15000);
  }
}
function startUser(user) {
  Sync.user = user; setSync('syncing'); setTimeout(quietVerifyCheck, 3000);   // v64: notice a confirmed email by itself
  setTimeout(() => safe(() => { renderAlerts(); alertsSync(); }), 2000);   // v91: alerts need the sign-in
  const base = Sync.db.collection('users').doc(user.uid);
  let gotMeta = false, gotDays = false;
  const firstDone = () => {
    if (!(gotMeta && gotDays)) return;
    // anything only on this phone gets uploaded
    Object.keys(S.stamps.days).forEach(d => { if (!seenDays.has(d)) markDirty('d:' + d); });
    new Set([...Object.keys(S.log), ...Object.keys(S.weights), ...Object.keys(S.waist || {})]).forEach(d => { if (!seenDays.has(d)) { S.stamps.days[d] ||= Date.now(); markDirty('d:' + d); } });
    if (!seenMeta) { S.stamps.meta ||= Date.now(); markDirty('meta'); }
    delete S.metaUnsynced;
    persist(); renderAll(); flush();
  };
  const seenDays = new Set(); let seenMeta = false;
  Sync.unsub.push(base.collection('meta').doc('main').onSnapshot(snap => {
    if (snap.metadata.hasPendingWrites) return;
    if (snap.exists) { seenMeta = true; if (mergeRemote('meta', 'main', snap.data())) { persist(); renderAll(); } }
    if (!gotMeta) { gotMeta = true; firstDone(); }
  }, e => setSync(e?.code === 'permission-denied' ? 'denied' : 'error')));
  Sync.unsub.push(planListen(base));   // v124: Plan my day syncs too
  Sync.unsub.push(base.collection('days').onSnapshot(qs => {
    let changed = false;
    qs.docChanges().forEach(c => {
      if (c.type === 'removed' || c.doc.metadata.hasPendingWrites) return;
      seenDays.add(c.doc.id);
      if (mergeRemote('day', c.doc.id, c.doc.data())) changed = true;
    });
    if (changed) { persist(); renderAll(); }
    if (!gotDays) { gotDays = true; firstDone(); }
  }, e => setSync(e?.code === 'permission-denied' ? 'denied' : 'error')));
}
function stopUser() { Sync.unsub.forEach(u => { try { u(); } catch (e) {} }); Sync.unsub = []; Sync.user = null; }
async function initSync() {
  const cfg = window.FIREBASE_CONFIG;
  if (!cfg || !cfg.apiKey) { setSync('local'); return; }
  setSync('loading');
  try {
    await loadScript(FB + 'firebase-app-compat.js');
    await Promise.all([loadScript(FB + 'firebase-auth-compat.js'), loadScript(FB + 'firebase-firestore-compat.js')]);
    firebase.initializeApp(cfg);
    Sync.auth = firebase.auth(); Sync.db = firebase.firestore(); Sync.ready = true;
    Sync.auth.onAuthStateChanged(u => {
      stopUser();
      if (u) startUser(u); else setSync('signedout');
      if (SH.open && $('sheetTitle').textContent === 'Cloud sync') openAccount();
    });
  } catch (e) {
    setSync('offline');   // scripts couldn't load (no connection); the app still works on this phone
  }
}
window.addEventListener('online', () => { if (Sync.user) flush(); else if (window.FIREBASE_CONFIG?.apiKey && !Sync.ready) initSync(); });
window.addEventListener('offline', () => { if (Sync.user) setSync('offline'); });

function authError(e) {
  const c = e?.code || '';
  if (/invalid-credential|wrong-password|user-not-found/.test(c)) return "That email and password don't match. Check them, or tap \"Forgot password\".";
  if (/email-already-in-use/.test(c)) return 'An account with this email already exists. Tap "Sign in" instead.';
  if (/weak-password/.test(c)) return 'Use a password with at least 6 characters.';
  if (/invalid-email/.test(c)) return "That email address doesn't look right.";
  if (/network/.test(c)) return 'No connection. Try again when you are online.';
  if (/too-many-requests/.test(c)) return 'Too many tries. Wait a few minutes and try again.';
  if (/operation-not-allowed/.test(c)) return 'Email sign-in is turned off in your Firebase project. Turn on Email/Password under Authentication → Sign-in method.';
  return 'Something went wrong: ' + (e?.message || c);
}
function openAccount() {
  const cfg = window.FIREBASE_CONFIG;
  if (!cfg || !cfg.apiKey) {
    openSheet('Cloud sync', `<div class="acct"><strong>Not set up yet</strong><span class="hint">Everything is saved on this phone. To back it up to the cloud and sync with your laptop, add your Firebase settings to <b>firebase-config.js</b> (see the setup guide).</span></div>`);
    return;
  }
  if (!Sync.ready) {
    openSheet('Cloud sync', `<div class="acct"><strong>Can't reach the sync service</strong><span class="hint">You might be offline. Your entries are safe on this phone and will sync once you're connected.</span></div>
      <button class="btn" id="retry">Try again</button>`);
    $('retry').onclick = () => { closeSheet(); initSync(); };
    return;
  }
  if (Sync.user && Sync.state === 'denied') {
    openSheet('Cloud sync', `<div class="acct"><strong>This email isn't on the invite list yet</strong>
      <span class="hint">You're signed in as ${esc(Sync.user.email)}, but syncing is limited to invited friends. Ask the person who shared the app to add this email. Your log is still saved on this phone and will sync as soon as you're added.</span></div>
      <button class="btn" id="retryInv">Check again</button>
      <button class="btn ghost" id="signOut">Sign out</button>`);
    $('retryInv').onclick = () => { closeSheet(); const u = Sync.user; stopUser(); startUser(u); };
    $('signOut').onclick = () => Sync.auth.signOut();
    return;
  }
  if (Sync.user) {
    const ver = Sync.auth.currentUser?.emailVerified !== false;   // v63
    openSheet('Cloud sync', `<div class="acct"><span class="hint">Signed in as</span><strong>${esc(Sync.user.email)}</strong>
      <span class="hint" id="aVer">${ver ? 'Email confirmed ✓' : 'Email not confirmed yet. Confirming it keeps anyone else from signing up with your address.'}</span>
      <span class="hint">${S.dirty.length ? `${S.dirty.length} change${S.dirty.length > 1 ? 's' : ''} waiting to upload.` : 'Everything is backed up.'}</span></div>
      <button class="btn" id="syncNow">Sync now</button>
      <button class="btn ghost" id="signOut">Sign out</button>
      <p class="hint">Signing out keeps your data on this phone. Sign in on your laptop with the same email to see everything there too.</p>`);
    $('syncNow').onclick = () => { flush(); toast('Syncing'); };
    verifyButtons(ver);
    $('signOut').onclick = () => Sync.auth.signOut();
    return;
  }
  openSheet('Cloud sync', `
    <p class="hint">Sign in to back up your log and keep it in sync across your phone and laptop.</p>
    <label>Email<input id="aEmail" type="email" autocomplete="email" inputmode="email"></label>
    <label>Password<input id="aPass" type="password" autocomplete="current-password" minlength="6"></label>
    <p class="err" id="aErr" hidden></p>
    <button class="btn" id="aIn">Sign in</button>
    <button class="btn ghost" id="aUp">Create account</button>
    <button class="btn ghost" id="aReset">Forgot password</button>`);
  const err = m => { $('aErr').textContent = m; $('aErr').hidden = !m; };
  const creds = () => [$('aEmail').value.trim(), $('aPass').value];
  const busy = on => ['aIn', 'aUp', 'aReset'].forEach(id => { if ($(id)) $(id).disabled = on; });   // v64: the panel may have closed already
  $('aIn').onclick = async () => { busy(true); err(''); try { await Sync.auth.signInWithEmailAndPassword(...creds()); closeSheet(); toast('Signed in. Syncing your log.'); } catch (e) { err(authError(e)); } busy(false); };
  $('aUp').onclick = async () => { busy(true); err(''); try { await Sync.auth.createUserWithEmailAndPassword(...creds()); closeSheet(); toast('Account created. Your log is backing up.');
    try { await Sync.auth.currentUser?.sendEmailVerification(); setTimeout(() => toast('Check your email to confirm your address.'), 2800); } catch (e) {} } catch (e) { err(authError(e)); } busy(false); };
  $('aReset').onclick = async () => {
    const em = $('aEmail').value.trim(); if (!em) { err('Type your email first.'); return; }
    try { await Sync.auth.sendPasswordResetEmail(em); err(''); toast('Reset email sent'); } catch (e) { err(authError(e)); }
  };
}

/* v63: email confirmation, step 1. Nothing is blocked yet: the account panel shows whether the address is confirmed and can
   send the link. Step 2 (only after Kan and his friends are confirmed) is a rules change he pastes into Firebase, adding
   request.auth.token.email_verified == true to invited(), so a stranger can't sign up with an invited friend's address first. */
function verifyButtons(ver) {
  const box = $('aVer'); if (!box || ver) return;
  box.closest('.acct').insertAdjacentHTML('afterend', `<button class="btn ghost" id="aSendVer">Send confirmation email</button><button class="btn ghost" id="aCheckVer">I've confirmed it</button>`);
  $('aSendVer').onclick = async () => {
    try { await Sync.auth.currentUser.sendEmailVerification(); toast('Sent. Open the link in the email.'); }
    catch (e) { toast(/too-many/.test(e?.code || '') ? 'Already sent. Check your inbox (and junk).' : 'Couldn’t send it. Try again later.'); }
  };
  $('aCheckVer').onclick = async () => {
    const b = $('aCheckVer'); if (b.disabled) return;
    b.disabled = true; b.textContent = 'Checking…'; haptic();
    const r = await checkVerified(8000);
    if ($('aCheckVer')) { $('aCheckVer').disabled = false; $('aCheckVer').textContent = "I've confirmed it"; }
    if (r === 'yes') { toast('Email confirmed ✓'); if (SH.open && $('sheetTitle').textContent === 'Cloud sync') openAccount(); }
    else if (r === 'no') toast('Not confirmed yet. Tap the link in the email first.');
    else if (r === 'slow') toast('Taking too long. Close and reopen Cut Log, it checks again by itself.');
    else toast('Couldn’t check. Are you online?');
  };
}
/* v65: when a saved food's numbers are fixed (Fix them, Edit numbers, the v60 spray repair), entries already logged with it keep
   the numbers they were logged with (v50 rule). This offers to recount them: "Recount 3 earlier logs?" -> Recount, with Undo.
   Covers plain and cooked entries (cooked ones are recounted from the fixed pack), keeps each entry's amount, unit and oil.
   Meals that use the food as an ingredient are left as they are. */
function staleEntries(id, skip) {
  const f = S.foods.find(x => x.id === id); if (!f) return [];
  const out = [];
  Object.entries(S.log).forEach(([d, es]) => es.forEach(e => {
    if (!e.food || e.id === skip || !(e.qty > 0) || (e.food.id !== id && e.food.cookOf !== id)) return;
    const base = e.food.cookOf ? (pkgPair(f) ? cookedOf(f) : null) : f;
    if (!base || !unitsFor(base).some(u => u.key === e.unit)) return;
    const v = calc(base, e.qty, e.unit), k = v.kcal + (OIL[e.oil]?.k || 0);
    if (Math.abs(k - e.kcal) > Math.max(1, e.kcal * 0.02) || Math.abs(v.pro - e.pro) > 0.5) out.push({ d, e, base, k, v });
  }));
  return out;
}
function offerRecount(id, skip) {
  const list = staleEntries(id, skip); if (!list.length) return;
  const n = list.length, word = n === 1 ? 'log' : 'logs';
  toast(`Recount ${n} earlier ${word}?`, { label: 'Recount', fn: () => {
    const prev = list.map(({ e }) => ({ e, was: { kcal: e.kcal, pro: e.pro, food: e.food, fib: e.fib } }));
    list.forEach(({ e, base, k, v }) => { e.kcal = r1(k); e.pro = r1(v.pro); e.food = { ...base }; setFib(e, v.fib); });
    [...new Set(list.map(x => x.d))].forEach(d => touchDay(d)); renderTotals(); renderRows();
    toast(`Recounted ${n} ${word}`, { label: 'Undo', fn: () => {
      prev.forEach(({ e, was }) => { Object.assign(e, { kcal: was.kcal, pro: was.pro, food: was.food }); setFib(e, was.fib); });
      [...new Set(list.map(x => x.d))].forEach(d => touchDay(d)); renderTotals(); renderRows();
    } });
  } }, { wait: true });
}

/* v64: ask Firebase whether the email is confirmed. On Kan's iPhone the check never finished after he came back from
   tapping the link in Safari (likely iOS stalling the home-screen app's storage, which Firebase waits on), so the button
   seemed to do nothing. Now it gives up after a few seconds with a clear message, and the app also checks by itself on
   launch and whenever it comes back to the screen. Returns 'yes', 'no', 'slow' or 'error'. */
let verChecking = null, verSince = 0;
function checkVerified(ms = 8000) {
  const u = Sync.auth?.currentUser; if (!u) return Promise.resolve('error');
  if (u.emailVerified) return Promise.resolve('yes');
  if (!verChecking || Date.now() - verSince > 5000) { verSince = Date.now(); const mine = verChecking = (async () => {
    await null;   // so 'mine' is set before anything below can finish
    try { await u.reload(); const now = Sync.auth.currentUser || u; if (now.emailVerified) { try { await now.getIdToken(true); } catch (e) {} return 'yes'; } return 'no'; }
    catch (e) { return 'error'; } finally { if (verChecking === mine) verChecking = null; }
  })(); }   // a check stuck for over 5 s is replaced by a fresh one, not waited on again
  return Promise.race([verChecking, new Promise(ok => setTimeout(() => ok('slow'), ms))]);
}
async function quietVerifyCheck() {
  const u = Sync.auth?.currentUser; if (!u || u.emailVerified || document.hidden) return;
  const r = await checkVerified(15000);
  if (r === 'yes' && SH.open && $('sheetTitle').textContent === 'Cloud sync') { openAccount(); toast('Email confirmed ✓'); }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(quietVerifyCheck, 800); });

/* =================== TRENDS =================== */
let range = 30, tab = 'today', chartAnim = false;
/* v72: a day counts as hitting protein, or being in or over the calorie range, exactly when Today says so. Today shows
   rounded totals (180 g), but these checks used the exact sum (179.7 g), so Kan's 180 g Sunday read "target hit" on Today and
   "0/3 protein days" in the check-in. Only how days are counted changes; nothing stored changes. */
const proHit = (g, T = S.targets) => Math.round(g) >= T.protein;
const kcalOver = (k, T = S.targets) => Math.round(k) > T.calHi;
const kcalIn = (k, T = S.targets) => Math.round(k) >= T.calLo && !kcalOver(k, T);
/* v76: on a cut, a day a little under the range is still a good day. The weekly check-in counts any day up to the top of the
   range as on target, and only flags days that are very low (more than 300 kcal under the range: 1,800 for Kan), since eating
   that little often costs muscle and energy. Maintaining and building still count the range itself. */
const LOW_GAP = 300;
const kcalLow = (k, T = S.targets) => Math.round(k) < T.calLo - LOW_GAP;
const kcalOnTarget = (k, T = S.targets) => mode() === 'lose' ? !kcalOver(k, T) && !kcalLow(k, T) : kcalIn(k, T);
function dayTotals(d) {
  const es = S.log[d]; if (!es || !es.length) return null;
  return { kcal: es.reduce((a, e) => a + e.kcal, 0), pro: es.reduce((a, e) => a + e.pro, 0) };
}

/* =================== v99: FREE DAY ===================
   Kan, 6-7 Nov 2026: a planned day to eat more, for Cutting and Maintaining only, named "free day". He chose to make both
   choices settings: how it's paid for (budgeted: the other days of that week drop a little so the week still lands on target;
   free: not paid back, so that week's loss is a bit slower) and how big it is (a set extra, +300 to +1,000 kcal, or no limit).
   Protein never changes. Stored in S.targets.free (synced inside targets, like adjWk and times; nothing new at the top level):
     { on, dow (0 = Sunday), every (1 or 2 weeks), pay ('budget' | 'free'), extra (kcal, 0 = no limit),
       from (first date the current settings apply), skip: [dates], past: { date: {p, x, c, s} } }.
   Past free days are kept in `past` when the settings change, are turned off or the goal changes, so History, the check-in and
   Trends never re-colour old days. One free day per Mon-Sun week. dayT(d) = the targets for that day: the free day's top goes up
   (Infinity with no limit), and with budgeted + a set extra the other days of the week from `s` on are `c` kcal lower.
   `bankHi` is what the free day counts as in the weekly budget (null = no limit, not paid back: going over is forgiven). */
var FREE_EXTRAS = [300, 500, 750, 1000, 0], FREE_MIN_PAY = 4, FREE_DAYS = [1, 2, 3, 4, 5, 6, 0];
function freeCfg() { return (S.targets && S.targets.free) || null; }
function freeOn(f) { f = f === undefined ? freeCfg() : f; return !!(f && f.on) && mode() !== 'gain'; }
function freeCut(extra, n) { return n > 0 && extra > 0 ? Math.round(extra / n / 10) * 10 : 0; }
/* the free day of the week that starts on Monday ws: a kept past one first, else the current schedule. null if none. */
function freeOfWeek(ws, withSkipped) {
  const f = freeCfg(); if (!f) return null;
  const we = shift(ws, 6);
  for (const [d, v] of Object.entries(f.past || {})) if (d >= ws && d <= we) return { d, pay: v.p, extra: v.x, cut: v.c || 0, s: v.s || ws, past: true };
  if (!freeOn(f) || !f.from) return null;
  const d = shift(ws, (f.dow + 6) % 7);
  if (d < f.from) return null;
  if (f.every === 2 && Math.round(daysBetween(weekStart(f.from), ws) / 7) % 2) return null;
  if (f.every === 0 && ws !== weekStart(f.from)) return null;   // v107: just once (the week it starts)
  const skipped = (f.skip || []).includes(d); if (skipped && !withSkipped) return null;
  const s0 = f.from > ws ? f.from : ws, n = 6 - daysBetween(ws, s0);     // the paying days: the rest of the week from the start
  return { d, pay: f.pay, extra: f.extra, cut: f.pay === 'budget' ? freeCut(f.extra, n) : 0, s: s0, skipped };
}
function freeOf(d) { const fi = d && freeOfWeek(weekStart(d)); return fi && fi.d === d ? fi : null; }
/* =================== v115: TARGET HISTORY ===================
   Kan, 13 Nov 2026 (Trends screenshots): after raising his range from 2,100–2,400 to 2,350–2,650, last week's check-in flagged days
   under 2,050 (the new range's floor) although that week was set at 2,100–2,400, and his free day's pay-back shrank by the size of the
   raise. Past days are now judged by the range that applied on that day. Stored inside targets (synced like free and payback;
   nothing new at the top level): rng = {lo, hi, p, since} (the current range and the first day it applies, '' = always) and
   hist = [{to, lo, hi, p}] (earlier ranges, oldest first, each covering the days after the one before it up to `to`). A change
   applies from today: the old range keeps every day up to yesterday. Changing it again the same day (or Undo) just replaces today's.
   Saved before v115: no history, so every day uses the current range as before. */
const HIST_KEEP = 60;
function noteTargets() {
  const T = S.targets; if (!T || !(T.calLo > 0)) return;
  const r = T.rng, now = { lo: T.calLo, hi: T.calHi, p: T.protein };
  if (!r) { T.rng = { ...now, since: '' }; return; }
  if (r.lo === now.lo && r.hi === now.hi && r.p === now.p) return;
  const t = todayIso(), y = shift(t, -1), h = Array.isArray(T.hist) ? T.hist.filter(x => x.to < t) : [];
  if (!r.since || r.since <= y) { const last = h[h.length - 1]; if (!last || last.to < y) h.push({ to: y, lo: r.lo, hi: r.hi, p: r.p }); }
  T.hist = h.slice(-HIST_KEEP); T.rng = { ...now, since: t };
}
/* v118: Kan's range history. v115 started recording on 13 Nov, so his evening change (2,350–2,650 -> 2,100–2,400) put every earlier day
   on 2,350–2,650, back to October. He confirmed (13 Nov): 2,100–2,400 from the start, 2,350–2,650 from the week of Nov 9. Sunday Nov 8
   (his no-limit free day) stays on 2,350–2,650, because its pay-back was set up and shown against that (2,333 kcal over, 260 a day).
   Runs once: only that exact history, written on Nov 13, matches. */
function histFix118() {
  const h = S.targets?.hist;
  if (!Array.isArray(h) || h.length !== 1 || h[0].to !== '2026-11-12' || h[0].lo !== 2350 || h[0].hi !== 2650 || S.targets.rng?.since !== '2026-11-13') return false;
  S.targets.hist = [{ to: '2026-11-07', lo: 2100, hi: 2400, p: h[0].p }, { ...h[0] }]; return true;
}
/* the targets that applied on day d (calories and protein from the history; everything else as now) */
function baseT(d) {
  const T = S.targets, h = T.hist;
  if (!d || !Array.isArray(h) || !h.length || (T.rng?.since && d >= T.rng.since)) return T;
  const e = h.find(x => d <= x.to);
  return e ? { ...T, calLo: e.lo, calHi: e.hi, protein: e.p } : T;
}
/* =================== v130: EASE INTO A NEW CALORIE RANGE ===================
   Kan, 29 Nov 2026: "When I switch my calorie goal, low or high, will the app switch it instantaneously or slowly reel me in so my
   body adapts?" A change from You -> Goal switched at once; only the real burn's suggestions came in 250 kcal steps. Now a manual
   change bigger than one step can Ease in: the first 250 kcal step starts today, then one more each week until the new range.
   Stored inside targets (synced; nothing new at the top level): ease = {lo, hi, next} (the range it's heading to and the date of
   the next step). calLo/calHi are always the range in use today, so every screen (rings, Plan my day, check-in, history, free day,
   pay-back, alerts) simply follows each step, and v115's history records every step. Any other target change ends the ease. */
const EASE_STEP = 250, EASE_LAND = 1.2;   // a gap up to 300 kcal is closed in one step (no 20 kcal last step)
const easeMid = (lo, hi) => (lo + hi) / 2;
function easeNext(T, e) {
  const gap = easeMid(e.lo, e.hi) - easeMid(T.calLo, T.calHi);
  if (Math.abs(gap) <= EASE_STEP * EASE_LAND) return { lo: e.lo, hi: e.hi, done: true };
  const d = Math.sign(gap) * EASE_STEP, lo = Math.max(1200, T.calLo + d);
  return { lo, hi: Math.max(lo + 100, T.calHi + d), done: false };
}
/* every range from today until the new one: [{lo, hi, d}] (d = the day it starts) */
function easePlan(T, lo, hi, from = todayIso()) {
  const out = []; let c = { calLo: T.calLo, calHi: T.calHi }, d = from;
  for (let i = 0; i < 30; i++) { const s = easeNext(c, { lo, hi }); out.push({ lo: s.lo, hi: s.hi, d }); if (s.done) break; c = { calLo: s.lo, calHi: s.hi }; d = shift(d, 7); }
  return out;
}
const noEase = T => { const { ease, ...r } = T; return r; };
/* takes any steps that are due (also several, after days away). Returns true when the range moved. */
function easeTick() {
  const T = S.targets, e = T && T.ease; if (!e) return false;
  if (!(e.lo > 0 && e.hi >= e.lo) || !e.next) { delete T.ease; return true; }
  const t = todayIso(); let ch = false;
  for (let i = 0; i < 30 && T.ease && T.ease.next <= t; i++) {
    const s = easeNext(T, T.ease); T.calLo = s.lo; T.calHi = s.hi; ch = true;
    if (s.done) delete T.ease; else T.ease = { ...T.ease, next: shift(T.ease.next, 7) };
  }
  if (T.ease && T.calLo === T.ease.lo && T.calHi === T.ease.hi) { delete T.ease; ch = true; }
  return ch;
}
/* the plan from today: steps still to come, and when it lands */
function easeInfo(T = S.targets) {
  const e = T.ease; if (!e) return null;
  const rest = easePlan(T, e.lo, e.hi, e.next);
  return { e, cur: `${kc(T.calLo)}–${kc(T.calHi)}`, to: `${kc(e.lo)}–${kc(e.hi)}`, next: e.next, end: rest[rest.length - 1].d, left: rest.length, up: e.lo > T.calLo, nextR: rest[0] };
}
/* the targets for one day (v107: free day first, then any pay-back on top) */
function dayT(d) { return pbApply(d, freeT(d)); }
function freeT(d) {
  const T = baseT(d), fi = d && freeOfWeek(weekStart(d));
  if (!fi) return T;
  if (fi.d === d) { const hi = fi.extra > 0 ? T.calHi + fi.extra : Infinity;
    return { ...T, calHi: hi, fday: fi, bankHi: fi.extra > 0 ? hi : fi.pay === 'budget' ? T.calHi : null }; }
  if (fi.cut && d >= fi.s) { const lo = Math.max(1200, T.calLo - fi.cut); return { ...T, calLo: lo, calHi: Math.max(lo + 100, T.calHi - fi.cut), pays: fi }; }
  return T;
}
/* the same with a number for the top on a no-limit day (for planning, What fits and alerts, which need one) */
function dayTf(d) { const T = dayT(d); return isFinite(T.calHi) ? T : { ...T, calHi: baseT(d).calHi }; }

/* =================== v107: PAY IT BACK ===================
   Kan, 8 Nov 2026, after an all-you-can-eat lunch (about 4,450 kcal): "can we make the app [pay it back]? And then after
   you've paid it back revert to your usual range". He picked: any day you go over (not only free days), you choose over how
   many days (7 by default), and a floor so a day never drops below about 1,800 kcal (protein still fits).
   Stored in S.targets.payback (synced inside targets like free and times; nothing new at the top level): a list of
     { d (the day that went over), n (days picked), from (first paying day), over (kcal over when set, for reference), stop? (first day not paid) }.
   The overage itself is read live from that day's log, and the daily cut = overage ÷ days, rounded up to 10, at most calLo − floor.
   Worked out when shown, from the log: each paying day's range drops by `cut` (never below the floor; free days are skipped);
   a finished paying day that ends over its lowered top adds that much back to what's left (and the week's budget doesn't count
   it twice); days under don't count extra. Once it's paid, the usual range is back. At most PB_MAX paying days. */
var PB_MAX = 21, PB_KEEP = 12, PB_MIN = 100;
function pbList() { return S.targets && Array.isArray(S.targets.payback) ? S.targets.payback : []; }
function pbFloor(T = S.targets) { return Math.max(1200, Math.min(1800, T.calLo - 200)); }
function pbRoom(T = S.targets) { return Math.max(0, T.calLo - pbFloor(T)); }       // the most a day can drop
/* one pay-back's days: { days: {date: {lo, hi, eff, moved}}, left (kcal still to pay after the scheduled days), end, paid } */
/* the day's overage, live from the log (so eating more after setting it up, or deleting an entry, is followed) */
function pbOver(p) { const tt = dayTotals(p.d), b = freeT(p.d), top = isFinite(b.calHi) ? b.calHi : baseT(p.d).calHi; return tt ? Math.max(0, Math.round(tt.kcal - top)) : 0; }
function pbCut(over, n) { return Math.min(pbRoom(), Math.ceil(over / Math.max(1, n) / 10) * 10); }
function pbSched(p) {
  const t = todayIso(), over = pbOver(p), cut = pbCut(over, p.n), out = { days: {}, left: over, over, cut, end: null, paid: 0 }, floor = pbFloor();
  if (cut <= 0) { out.left = 0; return out; }
  for (let x = p.from, i = 0; i < PB_MAX && out.left > 0.5 && !(p.stop && x >= p.stop); i++, x = shift(x, 1)) {
    if (pbOff(p, x)) { i--; continue; }                                     // v134: days it was stopped before being started again
    const b = freeT(x); if (b.fday) continue;                               // a free day is never a paying day
    const c = Math.min(cut, Math.ceil(out.left / 10) * 10), lo = Math.max(floor, b.calLo - c), hi = Math.max(lo + 100, b.calHi - c), eff = b.calHi - hi;
    if (eff <= 0) continue;
    const m = { lo, hi, eff, moved: 0 }; out.left -= eff; out.end = x; if (x < t) out.paid += eff;
    if (x < t) { const tt = dayTotals(x); if (tt && Math.round(tt.kcal) > hi) { m.moved = tt.kcal - hi; out.left += m.moved; out.paid -= m.moved; } }
    out.days[x] = m;
  }
  out.left = Math.max(0, out.left); return out;
}
/* the pay-back a date belongs to: as the day that went over, or as a paying day */
function pbFor(d) {
  if (mode() === 'gain') return null;
  for (const p of pbList()) { if (d === p.d) return { p, over: true }; if (d >= p.from && d <= shift(p.from, PB_MAX + 7 + pbOffLen(p)) && !(p.stop && d >= p.stop)) { const s = pbSched(p); if (s.days[d]) return { p, s, m: s.days[d] }; } }
  return null;
}
function pbApply(d, T0) {
  const hit = d && pbList().length ? pbFor(d) : null; if (!hit) return T0;
  if (hit.over) { if (T0.bankHi === null) return { ...T0, pbOver: hit.p };   // a no-limit free day was already forgiven
    const s = pbSched(hit.p), top = T0.bankHi !== undefined ? T0.bankHi : T0.calHi;
    return { ...T0, pbOver: hit.p, bankHi: top + s.over - s.left }; }  // the week doesn't count what's being paid back later
  const m = hit.m; return { ...T0, calLo: m.lo, calHi: m.hi, pbDay: { ...m, p: hit.p }, bankHi: m.hi + m.moved };
}
/* is a day over by enough to offer it? (Cutting or Maintaining, the last 7 days, not already part of a pay-back) */
function pbOffer(d) {
  const t = todayIso(); if (mode() === 'gain' || d > t || d < shift(t, -7)) return null;
  const tt = dayTotals(d); if (!tt) return null;
  const top = dayTf(d).calHi, over = Math.round(tt.kcal - top);
  if (over < PB_MIN || pbFor(d) || pbActive()) return null;
  return { d, over, top };
}
/* v108: a free day (or any day) with a pay-back, in words for other cards: "being paid back over 9 days from Monday" */
function pbAbout(d) {
  const p = mode() === 'gain' ? null : pbList().find(x => x.d === d); if (!p) return null;
  const s = pbSched(p), days = Object.keys(s.days), t = todayIso();
  if (!days.length || s.over <= 0) return null;
  const stopped = !!(p.stop && s.left > 0.5), done = !stopped && s.end < t, from = days[0], n = days.length;
  const short = stopped ? `partly paid back (${kc(s.over - s.left)} of ${kc(s.over)} kcal)` : done ? `paid back over the ${n} days after` : `being paid back over ${n} days from ${from === t ? 'today' : from === shift(t, 1) ? 'tomorrow' : DAY_NAME(from)}`;
  const long = stopped ? `Pay it back was stopped with ${kc(s.over - s.left)} of the ${kc(s.over)} extra kcal paid back.`
    : done ? `The ${kc(s.over)} extra kcal were paid back over the ${n} days after it.`
    : `Being paid back: about ${kc(s.cut)} kcal less a day for ${n} days, ${esc(pbDate(from))} to ${esc(pbDate(s.end))}. Then your usual range is back.`;
  const ci = stopped ? `Pay it back was stopped part way (${kc(s.over - s.left)} of ${kc(s.over)} kcal).` : done ? `It was paid back over the ${n} days after.` : `It’s being paid back over the ${n} days after it.`;
  return { short, long, ci, n };
}
/* v118 (Kan, 13 Nov: his range had gone 2,100–2,400 -> 2,350–2,650 with one tap, and a pay-back then showed 2,090–2,390 all
   week, so it looked like nothing had changed): under Today's status, say what the range really is on a pay-back day, and when
   it changed in the last week. Today only; the payback panel and You -> Goal say the rest. */
const RNG_NOTE_DAYS = 3;   // v120 (Kan, 16 Nov: still showing on Monday after Friday's change): 3 days, was 7
function renderRngNote() {
  const el = $('rngNote'); if (!el) return;
  const t = todayIso(), T = dayT(day), B = baseT(day), rng = `${kc(B.calLo)}–${kc(B.calHi)}`, rT = S.targets.rng;
  let txt = '';
  const ei = day === t && easeInfo();   // v130
  if (day === t && T.pbDay) txt = T.pbDay.p.stop === shift(t, 1) ? `Your usual range, ${rng}, is back tomorrow.`
    : `Your usual range is ${rng}. Today is ${kc(T.pbDay.eff)} lower while you pay back ${pbDate(T.pbDay.p.d)}.`;   // v153: "Wednesday" on a Wednesday read like today
  else if (ei) txt = ei.left === 1 ? `Easing in: ${ei.to} from ${pbDate(ei.next)}.` : `Easing in: next step ${pbDate(ei.next)} (${kc(ei.nextR.lo)}–${kc(ei.nextR.hi)}), reaching ${ei.to} on ${pbDate(ei.end)}.`;
  else if (day === t && rT?.since && rT.since >= shift(t, -(RNG_NOTE_DAYS - 1)) && S.targets.hist?.length) {
    const h = S.targets.hist[S.targets.hist.length - 1], was = `${kc(h.lo)}–${kc(h.hi)}`;
    if (h.lo !== rT.lo || h.hi !== rT.hi) txt = `Your range changed ${rT.since === t ? 'today' : `on ${parseIso(rT.since).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}`}: ${was} → ${kc(rT.lo)}–${kc(rT.hi)}.`;
  }
  el.hidden = !txt; el.textContent = txt;
}
/* v117: what stopping did, in words */
function pbStopTxt(p) {
  const t = todayIso(), T = dayT(t), r = `${kc(T.calLo)}–${kc(T.calHi)}`;
  if (!p.stop || p.stop <= t) return `Today is back to ${r}.`;
  if (p.stop === shift(t, 1)) return `Today’s done, so it stays at ${r}. Your usual range is back tomorrow.`;
  return `Your usual range is back on ${pbDate(p.stop)}.`;
}
function pbActive() { return mode() === 'gain' ? null : pbList().find(p => !p.stop && (pbSched(p).end || '') >= todayIso()) || null; }
/* v134 (Kan, 2 Dec: "a feature that reinstates pay backs when mistakenly cancelled"): Keep paying it back. What's left carries on
   from today, or from tomorrow once today is done (food logged and past the latest meal time, the same rule as Stop). Finished days
   between the stop and the restart were eaten at the usual range, so they're kept out as `off: [[first day off, first day back]]`
   (inside the pay-back, so it syncs; nothing new at the top level). The kcal a day stays the same; it just ends later. */
function pbOff(p, x) { return Array.isArray(p.off) && p.off.some(r => x >= r[0] && x < r[1]); }
function pbOffLen(p) { return Array.isArray(p.off) ? p.off.reduce((n, r) => n + Math.max(0, daysBetween(r[0], r[1])), 0) : 0; }
function pbStartDay() { const t = todayIso(); return !dayTotals(t) || nowH() < dayTimes(t).last ? t : shift(t, 1); }
function pbResumed(p) {
  const { stop, ...rest } = p; if (!stop) return p;
  const st = pbStartDay();
  return stop < st && st > p.from ? { ...rest, off: [...(Array.isArray(p.off) ? p.off : []), [stop, st]] } : rest;
}
/* can this stopped pay-back start again? Something left, not Building, no other pay-back running, and a day ahead to pay it */
function pbCanResume(p) {
  if (!p || !p.stop || mode() === 'gain' || !(pbSched(p).left > 0.5)) return false;
  const other = pbActive(); if (other && other !== p) return false;
  const st = pbStartDay(); return Object.keys(pbSched(pbResumed(p)).days).some(x => x >= st);
}
/* a pay-back stopped in the last 3 days that can start again (for Today's line) */
function pbRecentStop() { const t = todayIso(); return pbList().find(p => p.stop && p.stop <= t && p.stop >= shift(t, -(RNG_NOTE_DAYS - 1)) && pbCanResume(p)) || null; }
/* where the current settings start: today, or next Monday when a budgeted free day this week would leave fewer than 4 days to pay */
function freeStart(f, t) {
  if (f.pay === 'budget' && f.extra > 0) { const ws = weekStart(t), d = shift(ws, (f.dow + 6) % 7);
    if (d >= t && 6 - daysBetween(ws, t) < FREE_MIN_PAY) return shift(ws, 7); }
  return t;
}
/* keeps the free days before `upto` as they were (called before any change that would re-schedule them) */
function freeKeepPast(upto) {
  const f = freeCfg(); if (!f) return null;
  const past = { ...(f.past || {}) };
  if (freeOn(f) && f.from) for (let ws = weekStart(f.from); ws <= upto; ws = shift(ws, 7)) {
    const fi = freeOfWeek(ws); if (fi && !fi.past && fi.d < upto) past[fi.d] = { p: fi.pay, x: fi.extra, c: fi.cut, s: fi.s };
  }
  const keys = Object.keys(past).sort(); keys.slice(0, Math.max(0, keys.length - 120)).forEach(k => delete past[k]);
  return { ...f, past, skip: (f.skip || []).filter(x => x >= shift(upto, -14)) };
}
function DAY_NAME(d) { return parseIso(d).toLocaleDateString(undefined, { weekday: 'long' }); }
function DAY_SHORT(d) { return parseIso(d).toLocaleDateString(undefined, { weekday: 'short' }); }
function freeWhen(d) {
  const t = todayIso(), n = daysBetween(t, d);
  return n === 0 ? 'today' : n === 1 ? 'tomorrow' : n === -1 ? 'yesterday' : parseIso(d).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}
/* v59: the weekly rate comes from the trend line (each weigh-in's 7-day average), not the raw dots, and only once the
   weigh-ins used span a week. Kan's first few days (210.0 to 212.6) were read as +1.7 lb/week from the raw dots, which set off
   "not moving toward your goal". The fit looks back at least 14 days so the 7-day view has enough to go on. */
const RATE_MIN_SPAN = 7, RATE_MIN_DAYS = 14;
function trendPts(pts, arr) { return pts.map(p => ({ date: p.date, lb: avgBetween(arr, shift(p.date, -6), p.date) })); }
function trendRate(to, days) {
  const arr = weightsArr(), from = shift(to, -(Math.max(days, RATE_MIN_DAYS) - 1));
  const pts = arr.filter(w => w.date >= from && w.date <= to);
  if (pts.length < 3 || daysBetween(pts[0].date, pts[pts.length - 1].date) < RATE_MIN_SPAN) return null;
  return slopePerWeek(trendPts(pts, arr));
}
/* v76: average calories over the finished, logged days the weekly rate looks at (the last 14 days, today left out). The slow-loss
   tip only says to eat less when that average is above the bottom of the range: telling someone already at 2,050 to cut 200 more
   would push them under it. */
function recentIntake() {
  const t = todayIso(), v = [];
  for (let i = 1; i <= RATE_MIN_DAYS; i++) { const x = dayTotals(shift(t, -i)); if (x) v.push(x.kcal); }
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}
/* v71: the goal date shows the year when it isn't this year ("Dec 2027"), so a date over a year away doesn't read as weeks away */
const etaText = d => d.getFullYear() === new Date().getFullYear() ? esc(d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))
  : `${esc(d.toLocaleDateString(undefined, { month: 'short' }))}<small class="eta-y"> ${d.getFullYear()}</small>`;   // the year smaller, so it fits the tile
function slopePerWeek(pts) {          // least-squares fit of weight vs day
  if (pts.length < 3) return null;
  const xs = pts.map(p => (parseIso(p.date) - parseIso(pts[0].date)) / 864e5), ys = pts.map(p => p.lb);
  const n = xs.length, mx = xs.reduce((a, b) => a + b) / n, my = ys.reduce((a, b) => a + b) / n;
  let num = 0, den = 0; xs.forEach((x, i) => { num += (x - mx) * (ys[i] - my); den += (x - mx) ** 2; });
  if (den === 0 || xs[n - 1] < 4) return null;   // need at least ~5 days of spread
  return num / den * 7;
}
const TXT = 'font-size="11" fill="var(--muted)" font-family="Barlow, system-ui, sans-serif"';
function niceTicks(lo, hi) { const step = Math.max(1, Math.ceil((hi - lo) / 3)); const t = []; for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) t.push(v); return t; }
function barChart(days, vals, opts) {
  const W = 520, H = 170, L = 40, R = 10, T = 10, B = 24, n = days.length;
  const max = Math.max(opts.hi || opts.line || 0, ...vals.map(v => v || 0)) * 1.08 || 1;
  const Y = v => T + (1 - v / max) * (H - T - B), bw = (W - L - R) / n;
  const ticks = opts.ticks.filter(v => v <= max);
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.label)}">`;
  ticks.forEach(v => { svg += `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line)"/><text x="${L - 6}" y="${Y(v) + 4}" text-anchor="end" ${TXT}>${v >= 1000 ? (v / 1000).toFixed(1) + 'k' : v}</text>`; });
  if (opts.lo != null) svg += `<rect x="${L}" width="${W - L - R}" y="${Y(opts.hi)}" height="${Y(opts.lo) - Y(opts.hi)}" fill="var(--protein)" opacity=".12"/>`;
  vals.forEach((v, i) => {
    if (v == null) return;
    const x = L + i * bw + bw * 0.15, w = Math.max(1.5, bw * 0.7);
    const col = opts.colorFor(v, days[i]);
    svg += `<rect class="bar" style="animation-delay:${Math.min(i * 14, 420)}ms;cursor:pointer" data-day="${days[i]}" x="${x.toFixed(1)}" y="${Y(v).toFixed(1)}" width="${w.toFixed(1)}" height="${(H - B - Y(v)).toFixed(1)}" rx="${Math.min(3, w / 2)}" fill="${col}"/>`;
  });
  if (opts.line != null) svg += `<line x1="${L}" x2="${W - R}" y1="${Y(opts.line)}" y2="${Y(opts.line)}" stroke="var(--protein)" stroke-width="2" stroke-dasharray="5 4"/>`;
  svg += `<text x="${L}" y="${H - 6}" ${TXT}>${parseIso(days[0]).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</text><text x="${W - R}" y="${H - 6}" text-anchor="end" ${TXT}>Today</text></svg>`;
  return svg;
}
function weightChart(from, to) {
  const arr = weightsArr().map(w => ({ date: w.date, lb: toW(w.lb) })), pts = arr.filter(w => w.date >= from && w.date <= to);
  const G = S.targets.goal ? toW(S.targets.goal) : null;
  if (pts.length < 2) return '<p class="empty">Two or more weigh-ins in this range will draw your trend here.</p>';
  const W = 520, H = 180, L = 40, R = 12, T = 12, B = 24;
  const t0 = parseIso(from).getTime(), t1 = parseIso(to).getTime();
  const lbs = pts.map(p => p.lb).concat(G != null && G >= Math.min(...pts.map(p => p.lb)) - 3 ? [G] : []);
  const lo = Math.floor(Math.min(...lbs) - 1), hi = Math.ceil(Math.max(...lbs) + 1);
  const X = s => L + (parseIso(s).getTime() - t0) / (t1 - t0) * (W - L - R), Y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  const av = pts.map(p => [X(p.date), Y(avgBetween(arr, shift(p.date, -6), p.date))]);
  const line = av.map(p => p.map(n => n.toFixed(1)).join(',')).join(' ');
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Weight trend"><defs><linearGradient id="twg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--accent)" stop-opacity=".22"/><stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>`;
  niceTicks(lo, hi).forEach(v => { svg += `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line)"/><text x="${L - 6}" y="${Y(v) + 4}" text-anchor="end" ${TXT}>${v}</text>`; });
  if (G != null && G >= lo && G <= hi) svg += `<line x1="${L}" x2="${W - R}" y1="${Y(G)}" y2="${Y(G)}" stroke="var(--protein)" stroke-width="1.5" stroke-dasharray="5 4"/><text x="${W - R}" y="${Y(G) - 5}" text-anchor="end" font-size="11" fill="var(--protein)" font-family="Barlow, system-ui, sans-serif">Goal ${fWs(S.targets.goal)}</text>`;
  svg += `<polygon points="${av[0][0].toFixed(1)},${H - B} ${line} ${av[av.length - 1][0].toFixed(1)},${H - B}" fill="url(#twg)"/>`;
  pts.forEach(p => { svg += `<circle cx="${X(p.date)}" cy="${Y(p.lb)}" r="3" fill="var(--muted)" opacity=".5"/>`; });
  const last = av[av.length - 1];
  svg += `<polyline class="draw" pathLength="1" points="${line}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/><circle class="dot-end" cx="${last[0]}" cy="${last[1]}" r="5" fill="var(--accent)" stroke="var(--surface)" stroke-width="2"/>`;
  svg += `<text x="${L}" y="${H - 6}" ${TXT}>${parseIso(from).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</text><text x="${W - R}" y="${H - 6}" text-anchor="end" ${TXT}>Today</text></svg>`;
  return svg;
}
/* Adaptive burn: what you ate vs how your weight moved over the last 4 weeks.
   burn = average intake − (weight change per day × 3,500 kcal per lb)
   v79 (Kan's Trends, 30 Oct: 2,052 kcal a day and "3.1 lb a week" gave a burn of 3,600 and offered +750 kcal):
   - the weight change comes from the trend line (each weigh-in's 7-day average), like the weekly rate since v59, not the raw dots;
   - the first 2 weeks after your first weigh-in are left out: early loss is mostly water and stored carbs, not fat, and the
     3,500 kcal per lb rule only holds for fat, so it made the burn look far higher than it is. Food is counted over the same days. */
const BURN_WINDOW = 28, KCAL_PER_LB = 3500, BURN_SETTLE = 14;
function burnStart() {                  // the first day the burn may use: 2 weeks after your first weigh-in
  const first = weightsArr()[0]; return first ? shift(first.date, BURN_SETTLE) : null;
}
function estimateBurn() {
  const to = shift(todayIso(), -1), w0 = shift(to, -(BURN_WINDOW - 1));   // today isn't finished, so it's left out of intake
  const settle = burnStart(), from = settle && settle > w0 ? settle : w0, skipped = !!settle && settle > w0;
  const logged = [];
  for (let d = from; d <= to; d = shift(d, 1)) { const t = dayTotals(d); if (t) logged.push(t.kcal); }
  const arr = weightsArr(), wts = arr.filter(w => w.date >= from && w.date <= todayIso());
  const span = wts.length ? (parseIso(wts[wts.length - 1].date) - parseIso(wts[0].date)) / 864e5 : 0;
  const need = { days: 10, weighs: scale() === 'daily' ? 7 : 3, span: 14 };
  const have = { days: logged.length, weighs: wts.length, span: Math.round(span) };
  if (have.days < need.days || have.weighs < need.weighs || have.span < need.span) return { ready: false, need, have, skipped, settle, from };
  const intake = logged.reduce((a, b) => a + b, 0) / logged.length;
  const perWeek = slopePerWeek(trendPts(wts, arr));
  if (perWeek == null) return { ready: false, need, have, skipped, settle, from };
  const burn = intake - (perWeek / 7) * KCAL_PER_LB;
  const conf = have.days >= 21 && have.weighs >= 14 && have.span >= 21 ? 'High' : 'Medium';
  return { ready: true, intake, perWeek, burn, conf, have, skipped, from, to, days: daysBetween(from, to) + 1 };
}
/* v129: does your recent pace agree with the 4 weeks the burn uses? (Kan, 27 Nov: the burn said High confidence and eat 250 more
   from 1.6 lb a week over 4 weeks, while his last 2 weeks were 1.1, already in his 1-1.5 range.) The recent rate is the one the
   7-day tab shows (last 14 days of weigh-ins). A gap of 0.4 lb a week or more (about 200 kcal a day) makes the burn Medium, and a
   change in the direction the recent pace argues against waits (the card says so, and the calorie pop-up doesn't offer it). */
const PACE_SHIFT = 0.4;
let burnInfo = false;   // v129: the burn card's ⓘ details, open or closed (this visit only)
function burnPace(e) {
  if (!e || !e.ready || !(e.days >= 21) || e.perWeek == null) return null;     // a shorter window is mostly the same 2 weeks
  const r = trendRate(todayIso(), RATE_MIN_DAYS);
  if (r == null || Math.abs(r - e.perWeek) < PACE_SHIFT) return null;
  return { recent: r, up: r > e.perWeek };   // up: the recent trend is higher (losing slower, or gaining faster)
}
const paceHold = (p, eatMore) => !!p && (eatMore ? p.up : !p.up);   // the recent pace says this change is premature
const burnDates = e => [e.from, e.to].map(d => parseIso(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })).join(' – ');
/* v79: targets move toward the real burn in steps of up to 250 kcal. Even a good estimate has some error, so a big gap is
   closed over a few check-ins, each one confirmed by the next week's weigh-ins (no jumping 750 kcal overnight). */
const BURN_STEP = 250;
function burnStep(lo, hi, T = S.targets) {
  const gap = (lo + hi) / 2 - (T.calLo + T.calHi) / 2;
  if (Math.abs(gap) <= BURN_STEP) return { lo, hi, capped: false };
  const d = Math.sign(gap) * BURN_STEP, nlo = Math.max(1200, T.calLo + d);
  return { lo: nlo, hi: Math.max(nlo + 100, T.calHi + d), capped: true, rest: Math.round(Math.abs(gap) - BURN_STEP) };   // v115: how far the step leaves you
}
const STEP_NEAR = 100;    // v115: a step that lands this close to the suggestion is the whole change, not "step 1"
/* v115: an active pay-back while the burn says eat more. Kan (13 Nov): paying back his free day (about 260 kcal a day less) while
   the burn card and the trend card said to eat 250 more. Both are fine on their own; together they mostly cancel, so say so. */
function pbClash(up) {
  const p = up ? pbActive() : null; if (!p) return null;
  const s = pbSched(p), t = todayIso(), left = Object.keys(s.days).filter(d => d >= t); if (!left.length || !(s.cut > 0)) return null;
  return { cut: s.cut, end: s.end, n: left.length,
    txt: `You're also paying back ${DAY_NAME(p.d)}: about ${kc(s.cut)} kcal less a day until ${pbDate(s.end)}. A higher target raises those days too, so the two mostly cancel until then. Losing faster than planned? You can stop paying it back from Today.` };
}
const r50 = n => Math.round(n / 50) * 50;
function renderBurn() {
  const e = estimateBurn(), box = $('burnBody'), conf = $('bConf');
  if (!e.ready && scale() === 'none' && e.have.weighs < e.need.weighs) {
    conf.textContent = 'Needs weigh-ins'; conf.className = 'conf';
    box.innerHTML = `<p class="hint">Your real burn is worked out from what you eat and how your weight moves, so it needs a weigh-in about once a week. A gym or pharmacy scale is enough. Switch to "Once a week" in the You tab if you can.</p>`;
    return;
  }
  if (!e.ready) {
    conf.textContent = 'Learning'; conf.className = 'conf';
    const bar = (h, n) => `<div class="prog"><i style="width:${Math.min(100, h / n * 100)}%"></i></div>`;
    const settleTxt = e.skipped ? `<p class="hint" id="bSettle">Your first 2 weeks of weigh-ins are left out, because early weight loss is mostly water, not fat. Counting starts ${esc(parseIso(e.from).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}.</p>` : '';
    box.innerHTML = `<p class="hint">After about 4 weeks of logging food and weighing in, this shows how many calories you actually burn a day, worked out from what you eat and how your weight moves. No watch needed.</p>${settleTxt}
      <div class="learn">
        <div><span>Days of food logged</span><b>${e.have.days}/${e.need.days}</b>${bar(e.have.days, e.need.days)}</div>
        <div><span>${scale() === 'daily' ? 'Morning weigh-ins' : 'Weigh-ins'}</span><b>${e.have.weighs}/${e.need.weighs}</b>${bar(e.have.weighs, e.need.weighs)}</div>
        <div><span>Days of weight history</span><b>${e.have.span}/${e.need.span}</b>${bar(e.have.span, e.need.span)}</div>
      </div>`;
    return;
  }
  const pace = burnPace(e), cf = pace ? 'Medium' : e.conf;
  conf.textContent = cf + ' confidence'; conf.className = 'conf ' + (cf === 'High' ? 'ok' : '');
  const m = mode();
  const [dLo, dHi, label] = m === 'lose' ? [-750, -500, `For ${PACE().lose} a week`] : m === 'gain' ? [200, 400, 'For a lean gain'] : [-150, 150, 'To hold steady'];
  const lo = Math.max(1200, r50(e.burn + dLo)), hi = Math.max(lo + 100, r50(e.burn + dHi));
  const T = S.targets, st = burnStep(lo, hi, T), same = T.calLo === st.lo && T.calHi === st.hi;
  const lossTxt = e.perWeek < -0.05 ? `lost ${fW(Math.abs(e.perWeek))} ${wU()} a week` : e.perWeek > 0.05 ? `gained ${fW(e.perWeek)} ${wU()} a week` : 'held your weight steady';
  let paceTxt = '', paceMore = '';
  if (pace) {
    const r = pace.recent, p = e.perWeek, bothLose = r < -0.05 && p < -0.05;
    const rt = v => v < -0.05 ? `losing ${fW(-v)} ${wU()} a week` : v > 0.05 ? `gaining ${fW(v)} ${wU()} a week` : 'holding steady';
    const how = bothLose ? (r > p ? 'Slowed' : 'Sped up') : 'Changed';   // v129: short on the card, the numbers behind the ⓘ (Kan, 28 Nov: "a lot of words")
    const now = bothLose ? `${fW(-r)} ${wU()} a week` : rt(r), vs = bothLose ? `${fW(-p)}` : rt(p);
    paceMore = `Last 2 weeks: ${now}. ${e.days >= BURN_WINDOW ? 'All 4 weeks' : `All ${e.days} days`}: ${vs}.`;
    const more = st.lo > T.calLo;
    paceTxt = `${how} lately.`;
    if (!same && paceHold(pace, more)) {
      const band = metric() ? [0.5 / KG, 0.7 / KG] : [1, 1.5], loss = -r;
      const inBand = m === 'lose' && loss >= band[0] - 0.05 && loss <= band[1] + 0.05;
      paceTxt = `${how} lately, so wait a week before ${more ? 'raising' : 'lowering'}.`;
      if (inBand) paceMore += ` That's already in your ${PACE().lose} range.`;
    }
  }
  box.innerHTML = `
    <div class="burn-n"><span class="num" id="burnNum">${r50(e.burn).toLocaleString()}</span><span class="u">kcal a day</span><button class="mi-b b-info" id="bInfoBtn" type="button" aria-expanded="${burnInfo}" aria-controls="bInfo" aria-label="How your real burn is worked out"><svg><use href="#i-info"/></svg></button></div>
    <div class="b-info-box" id="bInfo"${burnInfo ? '' : ' hidden'}>
      <p class="hint">Over the last ${e.days >= BURN_WINDOW ? '4 weeks' : `${e.days} days`} you ate about ${Math.round(e.intake).toLocaleString()} kcal a day and ${lossTxt} on your trend line. That works out to this daily burn, including your training.${e.skipped ? ' Your first 2 weeks of weigh-ins are left out, because early loss is mostly water.' : ''}</p>
      ${e.from && e.to ? `<p class="hint" id="bDates">Counts ${esc(burnDates(e))}, on every tab.</p>` : ''}
      ${paceMore ? `<p class="hint" id="bPaceMore">${esc(paceMore)}</p>` : ''}
      ${!same && pbClash(st.lo > T.calLo) ? `<p class="hint pb-clash" id="bPb">${esc(pbClash(true).txt)}</p>` : ''}
      <p class="hint">Only as accurate as your logging: days with forgotten snacks make your burn look lower than it is.</p>
    </div>
    ${paceTxt ? `<p class="hint" id="bPace">${esc(paceTxt)}</p>` : ''}
    <div class="suggest">
      <div><span class="k">${label}</span><span class="v">${lo.toLocaleString()}–${hi.toLocaleString()}<small>kcal</small></span></div>
      <div><span class="k">Your target now</span><span class="v">${T.calLo.toLocaleString()}–${T.calHi.toLocaleString()}<small>kcal</small></span></div>
    </div>
    ${st.capped && !same ? (st.rest < STEP_NEAR ? `<p class="hint" id="bStep">Going ${st.lo > T.calLo ? 'up' : 'down'} ${BURN_STEP} kcal gets you within ${st.rest} kcal of it, which is close enough.</p>`
      : `<p class="hint" id="bStep">That's a big change, so move there in steps: ${st.lo > T.calLo ? 'up' : 'down'} ${BURN_STEP} kcal now, then check again after a week of weigh-ins.</p>`) : ''}
    ${same ? '<p class="hint">Your target already matches. Nothing to change.</p>' : `<button class="btn" id="useBurn">Use ${st.lo.toLocaleString()}–${st.hi.toLocaleString()} as my target</button>`}`;
  $('bInfoBtn').onclick = () => { burnInfo = !burnInfo; $('bInfo').hidden = !burnInfo; $('bInfoBtn').setAttribute('aria-expanded', burnInfo); haptic(); };
  if ($('viewTrends').classList.contains('anim') || chartAnim) { const n = $('burnNum'); n._v = 0; animateNum(n, r50(e.burn), undefined, 800); }
  if ($('useBurn')) $('useBurn').onclick = () => {
    const old = { ...S.targets };
    S.targets = noEase({ ...S.targets, calLo: st.lo, calHi: st.hi, adjWk: weekStart(todayIso()) }); touchMeta(); renderAll();   // v89: counts as this week's change (v130: ends any ease)
    toast('Target updated', { label: 'Undo', fn: () => { S.targets = old; touchMeta(); renderAll(); } });
  };
}
function renderTrends() {
  const T = S.targets, to = todayIso(), from = shift(to, -(range - 1));
  const days = Array.from({ length: range }, (_, i) => shift(from, i));
  const arr = weightsArr(), inR = arr.filter(w => w.date >= from && w.date <= to);
  // weight
  const rate = trendRate(to, range);
  const now = avgBetween(arr, shift(to, -6), to);
  /* v71: the sign only shows when the rounded number isn't zero (no "−0.0") */
  const sgn = d => { const v = fW(Math.abs(d)); return (+v === 0 ? '' : d > 0 ? '+' : '−') + v; };
  $('tRate').textContent = rate == null ? '–' : sgn(rate);
  /* v113: the middle tile follows the range (Kan, 10 Nov: "I tried to see the average in the past 30 days but it's giving me the same number
     as the last 7 days"). 7 days: the 7-day average as before. 30 and 90: the average of the weigh-ins in that range, named by how far
     back they really go ("Avg since Oct 12" when the weigh-ins start later than the range). The goal date still uses the 7-day average. */
  $('tNowK').title = '';
  if (range < RATE_MIN_DAYS || !inR.length) { $('tNowK').textContent = '7-day avg'; $('tNow').textContent = now ? fW(now) : '–'; }
  else {
    const since = inR[0].date > shift(from, 3) && parseIso(inR[0].date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    $('tNowK').textContent = since ? `Since ${since}` : `${range}-day avg`;   // "Avg since Oct 1" wrapped in the tile on a phone
    $('tNow').textContent = fW(inR.reduce((a, w) => a + w.lb, 0) / inR.length);
    $('tNowK').title = `Average of your weigh-ins ${since ? `since ${since}` : `over the last ${range} days`}`;
  }
  /* v71: on the 7-day view the old Change compared two windows that almost fully overlap (it sat at 0.0), so it compares this
     week's average with the week before instead. 30 and 90 days are as before. */
  if (range < RATE_MIN_DAYS) {
    const wb = avgBetween(arr, shift(to, -13), shift(to, -7));
    $('tChangeK').textContent = 'Vs 7 days ago'; $('tChange').textContent = now != null && wb != null ? sgn(now - wb) : '–';
  } else {
    $('tChangeK').textContent = 'Change';
    $('tChange').textContent = inR.length >= 2 ? sgn(avgBetween(arr, shift(to, -6), to) - avgBetween(arr, inR[0].date, shift(inR[0].date, 6))) : '–';
  }
  /* v153 (Kan, 16 Dec: "Does this make any sense?" with −0.2 a week next to −2.5 vs 7 days ago): each weight number says what it
     compares. Vs 7 days ago is two 7-day averages; Change on 30/90 days is the first week's average vs the latest week's. */
  const chS = $('tChangeS'); chS.textContent = 'weekly avgs'; chS.hidden = $('tChange').textContent === '–';   // short enough for one line in the tile at 375 px
  /* v71: the rate always looks back at least 14 days, so on the 7-day view say so (otherwise 7 and 30 days look identical for no reason) */
  const src = $('tRateSrc'); src.hidden = rate == null;   // v153: on every tab, with its own window
  if (!src.hidden) src.textContent = `Rate from the last ${Math.max(range, RATE_MIN_DAYS)} days of weigh-ins`;
  $('tGoalK').textContent = T.goal ? `Reach ${fWs(T.goal)}` : 'Reach goal';
  const read = $('tRead'); read.className = 'status';
  const dir = mode() === 'lose' ? -1 : mode() === 'gain' ? 1 : 0;
  const reached = T.goal && now && ((dir < 0 && now <= T.goal) || (dir > 0 && now >= T.goal));
  /* v153: on the 7-day tab the advice reads the last 30 days (2 weeks is easily skewed by a few days of water, as Kan's early-December
     bump was: 14 days said −0.2 "slow, trim 200", 30 days said −0.6, a steady pace). The big number above stays the 14-day rate.
     Falls back to the 14-day rate until there are enough weigh-ins for 30. */
  const r30 = range < 30 ? trendRate(to, 30) : null, adv = r30 != null && fW(Math.abs(r30)) !== fW(Math.abs(rate ?? 0)) ? r30 : rate;
  const over = adv !== rate ? 'Over the last 30 days: ' : '', cap = x => over ? x.charAt(0).toLowerCase() + x.slice(1) : x;
  /* v126: the goal date is the same on every tab (Kan, 23 Nov: "seeing a different reach goal date on the 30 days weight trend will be
     confusing"; 7 days said Dec 15, 30 days Dec 7, 90 days another). It always comes from your latest pace, the last 14 days of
     weigh-ins (the 7-day tab's rate), and says so under the date. The tabs still change the rate and the line above it. */
  const etaRate = trendRate(to, RATE_MIN_DAYS), etaS = $('tEtaS'); etaS.hidden = true;
  const goalEta = () => {
    if (etaRate == null || !(dir * etaRate > 0.05)) { $('tEta').textContent = '–'; return; }
    const weeks = Math.abs(now - T.goal) / Math.abs(etaRate), eta = new Date(); eta.setDate(eta.getDate() + Math.round(weeks * 7));
    $('tEta').innerHTML = etaText(eta); etaS.hidden = false;
  };
  if (rate == null) { $('tEta').textContent = '–'; read.textContent = scale() === 'daily' ? `Weigh in most mornings. After about a week, your weekly rate${T.goal ? ' and goal date' : ''} show up here.`
      : scale() === 'weekly' ? `Weigh in once a week. After three weigh-ins, your weekly rate${T.goal ? ' and goal date' : ''} show up here.`
      : 'No weigh-ins yet. Your waist on the Today tab tracks progress without a scale.'; }
  else if (reached) {
    $('tEta').textContent = 'Reached'; read.className = 'status ok';
    read.textContent = `You've reached ${fWs(T.goal)} ${wU()} on your 7-day average. Switch to Maintaining in the You tab to hold it.`;
  }
  else if (dir === 0) {
    $('tEta').textContent = T.goal ? 'At goal' : '–';
    if (Math.abs(adv) <= 0.3) { read.className = 'status ok'; read.textContent = over + cap(`Holding steady at ${adv > 0 ? '+' : adv < 0 ? '−' : ''}${fW(Math.abs(adv))} ${wU()} a week. Nicely maintained.`); }
    else { read.className = 'status hi'; read.textContent = over + cap(`${adv < 0 ? 'Losing' : 'Gaining'} ${fW(Math.abs(adv))} ${wU()} a week. ${adv < 0 ? 'Add' : 'Trim'} about 200 kcal a day to hold steady.`); }
  } else {
    const towards = dir * adv;       // positive = moving toward goal (v153: the 30-day rate on the 7-day tab)
    goalEta();                       // v126: from the last 14 days on every tab
    if (towards > 0.05) {
      const r = Math.abs(adv), verb = dir < 0 ? 'Losing' : 'Gaining';
      const [slow, fast] = dir < 0 ? [0.5, 1.6] : [0.2, 0.8];
      const ate = recentIntake(), full = ate != null && (dir < 0 ? Math.round(ate) <= T.calLo : Math.round(ate) >= T.calHi);   // v76
      if (r < slow && full) read.textContent = over + cap(`${verb} ${fW(r)} ${wU()} a week, which is slow, but you're already eating about ${kc(ate)} kcal a day, ${dir < 0 ? 'at or under the low end' : 'at or over the top'} of your range. Give it another week of full logging before ${dir < 0 ? 'cutting further' : 'eating more'}.`);
      else if (r < slow) read.textContent = over + cap(`${verb} ${fW(r)} ${wU()} a week, which is slow. ${dir < 0 ? 'Trimming' : 'Adding'} about 200 kcal a day would speed it up.`);
      else if (r <= fast) { read.className = 'status ok'; read.textContent = over + cap(`${verb} ${fW(r)} ${wU()} a week, a steady pace${dir < 0 ? ' that protects your strength' : ' for lean gains'}.`); }
      else { read.className = 'status hi'; read.textContent = over + cap(`${verb} ${fW(r)} ${wU()} a week, on the fast side. ${dir < 0 ? 'Adding' : 'Trimming'} 200–300 kcal a day would ease the pace.`); }
    } else { read.className = 'status hi'; read.textContent = `Your weight isn't moving toward your goal over this range. Check that you're logging everything, and aim for the ${dir < 0 ? 'low' : 'high'} end of your calorie range.`; }
  }
  renderBurn(); renderMilestones(); safe(renderCheckin);
  $('tWeightChart').innerHTML = weightChart(from, to);
  $('tWHist').hidden = arr.length < 2; $('tCalHist').hidden = !firstLogDay();   // v55
  $('tShape').hidden = shapeDays('all').length < SHAPE_MIN;   // v80
  $('viewTrends').classList.toggle('anim', chartAnim); chartAnim = false;
  // calories + protein
  const tots = days.map(dayTotals), logged = tots.filter(Boolean);
  const avg = k => logged.length ? logged.reduce((a, t) => a + t[k], 0) / logged.length : null;
  const aK = avg('kcal'), aP = avg('pro');
  $('tCalAvg').textContent = aK ? `avg ${Math.round(aK).toLocaleString()} kcal` : '';
  $('tProAvg').textContent = aP ? `avg ${Math.round(aP)}g` : '';
  const empty = '<p class="empty">Days you log food will show up here.</p>';
  $('tCalChart').innerHTML = logged.length ? barChart(days, tots.map(t => t && t.kcal), {
    lo: T.calLo, hi: T.calHi, ticks: [1000, 2000, 3000, 4000], label: 'Daily calories',
    colorFor: (v, d) => { const D = dayT(d); return kcalOver(v, D) ? 'var(--warn)' : kcalIn(v, D) ? 'var(--protein)' : 'var(--accent)'; } }) : empty;
  $('tProChart').innerHTML = logged.length ? barChart(days, tots.map(t => t && t.pro), {
    line: T.protein, ticks: [50, 100, 150, 200, 250], label: 'Daily protein',
    colorFor: (v, d) => proHit(v, baseT(d)) ? 'var(--protein)' : 'var(--accent)' }) : empty;
  $('tCalNote').textContent = logged.length ? 'Green band is your cut range. Tap a bar to open that day.' : '';
  safe(() => renderFibChart(days)); safe(() => renderMacChart(days));
  $('tProNote').textContent = logged.length ? `Dashed line is your ${T.protein}g target.` : '';
  $('tProHist').hidden = !logged.length;   // v87
  const inRange = days.filter((d, i) => tots[i] && kcalIn(tots[i].kcal, dayT(d))).length, hit = days.filter((d, i) => tots[i] && proHit(tots[i].pro, baseT(d))).length;
  $('tDays').textContent = `last ${range} days`;
  $('tInRange').textContent = logged.length ? `${inRange}/${logged.length}` : '–';
  $('tProHit').textContent = logged.length ? `${hit}/${logged.length}` : '–';
  $('tLogged').textContent = `${logged.length}/${range}`;
  $('tWeighed').textContent = inR.length;
  safe(renderBodyFat);   // v151
}
/* v111: Trends on a laptop flows like two independent columns (Kan, 9 Nov: "a lot of real estate in the weight trend block on pc";
   "make everything align naturally"). Every card keeps its natural height and the next card moves up into the gap under the
   shorter one: the grid uses 4 px rows and each card spans as many as its height needs (FLOW_ROW + the 20 px gap). Phone untouched. */
const FLOW_ROW = 4, FLOW_GAP = 20;
let flowRO = null;
function trendsFlow() {
  const v = $('viewTrends'); if (!v) return;
  const kids = [...v.children];
  if (!WIDE_Q.matches || v.hidden) { kids.forEach(e => { e.style.gridRowEnd = ''; }); return; }
  kids.forEach(e => { if (e.hidden) { e.style.gridRowEnd = ''; return; }
    const h = e.getBoundingClientRect().height, n = Math.max(1, Math.ceil((h + FLOW_GAP) / FLOW_ROW));
    if (e.style.gridRowEnd !== `span ${n}`) e.style.gridRowEnd = `span ${n}`; });
  if (!flowRO && typeof ResizeObserver !== 'undefined') { flowRO = new ResizeObserver(() => requestAnimationFrame(trendsFlow)); }
  if (flowRO) kids.forEach(e => { if (!e._flowOn) { e._flowOn = 1; flowRO.observe(e); } });
}
WIDE_Q.addEventListener?.('change', () => safe(trendsFlow));
function showTab(t) {
  const changed = tab !== t; tab = t;
  $('viewToday').hidden = t !== 'today'; $('viewTrends').hidden = t !== 'trends'; $('viewYou').hidden = t !== 'you';
  if (changed) { replay({ today: $('viewToday'), trends: $('viewTrends'), you: $('viewYou') }[t], 'view-in'); if (t === 'trends') chartAnim = true; haptic(); }
  document.querySelectorAll('.tabbar button').forEach(b => b.dataset.tab === t ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  if (t === 'trends') { renderTrends(); safe(trendsFlow); }
  $('scroller').scrollTo(0, 0);
}
document.querySelector('.tabbar').onclick = e => { const b = e.target.closest('[data-tab]'); if (b) showTab(b.dataset.tab); };
$('range').onclick = e => {
  const b = e.target.closest('[data-r]'); if (!b) return;
  range = +b.dataset.r; [...$('range').children].forEach((c, i) => { c.setAttribute('aria-pressed', c === b); if (c === b) $('range').style.setProperty('--i', i); });
  chartAnim = true; haptic(); renderTrends();
};
$('viewTrends').addEventListener('click', e => {
  const r = e.target.closest('rect[data-day]');
  if (!r) { const c = e.target.closest('#tProChart,#tMacChart,#tFibChart');   // v87: the rest of the chart opens its full history
    if (c && c.querySelector('svg')) openNutHistory({ tProChart: 'pro', tMacChart: 'mac', tFibChart: 'fib' }[c.id]); return; }
  day = r.dataset.day; showTab('today'); renderDay(); renderTotals(); renderRows();
});

/* =================== MILESTONES =================== */
const MS_STREAKS = [3, 7, 14, 30, 60, 100], PRO_STREAKS = [7, 30];
function runLength(test) {             // consecutive days ending today (or yesterday, if today isn't done yet)
  let d = todayIso(); if (!test(d)) d = shift(d, -1);
  let n = 0; while (n < 1000 && test(d)) { n++; d = shift(d, -1); }
  return n;
}
const logStreak = () => runLength(d => entriesFor(d).length > 0);
const proStreak = () => runLength(d => { const t = dayTotals(d); return !!t && proHit(t.pro, baseT(d)); });
function trendNow() {
  const t = todayIso(), w = weightsArr().filter(x => x.date >= shift(t, -6));
  if (w.length >= 3) return w.reduce((a, x) => a + x.lb, 0) / w.length;
  if (scale() !== 'daily') { const r = weightsArr().filter(x => x.date >= shift(t, -13)); if (r.length) return r[r.length - 1].lb; }   // weekly: latest weigh-in
  return null;
}
function waistProgress() { const z = waistArr(); return z.length >= 2 ? { first: z[0].v, now: z[z.length - 1].v, prog: toL(z[0].v - z[z.length - 1].v) } : null; }   // prog in inches or cm
const waistStep = () => metric() ? 2 : 1;
const waistName = k => metric() ? `Waist down ${k} cm` : `Waist down ${k} inch${k > 1 ? 'es' : ''}`;
const startW = () => S.startWeight ?? weightsArr()[0]?.lb ?? null;
const stepLb = () => metric() ? (mode() === 'gain' ? 1 : 2) : (mode() === 'gain' ? 2.5 : 5);   // in display units
function weightProgress() {
  const now = trendNow(), s = startW(), m = mode();
  if (now == null || s == null || m === 'maintain') return null;
  const dir = m === 'lose' ? -1 : 1;
  // progress in display units (lb or kg)
  return { now, s, dir, prog: toW((now - s) * dir), total: S.targets.goal ? toW((S.targets.goal - s) * dir) : null };
}
function earnedNow() {
  const out = [], m = mode(), T = S.targets;
  if (Object.keys(S.log).some(d => entriesFor(d).length)) out.push({ id: 'first-log', title: 'First food logged', sub: 'The hardest part is starting. Keep it going tomorrow.' });
  if (weightsArr().length) out.push({ id: 'first-weigh', title: 'First weigh-in', sub: 'Your trend line starts here. Weigh in each morning.' });
  const ls = logStreak();
  MS_STREAKS.forEach(n => { if (ls >= n) out.push({ id: 'streak-' + n, title: `${n}-day logging streak`, sub: `You've logged food ${n} days in a row.` }); });
  const ps = proStreak();
  PRO_STREAKS.forEach(n => { if (ps >= n) out.push({ id: 'protein-' + n, title: `Protein goal ${n} days running`, sub: `${T.protein}g or more every day for ${n} days.` }); });
  const wp = weightProgress();
  { const sh = scaleHit(wp); if (sh) out.push(sh); }   // v120: the first time the scale shows the goal, before the average gets there
  if (wp) {
    const step = stepLb(), u = wU(), toGo = T.goal ? ` · ${fW(Math.abs(wp.now - T.goal))} ${u} to go` : '';
    for (let k = step; k <= wp.prog + 1e-9; k += step)
      out.push({ id: metric() ? `w-${m}-kg-${k}` : `w-${m}-${k}`, title: `${m === 'lose' ? 'Down' : 'Up'} ${k} ${u}`, sub: `Your average is ${fW(wp.now)} ${u}${toGo}.` });
    if (wp.total != null && wp.total >= 4) {
      if (wp.prog >= wp.total / 2) out.push({ id: `half-${m}-${T.goal}`, title: `Halfway to ${fWs(T.goal)} ${wU()}`, sub: `${Math.max(0, wp.total - wp.prog).toFixed(1)} ${wU()} to go. Keep going.` });
      if (wp.prog >= wp.total) out.push({ id: `goal-${m}-${T.goal}`, title: `Goal reached: ${fWs(T.goal)} ${wU()}`, sub: 'Today has a “What’s next?” card: keep going, maintain or build. Or change it any time in You → Goal.' });
    }
  }
  if (waistArr().length) out.push({ id: 'first-waist', title: 'First waist measurement', sub: 'Measure again in a week or two to see it move.' });
  const zp = waistProgress();
  if (zp && m === 'lose') for (let k = waistStep(); k <= zp.prog + 1e-9; k += waistStep())
    out.push({ id: metric() ? `waist-down-cm-${k}` : `waist-down-${k}`, title: waistName(k), sub: `From ${fmtIn(zp.first)} to ${fmtIn(zp.now)}. That's fat coming off.` });
  if (m === 'maintain' && T.goal) {
    const t = todayIso(), w = weightsArr().filter(x => x.date >= shift(t, -13));
    if (w.length >= 7 && (parseIso(t) - parseIso(w[0].date)) / 864e5 >= 10 && w.every(x => Math.abs(x.lb - T.goal) <= 2.5))
      out.push({ id: `hold-14-${T.goal}`, title: 'Held steady for 2 weeks', sub: `Every weigh-in within ${metric() ? '1.1 kg' : '2.5 lb'} of ${fWs(T.goal)} ${wU()}.` });
  }
  return out;
}
/* v120 (Kan, 16 Nov: "the day I weigh in at 198, will the app tell me I've reached my goal or wait till the trend line gets there?"):
   the goal counts on the 7-day average (as before), and the first weigh-in at or past the goal gets its own moment. Only for a weigh-in
   in the last 7 days, while the average isn't there yet, and only when you started on the other side of the goal. */
function scaleHit(wp) {
  const T = S.targets, m = mode(), s = startW();
  if (!T.goal || (m !== 'lose' && m !== 'gain') || s == null) return null;
  const dir = m === 'lose' ? -1 : 1;
  if ((T.goal - s) * dir <= 0) return null;
  if (wp && wp.total != null && wp.prog >= wp.total - 1e-9) return null;
  const t = todayIso(), hit = weightsArr().find(x => x.date >= shift(t, -6) && x.date <= t && (x.lb - T.goal) * dir >= -1e-9);
  if (!hit) return null;
  const u = wU(), g = `${fWs(T.goal)} ${u}`, now = trendNow();
  return { id: `scale-${m}-${T.goal}`, title: `${g} on the scale`, sub: `The first time you’ve weighed in at ${g} or ${m === 'lose' ? 'under' : 'over'}. `
    + (now != null ? `Your 7-day average is ${fW(now)} ${u}. ` : '') + 'Goal reached counts once your average gets there too.' };
}
let msBusy = false, msSilent = false;
const celQueue = [];
function checkMilestones(silent) {
  if (msBusy) return; msBusy = true;
  try {
    const got = earnedNow().filter(x => !S.milestones[x.id]);
    if (!got.length) return;
    const d = todayIso();
    got.forEach(x => { S.milestones[x.id] = { d, t: x.title }; });
    touchMeta();
    if (!silent && !msSilent) { celQueue.push(...got.slice(-2)); setTimeout(showNextCel, 450); }
    if (tab === 'trends') renderMilestones();
  } finally { msBusy = false; }
}
function showNextCel() {
  const c = $('celebrate'); if (!c.hidden || !celQueue.length) return;
  const x = celQueue.shift();
  $('celTitle').textContent = x.title; $('celSub').textContent = x.sub;
  c.hidden = false; requestAnimationFrame(() => requestAnimationFrame(() => c.classList.add('in')));
  haptic(); confetti();
}
$('celOk').onclick = () => {
  const c = $('celebrate'); c.classList.remove('in');
  setTimeout(() => { c.hidden = true; showNextCel(); if (c.hidden && adjPending) setTimeout(() => safe(adjCheck), 500); }, 320);
};
function confetti() {
  if (REDUCED) return;
  const cv = $('confetti'), ctx = cv.getContext('2d'), dpr = Math.min(2, devicePixelRatio || 1);
  cv.width = innerWidth * dpr; cv.height = innerHeight * dpr; ctx.scale(dpr, dpr);
  const cs = getComputedStyle(document.documentElement);
  const cols = ['--accent', '--protein', '--ring-cal', '--ring-pro', '--warn'].map(v => cs.getPropertyValue(v).trim()).filter(Boolean);
  const P = Array.from({ length: 130 }, () => ({
    x: innerWidth / 2 + (Math.random() - .5) * 60, y: innerHeight * .42,
    vx: (Math.random() - .5) * 11, vy: -Math.random() * 13 - 4, r: Math.random() * 6 + 4,
    a: Math.random() * 6.3, va: (Math.random() - .5) * .35, c: cols[Math.floor(Math.random() * cols.length)],
  }));
  const t0 = performance.now();
  const frame = now => {
    const t = now - t0; ctx.clearRect(0, 0, innerWidth, innerHeight);
    P.forEach(p => { p.vy += .32; p.vx *= .99; p.x += p.vx; p.y += p.vy; p.a += p.va;
      ctx.save(); ctx.globalAlpha = Math.max(0, 1 - t / 2200); ctx.translate(p.x, p.y); ctx.rotate(p.a);
      ctx.fillStyle = p.c; ctx.fillRect(-p.r / 2, -p.r / 4, p.r, p.r / 2); ctx.restore(); });
    if (t < 2200) requestAnimationFrame(frame); else ctx.clearRect(0, 0, innerWidth, innerHeight);
  };
  requestAnimationFrame(frame);
}
let msAll = false;
function renderMilestones() {
  const box = $('msBody'); if (!box) return;
  const list = Object.entries(S.milestones || {}).map(([id, v]) => ({ id, ...v })).sort((x, y) => (x.d < y.d ? 1 : x.d > y.d ? -1 : 0));
  $('msCount').textContent = list.length ? `${list.length} earned` : '';
  const nexts = [];
  const wp = weightProgress(), step = stepLb();
  if (wp) {
    const k = Math.floor(Math.max(0, wp.prog) / step + 1e-9) * step + step;
    const capped = wp.total != null && wp.total > 0 && k > wp.total;
    const label = capped ? `Goal: ${fWs(S.targets.goal)} ${wU()}` : `${mode() === 'lose' ? 'Down' : 'Up'} ${k} ${wU()}`;
    const left = capped ? wp.total - wp.prog : k - wp.prog;
    nexts.push({ label, meta: `${Math.max(0, left).toFixed(1)} ${wU()} to go`, frac: 1 - Math.max(0, left) / step });
  } else if (mode() !== 'maintain' && scale() !== 'none') nexts.push({ label: 'Weight milestones', meta: scale() === 'daily' ? 'Weigh in 3 mornings this week to start' : 'Log a weigh-in to start', frac: scale() === 'daily' ? Math.min(1, weightsArr().filter(x => x.date >= shift(todayIso(), -6)).length / 3) : 0 });
  if (mode() === 'lose' && (scale() === 'none' || waistArr().length)) {
    const zp = waistProgress();
    if (!zp) nexts.push({ label: 'Waist milestones', meta: waistArr().length ? 'Measure again in a week or two' : 'Log your waist to start', frac: waistArr().length ? 0.5 : 0 });
    else { const st = waistStep(), k = Math.floor(Math.max(0, zp.prog) / st + 1e-9) * st + st, left = k - zp.prog;
      nexts.push({ label: waistName(k), meta: `${metric() ? left.toFixed(1) + ' cm' : left.toFixed(2).replace(/0$/, '') + '″'} to go`, frac: 1 - left / st }); }
  }
  const ls = logStreak(), ns = MS_STREAKS.find(n => n > ls);
  if (ns) nexts.push({ label: `${ns}-day logging streak`, meta: `${ns - ls} day${ns - ls > 1 ? 's' : ''} to go`, frac: ls / ns });
  const shown = msAll ? list : list.slice(0, 4);
  box.innerHTML = `
    ${nexts.length ? `<div class="ms-next">${nexts.map(n => `<div><div class="ms-nh"><span>Next: ${esc(n.label)}</span><b>${esc(n.meta)}</b></div><div class="prog"><i style="width:${Math.round(Math.max(0.03, Math.min(1, n.frac)) * 100)}%"></i></div></div>`).join('')}</div>` : ''}
    ${list.length ? `<div class="ms-list">${shown.map(m => `<div class="ms-item"><span class="ms-ic"><svg><use href="#i-medal"/></svg></span><span class="ms-t">${esc(m.t)}</span><span class="ms-d">${parseIso(m.d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span></div>`).join('')}</div>
      ${list.length > 4 ? `<button class="btn ghost" id="msMore">${msAll ? 'Show fewer' : `Show all ${list.length}`}</button>` : ''}`
      : '<p class="empty">Log food and weigh in to earn your first milestone.</p>'}`;
  if ($('msMore')) $('msMore').onclick = () => { msAll = !msAll; renderMilestones(); };
}

/* =================== FIRST-RUN SETUP =================== */
const OB = { units: 'imperial', scale: 'daily', sex: 'male', age: '', hu: 'ft', cm: '', ft: '', inch: '', lb: '', act: 'active', goal: 'lose', goalLb: '' };
const ACTS = [
  ['low', 'Mostly sitting', 'Desk job, little exercise', 1.2],
  ['light', 'Lightly active', 'On your feet some, or 1–2 workouts a week', 1.375],
  ['active', 'Active', 'Train 3–5 times a week', 1.55],
  ['very', 'Very active', 'Hard training 6+ days, or a physical job', 1.725],
];
function obSeg(id, opts, val) { return `<div class="seg2" id="${id}">${opts.map(([v, l]) => `<button type="button" data-v="${v}" aria-pressed="${v === val}">${l}</button>`).join('')}</div>`; }
function showOnboarding(step = 1) {
  const o = $('onboard'), b = $('obBody');
  if (o.hidden) { o.hidden = false; requestAnimationFrame(() => o.classList.add('in')); }
  if (step === 1) {
    b.innerHTML = `<div class="ob-hero"><span class="ob-mark" aria-hidden="true"></span><h1>Cut Log</h1>
        <p>Track calories and protein in seconds. Scan a barcode, snap a label, or tap a saved meal, and see your real weight trend.</p></div>
      <div class="ob-actions"><button class="btn" id="obStart">Get started</button>
      ${window.FIREBASE_CONFIG?.apiKey ? '<button class="btn ghost" id="obSignIn">I already have an account</button>' : ''}</div>`;
    $('obStart').onclick = () => showOnboarding(2);
    if ($('obSignIn')) $('obSignIn').onclick = () => openAccount();
  }
  if (step === 2) {
    b.innerHTML = `<div class="ob-step"><span class="ob-n">Step 1 of 2</span><h2>About you</h2><p class="hint">Your age, height and sex are used once to suggest your starting targets and aren't saved. (If you turn on body fat in Trends later, your height and sex are saved for it.)</p></div>
      <div class="ob-form">
        <label>Units ${obSeg('obUnits', [['imperial', 'lb · ft · in'], ['metric', 'kg · cm']], OB.units)}</label>
        <label>Your first name<input id="obName" maxlength="30" value="${esc(OB.name || '')}" placeholder="What should the app call you?" autocomplete="given-name"></label>
        <label>Sex (for the calorie formula)${obSeg('obSex', [['male', 'Male'], ['female', 'Female']], OB.sex)}</label>
        <label>Age<input id="obAge" type="number" inputmode="numeric" min="14" max="100" value="${OB.age}" placeholder="e.g. 27"></label>
        <label>Height ${obSeg('obHu', [['ft', 'ft / in'], ['cm', 'cm']], OB.hu)}
          <div class="grid2" id="obFt" ${OB.hu === 'cm' ? 'hidden' : ''}><input id="obFeet" type="number" inputmode="numeric" placeholder="ft" value="${OB.ft}" aria-label="Feet"><input id="obIn" type="number" inputmode="decimal" placeholder="in" value="${OB.inch}" aria-label="Inches"></div>
          <input id="obCm" type="number" inputmode="decimal" placeholder="cm" value="${OB.cm}" aria-label="Centimetres" ${OB.hu === 'ft' ? 'hidden' : ''}></label>
        <label>Current weight (${OB.units === 'metric' ? 'kg' : 'lb'})<input id="obLb" type="number" inputmode="decimal" step="0.1" value="${OB.lb}" placeholder="${OB.units === 'metric' ? 'e.g. 84' : 'e.g. 185'}"></label>
        <button type="button" class="linkbtn est-open" id="obEstBtn">Don't know your weight? Estimate it</button><div id="obEst" hidden></div>
        <div class="ob-label">How active are you?</div>
        <div class="ob-cards" id="obAct">${ACTS.map(([v, t, s]) => `<button type="button" class="ob-card" data-v="${v}" aria-pressed="${v === OB.act}"><strong>${t}</strong><span>${s}</span></button>`).join('')}</div>
        <label>Your goal ${obSeg('obGoal', [['lose', 'Lose fat'], ['maintain', 'Maintain'], ['gain', 'Build']], OB.goal)}</label>
        <label>How often can you weigh yourself? ${obSeg('obScale', [['daily', 'Every morning'], ['weekly', 'Once a week'], ['none', 'No scale']], OB.scale)}</label>
        <label id="obGoalW" ${OB.goal === 'maintain' ? 'hidden' : ''}>Goal weight (${OB.units === 'metric' ? 'kg' : 'lb'})<input id="obGoalLb" type="number" inputmode="decimal" step="0.1" value="${OB.goalLb}" placeholder="${OB.units === 'metric' ? 'e.g. 79' : 'e.g. 175'}"></label>
        <p class="err" id="obErr" hidden></p>
      </div>
      <div class="ob-actions"><button class="btn" id="obNext">See my targets</button><button class="btn ghost" id="obBack">Back</button></div>`;
    const seg = (id, key, after) => $(id).onclick = e => { const t = e.target.closest('[data-v]'); if (!t) return; OB[key] = t.dataset.v; haptic();
      [...$(id).children].forEach(c => c.setAttribute('aria-pressed', c === t)); after && after(); };
    const keep = () => { OB.name = $('obName').value.trim(); OB.age = $('obAge').value; OB.ft = $('obFeet').value; OB.inch = $('obIn').value; OB.cm = $('obCm').value; OB.lb = $('obLb').value; OB.goalLb = $('obGoalLb').value; };
    seg('obSex', 'sex'); seg('obHu', 'hu', () => { $('obFt').hidden = OB.hu === 'cm'; $('obCm').hidden = OB.hu === 'ft'; });
    seg('obGoal', 'goal', () => { $('obGoalW').hidden = OB.goal === 'maintain'; });
    seg('obAct', 'act'); seg('obScale', 'scale');
    seg('obUnits', 'units', () => { keep(); OB.hu = OB.units === 'metric' ? 'cm' : 'ft'; showOnboarding(2); });
    $('obBack').onclick = () => { keep(); showOnboarding(1); };
    $('obEstBtn').onclick = () => { haptic(); $('obEstBtn').hidden = true; $('obEst').hidden = false;
      estBox($('obEst'), 'ob', () => { keep(); return { metric: OB.units === 'metric', sex: OB.sex, cm: OB.hu === 'cm' ? +OB.cm : (+OB.ft * 12 + (+OB.inch || 0)) * 2.54 }; },
        est => { OB.est = est; $('obLb').value = OB.units === 'metric' ? Math.round(est.mid * KG * 10) / 10 : est.mid; OB.lb = $('obLb').value; replay($('obLb'), 'fade-in'); });
      replay($('obEst'), 'fade-in'); };
    $('obNext').onclick = () => {
      keep();
      const toLb = v => OB.units === 'metric' ? v / KG : v;
      const cm = OB.hu === 'cm' ? +OB.cm : (+OB.ft * 12 + (+OB.inch || 0)) * 2.54, lb = toLb(+OB.lb), age = +OB.age, g = toLb(+OB.goalLb);
      const err = m => { $('obErr').textContent = m; $('obErr').hidden = false; };
      if (!(age >= 14 && age <= 100)) return err('Enter your age.');
      if (!(cm >= 120 && cm <= 230)) return err('Enter your height.');
      const unitName = OB.units === 'metric' ? 'kilograms' : 'pounds';
      if (!(lb >= 80 && lb <= 600)) return err(`Enter your current weight in ${unitName}.`);
      if (OB.goal !== 'maintain' && !(g >= 80 && g <= 600)) return err(`Enter your goal weight in ${unitName}.`);
      if (OB.goal === 'lose' && g >= lb) return err('For fat loss, your goal weight should be below your current weight.');
      if (OB.goal === 'gain' && g <= lb) return err('To build, your goal weight should be above your current weight.');
      OB.calc = suggestTargets(cm, lb, age, g);
      showOnboarding(3);
    };
  }
  if (step === 3) {
    const c = OB.calc;
    b.innerHTML = `<div class="ob-step"><span class="ob-n">Step 2 of 2</span><h2>Your starting targets</h2>
        <p class="hint">Based on an estimated burn of about ${c.tdee.toLocaleString()} kcal a day. Adjust anything you like.</p>
        ${estUsed() ? `<p class="est-note">Your weight is an estimate, so treat these as a starting point. Weigh in once in the next two weeks (a pharmacy, gym or a friend's scale) and log it; the app will remind you.</p>` : ''}</div>
      <div class="ob-sum"><div><span class="num">${c.lo.toLocaleString()}–${c.hi.toLocaleString()}</span><small>kcal a day</small></div><div class="pro"><span class="num">${c.pro}g</span><small>protein</small></div></div>
      <div class="ob-form grid2">
        <label>Calories low<input id="obLo" type="number" inputmode="numeric" value="${c.lo}"></label>
        <label>Calories high<input id="obHi" type="number" inputmode="numeric" value="${c.hi}"></label>
        <label>Protein (g)<input id="obPro" type="number" inputmode="numeric" value="${c.pro}"></label>
        <label>Goal weight (${OB.units === 'metric' ? 'kg' : 'lb'})<input id="obG" type="number" inputmode="decimal" step="0.1" value="${c.goalShown}"></label>
      </div>
      <p class="hint">${OB.goal === 'lose' ? `This aims for about ${OB.units === 'metric' ? '0.5–0.7 kg' : '1–1.5 lb'} a week. ` : OB.goal === 'gain' ? `This aims for a slow, lean gain of about ${OB.units === 'metric' ? '0.25 kg' : '0.5 lb'} a week. ` : ''}After about 4 weeks of logging and weighing in, the "Your real burn" card on Trends works out your actual burn from your own data and can fine-tune these.</p>
      <div class="ob-diet" id="obDiet"><button type="button" class="linkbtn" id="obDietBtn"${OB.dietOpen ? ' hidden' : ''}>Any foods you avoid? Add allergies or a diet</button><div id="obDietBox"${OB.dietOpen ? '' : ' hidden'}>${dtPickerHtml(OB.diet ||= { avoid: [], own: [] })}</div></div>
      <p class="err" id="obErr" hidden></p>
      <div class="ob-actions"><button class="btn" id="obDone">Start logging</button><button class="btn ghost" id="obBack">Back</button></div>`;
    $('obBack').onclick = () => showOnboarding(2);
    dtWire($('obDietBox'), OB.diet);   // v131: foods you avoid, optional (Today asks later if skipped)
    $('obDietBtn').onclick = () => { haptic(); OB.dietOpen = true; $('obDietBtn').hidden = true; $('obDietBox').hidden = false; replay($('obDietBox'), 'fade-in'); };
    $('obDone').onclick = () => {
      const lo = +$('obLo').value, hi = +$('obHi').value, pr = +$('obPro').value, g = OB.units === 'metric' ? Math.round(+$('obG').value / KG * 100) / 100 : r1(+$('obG').value);
      if (!(lo > 0 && hi >= lo && pr > 0 && g > 0)) { $('obErr').textContent = 'Check the numbers: the low calories must be below the high.'; $('obErr').hidden = false; return; }
      S.targets = { calLo: lo, calHi: hi, protein: pr, goal: g, mode: OB.goal };
      if (OB.diet?.touched) S.targets.diet = dtClean(OB.diet);   // v131
      S.units = OB.units || 'imperial';
      const guessed = estUsed();
      S.name = (OB.name || '').slice(0, 30); S.startWeight = guessed ? null : rW(OB.calc.lbNow); S.scale = OB.scale || 'daily';
      if (guessed) saveEst(OB.est); else clearEst();     // an estimate is never a starting weight (milestones count from a real weigh-in)
      S.onboarded = true; S.msInit = true; if (!Sync.user) S.metaUnsynced = true;
      touchMeta(); hideOnboarding(); renderAll(); haptic();
      const hi5 = S.name ? `, ${S.name}` : '';
      setTimeout(() => toast(Sync.user || !window.FIREBASE_CONFIG?.apiKey ? `You're set${hi5}. Log your first food.` : `You're set${hi5}. Tap the pill to sync.`), 400);
      shmAfterSetup();   // v133: a shared meal that was waiting
    };
  }
  replay(b, 'swap-in'); $('onboard').scrollTop = 0;
}
function suggestTargets(cm, lb, age, goalLb) {
  const tdee = mifflinTdee(OB.sex, age, cm, lb, OB.act), floor = OB.sex === 'male' ? 1500 : 1200;
  let lo, hi;
  if (OB.goal === 'lose') { lo = tdee - 750; hi = tdee - 500; }
  else if (OB.goal === 'gain') { lo = tdee + 200; hi = tdee + 400; }
  else { lo = tdee - 150; hi = tdee + 150; }
  lo = Math.max(floor, Math.round(lo / 50) * 50); hi = Math.max(lo + 100, Math.round(hi / 50) * 50);
  const goal = OB.goal === 'maintain' ? lb : goalLb;          // in lb
  const pro = Math.min(250, Math.max(90, Math.round((OB.goal === 'lose' ? goal : lb) * 0.8 / 5) * 5));
  const shown = v => String(Math.round((OB.units === 'metric' ? v * KG : v) * 10) / 10);
  return { tdee, lo, hi, pro, goal, goalShown: shown(goal), lbNow: lb };
}
function hideOnboarding() {
  const o = $('onboard'); if (o.hidden) return;
  o.classList.remove('in'); setTimeout(() => { o.hidden = true; }, 380);
}

/* =================== GOAL SUGGESTIONS (inside the Goal edit form) ===================
   Once Trends has about 2 weeks of data, suggestions come from your real burn.
   Before that, 4 quick answers (sex, age, height, activity) give an estimate.
   Those answers live in memory for this visit only and are never saved or synced. */
const GS = { sex: 'male', age: '', ft: '', inch: '', cm: '', lb: '', act: 'active', open: false, calc: null };
const GOAL_DELTA = { lose: [-750, -500], maintain: [-150, 150], gain: [200, 400] };
function mifflinTdee(sex, age, cm, lb, act) {
  const kg = lb * 0.4536, f = ACTS.find(a => a[0] === act)[3];
  const bmr = 10 * kg + 6.25 * cm - 5 * age + (sex === 'male' ? 5 : -161);
  return Math.round(bmr * f / 50) * 50;
}
function loggedLb() {                 // best guess at today's weight from what's logged (lb)
  const n = trendNow(); if (n != null) return n;
  const t = todayIso(), recent = weightsArr().filter(w => w.date >= shift(t, -30) && w.date <= t);
  if (recent.length) return recent[recent.length - 1].lb;
  return S.startWeight ?? null;
}
const currentLb = () => loggedLb() ?? GS.lbLb ?? null;
const pendingMode = () => $('pMode').dataset.pending || mode();
function formGoalLb() { const v = parseFloat($('tGoal').value); return v > 0 ? fromW(v) : null; }
function goalSuggestion(m) {
  const e = estimateBurn();
  let burn, src, floor = 1200;
  if (e.ready) { burn = e.burn; src = 'burn'; }
  else if (GS.calc) { burn = GS.calc.tdee; src = 'formula'; floor = GS.calc.sex === 'male' ? 1500 : 1200; }
  else return null;
  const [dLo, dHi] = GOAL_DELTA[m];
  const lo = Math.max(floor, r50(burn + dLo)), hi = Math.max(lo + 100, r50(burn + dHi));
  return { burn, src, lo, hi };
}
function suggestPro(m, cur, goal) {
  const base = m === 'lose' && goal ? goal : cur;
  return base ? Math.min(250, Math.max(90, Math.round(base * 0.8 / 5) * 5)) : null;
}
function roughDate(d) {
  const n = d.getDate(), mo = d.toLocaleDateString(undefined, { month: 'long' });
  const far = (d - new Date()) / 864e5 > 300 ? ` ${d.getFullYear()}` : '';
  return (n <= 10 ? `early ${mo}` : n <= 20 ? `mid-${mo}` : `late ${mo}`) + far;
}
function goalEta(m, cur, goal, sug) {
  if (m === 'maintain') return cur ? `This should hold your weight steady around ${fWs(cur)} ${wU()}.` : '';
  if (cur == null || !goal) return '';
  if (m === 'lose' ? goal >= cur : goal <= cur) return '';
  const perWeek = Math.abs(sug.burn - (sug.lo + sug.hi) / 2) * 7 / KCAL_PER_LB;   // lb a week
  if (perWeek < 0.05) return '';
  const d = new Date(); d.setDate(d.getDate() + Math.round(Math.abs(cur - goal) / perWeek * 7));
  return `At about ${fW(perWeek)} ${wU()} a week, you'd reach ${fWs(goal)} ${wU()} around ${roughDate(d)}.`;
}
function goalWarning(m, cur, goal) {
  if (cur == null || !goal) return '';
  const c = `${fWs(cur)} ${wU()}`;
  if (m === 'lose' && goal >= cur) return `Your goal weight isn't below your current weight (about ${c}). For Cutting, set a lower goal.`;
  if (m === 'gain' && goal <= cur) return `Your goal weight isn't above your current weight (about ${c}). For Building, set a higher goal.`;
  if (m === 'maintain' && Math.abs(goal - cur) > 5) return `Maintaining holds you near your current weight (about ${c}), but your goal is ${fW(Math.abs(goal - cur))} ${wU()} away. Set it close to ${c}, or pick ${goal < cur ? 'Cutting' : 'Building'}.`;
  return '';
}
function renderGoalSuggest() {
  const box = $('gSug'); if (!box || $('goalForm').hidden) return;
  const m = pendingMode(), cur = currentLb(), goal = formGoalLb();
  const w = goalWarning(m, cur, goal); $('gWarn').textContent = w; $('gWarn').hidden = !w;
  const sug = goalSuggestion(m);
  const head = `<div class="gsug-h"><b>Suggested for ${MODES[m]}</b>${sug ? `<span class="gsug-src${sug.src === 'burn' ? ' ok' : ''}">${sug.src === 'burn' ? 'Real burn' : 'Estimate'}</span>` : ''}</div>`;
  if (!sug && !GS.open) {
    box.innerHTML = `${head}<p class="hint">Your real burn on Trends takes about 4 weeks of logging and weigh-ins. Until then, answer 4 quick questions for an estimate. Nothing is saved.</p>
      <button type="button" class="btn ghost" id="gsAsk">Suggest targets for me</button>`;
    $('gsAsk').onclick = () => { GS.open = true; haptic(); renderGoalSuggest(); replay($('gSug'), 'fade-in'); };
    return;
  }
  if (!sug) {
    const needW = loggedLb() == null;
    const hIn = metric() ? `<input id="gsCm" type="number" inputmode="decimal" placeholder="cm" value="${esc(GS.cm)}" aria-label="Height in centimetres">`
      : `<div class="grid2"><input id="gsFt" type="number" inputmode="numeric" placeholder="ft" value="${esc(GS.ft)}" aria-label="Feet"><input id="gsIn" type="number" inputmode="decimal" placeholder="in" value="${esc(GS.inch)}" aria-label="Inches"></div>`;
    box.innerHTML = `${head}<p class="hint">Used once for this estimate and not saved.</p>
      <div class="gsug-q">
        <label>Sex (for the calorie formula)${obSeg('gsSex', [['male', 'Male'], ['female', 'Female']], GS.sex)}</label>
        <label>Age<input id="gsAge" type="number" inputmode="numeric" min="14" max="100" value="${esc(GS.age)}" placeholder="e.g. 27"></label>
        <label>Height${hIn}</label>
        ${needW ? `<label>Current weight (${wU()})<input id="gsLb" type="number" inputmode="decimal" step="0.1" value="${esc(GS.lb)}" placeholder="${metric() ? 'e.g. 84' : 'e.g. 185'}"></label>
          <button type="button" class="linkbtn est-open" id="gsEstBtn">Don't know your weight? Estimate it</button><div id="gsEst" hidden></div>` : ''}
        <div class="ob-label">How active are you?</div>
        <div class="ob-cards" id="gsAct">${ACTS.map(([v, t, s]) => `<button type="button" class="ob-card" data-v="${v}" aria-pressed="${v === GS.act}"><strong>${t}</strong><span>${s}</span></button>`).join('')}</div>
        <p class="err" id="gsErr" hidden></p>
        <button type="button" class="btn" id="gsGo">Show my suggestion</button>
      </div>`;
    const keep = { gsAge: 'age', gsCm: 'cm', gsFt: 'ft', gsIn: 'inch', gsLb: 'lb' };   // typed answers survive a redraw
    Object.entries(keep).forEach(([id, k]) => { if ($(id)) $(id).oninput = () => { GS[k] = $(id).value; }; });
    const seg = (id, k) => $(id).onclick = e => { const t = e.target.closest('[data-v]'); if (!t) return; GS[k] = t.dataset.v; haptic();
      [...$(id).children].forEach(c => c.setAttribute('aria-pressed', c === t)); };
    seg('gsSex', 'sex'); seg('gsAct', 'act');
    if ($('gsEstBtn')) $('gsEstBtn').onclick = () => { haptic(); $('gsEstBtn').hidden = true; $('gsEst').hidden = false;
      estBox($('gsEst'), 'gs', () => ({ metric: metric(), sex: GS.sex, cm: metric() ? +GS.cm : (+GS.ft * 12 + (+GS.inch || 0)) * 2.54 }),
        est => { $('gsLb').value = metric() ? Math.round(est.mid * KG * 10) / 10 : est.mid; GS.lb = $('gsLb').value; saveEst(est); replay($('gsLb'), 'fade-in'); }); };
    $('gsGo').onclick = () => {
      const err = t => { $('gsErr').textContent = t; $('gsErr').hidden = false; };
      const age = +GS.age, cm = metric() ? +GS.cm : (+GS.ft * 12 + (+GS.inch || 0)) * 2.54;
      if (!(age >= 14 && age <= 100)) return err('Enter your age.');
      if (!(cm >= 120 && cm <= 230)) return err('Enter your height.');
      if (needW) { const lb = fromW(+GS.lb); if (!(lb >= 80 && lb <= 600)) return err(`Enter your current weight in ${metric() ? 'kilograms' : 'pounds'}.`); GS.lbLb = lb; }
      GS.calc = { tdee: mifflinTdee(GS.sex, age, cm, currentLb(), GS.act), sex: GS.sex };
      GS.open = false; haptic(); renderGoalSuggest(); replay($('gSug'), 'fade-in');
    };
    return;
  }
  const pro = suggestPro(m, cur, goal), eta = goalEta(m, cur, goal, sug);
  const L = +$('tLo').value, H = +$('tHi').value, P = +$('tPro').value, T = S.targets;
  const filled = L === sug.lo && H === sug.hi && (!pro || P >= pro);
  const saved = T.calLo === sug.lo && T.calHi === sug.hi && (!pro || T.protein >= pro) && m === mode();
  const src = sug.src === 'burn' ? `Worked out from your real burn of about ${r50(sug.burn).toLocaleString()} kcal a day, from your recent weeks of logging and weigh-ins.`
    : `Based on an estimated burn of about ${sug.burn.toLocaleString()} kcal a day. Once Trends has about 4 weeks of your logging and weigh-ins, your real burn takes over.`;
  box.innerHTML = `${head}
    <div class="gsug-n"><span>${sug.lo.toLocaleString()}–${sug.hi.toLocaleString()}<small>kcal</small></span>${pro ? `<span class="gsug-pro">${pro}g+<small>protein</small></span>` : ''}</div>
    ${eta ? `<p class="gsug-eta">${esc(eta)}</p>` : ''}
    <p class="hint">${src}</p>
    ${filled ? `<p class="gsug-ok">${saved ? 'Your targets already match this suggestion.' : 'Filled in below. Tap Save to keep them.'}</p>` : '<button type="button" class="btn ghost" id="gsUse">Use these</button>'}
    ${sug.src === 'formula' ? '<button type="button" class="linkbtn" id="gsRedo">Change my answers</button>' : ''}`;
  if ($('gsUse')) $('gsUse').onclick = () => {
    $('tLo').value = sug.lo; $('tHi').value = sug.hi;
    if (pro && !(+$('tPro').value >= pro)) $('tPro').value = pro;      // only ever raises protein
    haptic(); renderGoalSuggest(); replay($('tForm'), 'fade-in');
  };
  if ($('gsRedo')) $('gsRedo').onclick = () => { GS.calc = null; GS.open = true; renderGoalSuggest(); };
}
['tLo', 'tHi', 'tPro', 'tGoal'].forEach(id => $(id).addEventListener('input', renderGoalSuggest));
['tLo', 'tHi'].forEach(id => $(id).addEventListener('input', goalChgReset));   // v118: typing again asks again

/* =================== v41: PROTEIN NUDGE, FIBRE, NUTRI-SCORE =================== */
/* Protein nudge: only on today, only when calories are well along and protein is clearly behind them.
   It disappears by itself once protein catches up, so a normal day never shows it. */
const FIB_LO = 25, FIB_HI = 38;          // general adult guideline range (g a day); nothing about the user is stored
function nudgeFor(cal, pro, T) {
  if (!(T.protein > 0) || proHit(pro, T)) return null;
  const calFrac = cal / T.calHi, proFrac = pro / T.protein;
  if (calFrac < 0.5 || proFrac >= calFrac - 0.2) return null;
  const proLeft = Math.round(T.protein - pro), kLeft = Math.round(T.calHi - cal);
  const lead = `Protein is behind your calories: ${Math.round(pro)}g of ${T.protein}g with ${kc(cal)} of ${kc(T.calHi)} kcal used.`;
  if (kLeft < 100) return `${lead} Get some protein in if you're still eating, and put protein first at each meal tomorrow.`;
  if (proLeft / kLeft * 100 > 20) return `${lead} ${proLeft}g in ${kc(kLeft)} kcal is more than even lean foods can fit. Get what you can, and lead with protein tomorrow.`;
  return `${lead} The ${proLeft}g left needs to fit in ${kc(kLeft)} kcal: lean picks like chicken breast, egg whites, Greek yogurt or a shake.`;
}
function renderNudge() {
  const el = $('nudge'), es = entriesFor(day);
  const cal = es.reduce((a, e) => a + e.kcal, 0), pro = es.reduce((a, e) => a + e.pro, 0);
  const msg = day === todayIso() && es.length ? nudgeFor(cal, pro, dayTf(day)) : null;   // v99
  const was = !el.hidden; el.hidden = !msg; if (!msg) return;
  el.textContent = msg; if (!was) replay(el, 'fade-in');
}
/* More nutrients on Today: carbs and fat (v84), then fibre, counted only from foods that have the data, and saying how many that is */
function renderNut() {
  const box = $('nutBox'), es = entriesFor(day); box.hidden = !es.length; if (!es.length) return;
  const f = dayFib(day), g = Math.round(f.g);
  const any = f.known || f.part, pm = f.part > 1 ? `${f.part} meals` : 'a meal';
  const m = dayMac(day), mp = m.known < m.total, ge = mp ? '≥ ' : '';
  $('nutSumC').hidden = !m.enough; $('nutSumC').textContent = m.enough ? `${Math.round(m.carb)}g carbs ·` : '';   // v84 (v85: only with enough data)
  fillMacs(es);
  /* with carbs alongside, "at least" shortens to ≥ (as inside); the carbs part only shows when the summary fits on one line */
  $('nutSum').textContent = any ? `${f.known < f.total ? (m.enough ? '≥ ' : 'at least ') : ''}${g}g fibre` : 'no fibre data';
  const ns = $('nutSum').parentElement; if (m.enough && ns.getBoundingClientRect().height > parseFloat(getComputedStyle(ns).lineHeight || 18) * 1.5) {
    $('nutSumC').hidden = true; if (any && f.known < f.total) $('nutSum').textContent = `at least ${g}g fibre`; }
  /* v86: shorter (Kan, 4 Nov) */
  const cover = f.known === f.total ? `From all ${f.total} food${f.total > 1 ? 's' : ''}.`
    : f.part ? `${f.known ? `From ${f.known} of ${f.total} foods plus` : 'From'} known meal ingredients, so it's likely higher.`
    : f.known ? `From ${f.known} of ${f.total} foods, so it's likely higher.`
    : 'No fibre data for these foods yet.';
  const pc = m.totK > 0 ? Math.round(m.knownK / m.totK * 100) : 0, mt = mtCfg();   // v142: optional carb and fat targets
  const macHtml = !m.enough ? `<div class="nut-mac" id="nutMac"><div class="nut-row"><span>Carbs and fat</span><b id="nutCarb">–</b></div>
    <p class="hint" id="nutMacNote">${m.known ? `Only ${m.known} of ${m.total} foods have carb data so far (${pc}% of today's calories), too little to add up.` : "None of today's foods have carb data yet."} Totals show once most of the day does${mt ? ', and so do your carb and fat targets' : ''}.</p>${missingMacHtml(es)}</div>`
    : `<div class="nut-mac" id="nutMac">${macSplitHtml(m.pro, m.carb, m.fat)}
    <div class="nut-row"><span>Carbs</span><b id="nutCarb">${ge}${Math.round(m.carb)}g</b></div>${mt ? mtBarHtml('c', m.carb, mt.c, mp) : ''}
    <div class="nut-row"><span>Fat</span><b id="nutFat">${ge}${Math.round(m.fat)}g</b></div>${mt ? mtBarHtml('f', m.fat, mt.f, mp) : ''}
    <p class="hint" id="nutMacNote">${mp ? `From ${m.known} of ${m.total} foods; the rest have no carb data. ` : ''}${mt ? 'Your targets are a guide; calories and protein come first.' : "No target: carbs and fat are what's left after protein."} A big carb day can show up as water weight the next morning, not fat.</p>${missingMacHtml(es)}</div>`;
  $('nutBody').innerHTML = `${macHtml}<div class="nut-row"><span>Fibre</span><b>${any ? (f.known < f.total ? '≥ ' : '') + g + 'g' : '–'}</b></div>
    <div class="prog"><i style="width:${Math.round(Math.min(1, f.g / FIB_HI) * 100)}%"></i></div>
    <p class="hint" id="nutFibNote">Aim for ${FIB_LO}–${FIB_HI}g a day. ${cover}</p>
    ${missingFibHtml(es)}`;
}
let nutRz = 0; addEventListener('resize', () => { clearTimeout(nutRz); nutRz = setTimeout(() => safe(renderNut), 150); });   // v84: the summary re-fits on a new width
/* v46: which of the day's foods have no fibre data, and a one-tap way to add it for saved foods */
function missingFib(es) {
  const fix = new Map(), other = new Map();
  es.forEach(e => {
    if (entryFib(e) != null) return;
    const f = e.food, saved = f && S.foods.find(x => x.id === (f.cookOf || f.id));   // v61: a cooked entry's fix is its package
    if (saved) { fix.set(saved.id, saved); return; }
    const m = f?.source === 'meal' && S.meals.find(x => 'meal-' + x.id === f.id);
    if (m && m.items?.length) {   // v49: name the ingredients that hold the meal back, with the same one-tap fix
      const gaps = m.items.filter(it => itemFib(it) == null);
      gaps.forEach(it => { const s2 = S.foods.find(x => x.id === it.food.id);
        if (s2 && !hasFib(s2)) fix.set(s2.id, s2); else other.set('mi' + it.food.id, `${it.food.name} (in ${m.name})`); });
      if (gaps.length) return;
      other.set((f?.id || 'q') + e.name, `${e.name} (the meal has changed since this was logged)`); return;
    }
    other.set((f?.id || 'q') + e.name, `${e.name}${!f ? ' (quick add)' : f.source === 'meal' ? ' (meal: add fibre to its ingredients)' : ''}`);
  });
  return { fix: [...fix.values()], other: [...other.values()] };
}
function missingFibHtml(es) {
  const m = missingFib(es); if (!m.fix.length && !m.other.length) return '';
  return `<div class="nut-miss">
    ${m.fix.length ? `<span class="nut-miss-k">Missing fibre. Tap to add it from the label:</span>
      <div class="chips wrap" id="fibFix">${m.fix.map(f => `<button class="chip" data-fib="${esc(f.id)}" title="${esc(f.name)}"><span>${esc(f.name)}</span> <small>+ fibre</small></button>`).join('')}</div>` : ''}
    ${m.other.length ? `<p class="hint">${m.fix.length ? 'Also' : 'No fibre data'}: ${esc(m.other.join(', '))}.</p>` : ''}</div>`;
}
$('nutBody').addEventListener('click', e => { const b = e.target.closest('[data-fib]'); if (b) { haptic(); openAddFibre(b.dataset.fib); } });
/* v85: which of the day's foods have no carb data, with the same one-tap fix as fibre for saved foods (and meal ingredients) */
function missingMac(es) {
  const fix = new Map(), other = new Map();
  es.forEach(e => {
    if (entryMac(e)) return;
    const f = e.food, saved = f && S.foods.find(x => x.id === (f.cookOf || f.id));
    if (saved) { if (!hasMac(saved)) fix.set(saved.id, saved); else other.set('ch' + e.id, `${e.name} (logged before its numbers changed)`); return; }
    const m = mealOf(f);
    if (m && m.items?.length) {
      const gaps = m.items.filter(it => !itemMac(it));
      gaps.forEach(it => { const s2 = S.foods.find(x => x.id === it.food.id);
        if (s2 && !hasMac(s2)) fix.set(s2.id, s2); else other.set('mi' + it.food.id, `${it.food.name} (in ${m.name})`); });
      if (gaps.length) return;
      other.set('mc' + e.id, `${e.name} (the meal has changed since this was logged)`); return;
    }
    other.set((f?.id || 'q') + e.name, `${e.name}${!f ? ' (quick add)' : f.source === 'chain' || e.adds?.length ? ' (no carb data for this restaurant item yet)' : ''}`);
  });
  return { fix: [...fix.values()], other: [...other.values()] };
}
function missingMacHtml(es) {
  const m = missingMac(es); if (!m.fix.length && !m.other.length) return '';
  return `<div class="nut-miss" id="macMiss">
    ${m.fix.length ? `<span class="nut-miss-k">No carb data yet. Tap one to add it from its label:</span>
      <div class="chips wrap" id="macFix">${m.fix.map(f => `<button class="chip" data-mac="${esc(f.id)}" title="${esc(f.name)}"><span>${esc(f.name)}</span> <small>+ carbs</small></button>`).join('')}</div>
      ${m.fix.length > 1 ? `<button type="button" class="linkbtn" id="macAll" data-macall="${esc(m.fix.map(f => f.id).join(' '))}">Fill in all ${m.fix.length}, one after another</button>` : ''}` : ''}
    ${m.other.length ? `<p class="hint">${m.fix.length ? 'Also' : 'No carb data'}: ${esc(m.other.join(', '))}.</p>` : ''}</div>`;
}
$('nutBody').addEventListener('click', e => { const b = e.target.closest('[data-mac]'); if (b) { haptic(); openAddMac(b.dataset.mac); } });
$('nutBody').addEventListener('click', e => { const b = e.target.closest('[data-macall]'); if (b) { haptic(); const ids = b.dataset.macall.split(' '); openMacFill(macGaps(ids).filter(id => ids.includes(id))); } });   // v142
/* scanned foods in the day without carbs ask Open Food Facts by themselves (once a session each), no need to open them */
function fillMacs(es) {
  if (!navigator.onLine) return;
  if (!fillMacs.on) { fillMacs.on = 1; addEventListener('online', () => safe(renderNut)); }    // retry when the phone is back online
  const want = new Map();
  es.forEach(e => { const f = e.food; if (!f) return;
    const ids = [f.cookOf || f.id, ...(mealOf(f)?.items || []).map(it => it.food?.id)];
    ids.forEach(id => { const s2 = id && S.foods.find(x => x.id === id); if (s2?.barcode && s2.source === 'scan' && !hasMac(s2) && !macTried.has(s2.id)) want.set(s2.id, s2); }); });
  [...want.values()].slice(0, 8).forEach(f => enrichFood(f));
}
/* add carbs and fat to a saved food without touching its calories, so earlier entries of it start counting too */
function openAddMac(id) {
  const f = S.foods.find(x => x.id === id); if (!f) return;
  const perServ = f.kcalServ != null || f.servingG, per = perServ ? `serving${f.servingG ? ` (${esc(servLabel(f))})` : ''}` : '100 g';
  openSheet('Add carbs and fat', `
    <div class="food-head"><strong>${esc(f.name)}</strong><span>${esc([f.brand, perLine(f)].filter(Boolean).join(' · '))}</span></div>
    <p class="hint">Per ${per}, in grams.</p>
    <div class="grid2">
      <label>Carbs<input id="amC" type="number" inputmode="decimal" min="0" step="0.1" placeholder="e.g. 22"></label>
      <label>Fat<input id="amF" type="number" inputmode="decimal" min="0" step="0.1" placeholder="e.g. 7"></label>
    </div>
    <p class="hint">On the Nutrition Facts table they're the "Carbohydrate / Glucides" and "Fat / Lipides" lines. Enter 0 if it says 0.</p>
    <button class="btn" id="amSave">Save carbs and fat</button>`);
  setTimeout(() => $('amC')?.focus(), 350);
  $('amSave').onclick = () => {
    const c = parseFloat($('amC').value), ft = parseFloat($('amF').value);
    if (!(c >= 0 && c < 1000 && ft >= 0 && ft < 1000)) { toast('Enter both numbers from the label.'); return; }
    if (perServ) { f.carbServ = c; f.fatServ = ft; if (f.servingG) { f.carb100 = c / f.servingG * 100; f.fat100 = ft / f.servingG * 100; } }
    else { f.carb100 = c; f.fat100 = ft; }
    touchMeta(); renderTotals(); closeSheet(); haptic();
    toast(`Added to ${f.name}. Earlier entries count too.`);
  };
}
/* add fibre to a saved food without touching its calories, so earlier entries of it start counting too */
function openAddFibre(id) {
  const f = S.foods.find(x => x.id === id); if (!f) return;
  const perServ = f.kcalServ != null || f.servingG;
  openSheet('Add fibre', `
    <div class="food-head"><strong>${esc(f.name)}</strong><span>${esc([f.brand, perLine(f)].filter(Boolean).join(' · '))}</span></div>
    <label>Fibre per ${perServ ? `serving${f.servingG ? ` (${esc(servLabel(f))})` : ''}` : '100 g'}, in grams<input id="afIn" type="number" inputmode="decimal" min="0" step="0.1" placeholder="e.g. 3"></label>
    <p class="hint">On the Nutrition Facts table it's the "Fibre / Fibres" line, just under Carbohydrate. Enter 0 if it says 0.</p>
    <button class="btn" id="afSave">Save fibre</button>`);
  setTimeout(() => $('afIn')?.focus(), 350);
  $('afSave').onclick = () => {
    const v = parseFloat($('afIn').value);
    if (!(v >= 0 && v < 100)) { toast('Enter the grams of fibre from the label.'); return; }
    if (perServ) { f.fibServ = v; if (f.servingG) f.fib100 = v / f.servingG * 100; } else f.fib100 = v;
    touchMeta(); renderTotals(); closeSheet(); haptic();
    toast(`Fibre added to ${f.name}. Earlier entries of it count now too.`);
  };
}

/* v84: Trends carbs and fat card: hidden until a day in the range has carb data; days without it are left out, never zero */
function renderMacChart(days) {
  const ms = days.map(dayMac), vals = ms.map(m => m.enough ? m.carb : null), have = vals.filter(v => v != null);   // v85: days with most food covered
  $('macCard').hidden = !have.length; if (!have.length) return;
  let P = 0, C = 0, F = 0; ms.forEach(m => { if (m.enough) { P += m.pro; C += m.carb; F += m.fat; } });
  $('tMacAvg').textContent = `avg ${Math.round(have.reduce((a, b) => a + b, 0) / have.length)}g carbs`;
  $('tMacChart').innerHTML = barChart(days, vals, { ticks: [50, 100, 150, 200, 250, 300, 400], label: 'Daily carbs', colorFor: () => 'var(--carb)' });
  $('tMacSplit').innerHTML = macSplitHtml(P, C, F);
  const part = ms.some(m => m.enough && m.known < m.total);
  const mt = mtCfg(), inBoth = mt ? ms.filter(m => m.enough && mtStat(m.carb, mt.c) === 'in' && mtStat(m.fat, mt.f) === 'in').length : 0;   // v142
  $('tMacNote').textContent = `Average share of calories on the ${have.length} day${have.length > 1 ? 's' : ''} where most food has carb data; other days are left out.${part ? ' Foods without carb data aren\'t counted.' : ''}${mt ? ` Your targets: carbs ${mt.c[0]}–${mt.c[1]}g, fat ${mt.f[0]}–${mt.f[1]}g; both in range on ${inBoth} of those ${have.length} day${have.length > 1 ? 's' : ''}.` : ''}`;
}
/* Trends fibre card: hidden until a day in the range has fibre data */
function renderFibChart(days) {
  const vals = days.map(d => { const f = dayFib(d); return f.known || f.part ? f.g : null; }), have = vals.filter(v => v != null);
  $('fibCard').hidden = !have.length; if (!have.length) return;
  let known = 0, total = 0; days.forEach(d => { const f = dayFib(d); known += f.known; total += f.total; });
  $('tFibAvg').textContent = `avg ${Math.round(have.reduce((a, b) => a + b, 0) / have.length)}g`;
  $('tFibChart').innerHTML = barChart(days, vals, { lo: FIB_LO, hi: FIB_HI, ticks: [10, 20, 30, 40, 50, 60], label: 'Daily fibre',
    colorFor: v => v >= FIB_LO ? 'var(--protein)' : 'var(--accent)' });
  $('tFibNote').textContent = `Green band is the ${FIB_LO}–${FIB_HI}g most adults aim for. Counted from ${known} of ${total} foods logged in this range that have fibre data${known < total ? ', so real totals are higher' : ''}.`;
}

/* =================== v44: HOW TO USE CUT LOG =================== */
/* A plain-language guide in the You tab (and a one-time banner on Today for new people). Seen/first-shown live on
   this device only (localStorage cutlog.guide), not in saved or synced data. */
/* v110: the guide rewritten for people who've never seen the app (Kan, 8 Nov: "It reads like documentation right now. It needs
   to be simple for them and look nice to read"). Each topic: [title, body html, icon, one-line subtitle]. A body is a lead line,
   a few numbered steps (gStep), one tip (gTip) and the details tucked into \"Good to know\" (gMore). Tests read GUIDE[i][1]. */
const gStep = (...xs) => `<ol class="g-steps">${xs.map(x => `<li><span>${x}</span></li>`).join('')}</ol>`;
const gTip = x => `<p class="g-tip"><svg aria-hidden="true"><use href="#i-bulb"/></svg><span>${x}</span></p>`;
const gMore = (...xs) => `<details class="g-more"><summary>Good to know</summary><ul>${xs.map(x => `<li><span>${x}</span></li>`).join('')}</ul></details>`;
const GUIDE = [
  ['Get started', `<p class="g-lead">Cut Log counts your calories and protein, and shows how your weight is really moving.</p>
    ${gStep('Put it on your home screen: in Safari, tap <b>Share</b>, then <b>Add to Home Screen</b>.',
      'Check your daily targets in <b>You → Goal</b>: a calorie range and a protein target. Change them any time.',
      'Log what you eat, and weigh in when you can.')}
    ${gTip('Everything saves on your phone first, so it works without internet too.')}
    ${gMore('To back up, or use Cut Log on a laptop too, tap the round <b>sync button</b> at the top right (it says \"This phone\") and sign in. Syncing starts once the person who shared Cut Log adds your email.',
      'The <b>New to Cut Log?</b> banner on Today opens this guide; tap its ✕ to hide it. The guide is always in You → Help.',
      'After each update, <b>What\'s new</b> shows once. Every update is listed in You → Help → What\'s new.')}`, 'i-flag', 'Three things to do first'],
  ['Log your food', `<p class="g-lead">Tap one of the buttons on Today.</p>
    ${gStep('<b>Scan barcode</b> for packaged food.',
      '<b>Snap label</b>: take a photo of the Nutrition Facts table, or <b>Choose from Photos</b> for a screenshot, then check the numbers before saving.',
      '<b>Search</b> for anything else: everyday foods, Nigerian and Canadian dishes, foods you\'ve saved, or packaged foods online.',
      '<b>My meals</b> for meals you\'ve saved.')}
    ${gTip('Nothing fits? In Search, use <b>Enter a food by hand</b>, or <b>Quick add</b> for just calories and protein (good for a sample or a meal out).')}
    ${gMore('A barcode that isn\'t found: snap its label once, and Cut Log knows that barcode next time.',
      'Food is grouped into Breakfast, Lunch, Dinner and Snacks, and Cut Log learns where you usually put each one. <b>Tap any entry</b> to change it, move it to another meal or day, or remove it (with Undo). <b>Copy from yesterday</b> repeats a day or one meal. A meal you haven\'t logged yet shows <b>Same as yesterday</b> in its place: one tap repeats it.',
      '<b>Press and hold</b> a food on Today for quick actions: move it to another meal, duplicate it, copy it to tomorrow\'s plan, pin it, or see its nutrition label.',
      'Having a few things at once? In Search, tap <b>Select several</b>, tick the foods, check the amounts, and add them together.',
      'Tap the <b>★</b> on a food to pin it: it stays at the top of search.',
      'Pack not with you? Search it, put the brand in the <b>Brand</b> box (Classico, Kirkland…) and tap <b>Search packaged foods online</b>.',
      'Search shows <b>protein per 100 kcal</b> for each food: how much protein you get for the calories. Green means a lean, high-protein pick.',
      'Packaged foods may show a <b>Nutri-Score</b> letter, from A (most nutritious) to E (least).',
      'If a food\'s numbers look wrong, tap <b>Numbers look wrong? Fix them</b>. Food you already logged keeps the old numbers until you tap <b>Recount</b>, so past days never change by surprise.',
      'A label serving in <b>mL</b>? Pick mL and add what one serving weighs, or tap an estimate. Ice cream is about half air: 188 mL is only about 105 g.',
      'Canned beans, chickpeas or corn that you drain? On the label form, turn on <b>Canned, and you drain it</b>. Then log <b>g drained</b>, <b>g with liquid</b> or the whole <b>can</b>. Weigh one drained can to make it exact.')}`, 'i-barcode', 'Scan, snap or search'],
  ['How much?', `<p class="g-lead">After you pick a food, Cut Log asks how much.</p>
    ${gStep('Pick a unit: pieces, servings, grams, cups or spoons. Drinks also take <b>ml</b> and <b>fl oz</b>.',
      'No scale? Use your hand: a <b>palm</b> of meat is about 100 g, a <b>fist</b> of rice or pasta about a cup.',
      'Chicken, turkey, rice, pasta and other staples have a <b>Raw weight / Cooked</b> switch: pick how it was when you weighed it.',
      'Tap <b>Add</b>. Made a mistake? Tap <b>Undo</b> on the message that pops up.')}
    ${gTip('<b>Usual</b> shows the amounts you log most for that food. One tap fills one in.')}
    ${gMore('Opened a food by mistake? The <b>‹</b> beside the title takes you back to where you were, with your search still there.', '<b>Nutrition label</b>, under the food\'s name, shows everything Cut Log knows about it, laid out like the table on a package, for the amount you picked.', 'Cooked it yourself? <b>Cooked with oil or butter?</b> adds the oil. Oil is the most common hidden source of calories.',
      'Dishes come in <b>small, regular and large</b> plates or bowls, with a picture guide.',
      'More hand sizes: a <b>cupped hand</b> of snacks, a <b>thumb</b> of oil or peanut butter.',
      'Your own foods get the switch by themselves when the name says what they are, in English or French: chicken, turkey, beef, pork, lamb, goat, any fish (whiting, hake, cod, tilapia, salmon, trout…), shrimp, rice, pasta, noodles, oats, quinoa, couscous, lentils, chickpeas and dry beans. The label numbers are for raw or dry food, and Cooked works out the rest.',
      'Switching between serving, ml and fl oz keeps the same amount (1 serving of 250 ml becomes 250 ml).')}`, 'i-spoon', 'Amounts, hand sizes, raw or cooked'],
  ['Your Today screen', `<p class="g-lead">The top of Today shows how your day is going.</p>
    ${gStep('The left ring is calories, the right ring is protein. <b>Tap the rings</b> to see what\'s <b>left</b> for today instead.',
      '<b>What fits</b> suggests foods that fit what\'s left. It <b>learns</b> what you pick, and now and then shows a <b>New</b> idea. Swipe to <b>More ideas</b> for meals to make at home and McDonald\'s, Tim Hortons, Subway, A&W and Wendy\'s picks.',
      '<b>This week</b> shows whether you\'re under or over for the week so far, and how much you can eat today.')}
    ${gTip('A <b>protein nudge</b> shows up if protein falls behind your calories. It goes away once you catch up.')}
    ${gMore('Under each food\'s calories, <b>P · C · F</b> is its protein, carbs and fat in grams. A dash means that food has no carb or fat numbers yet. Plan my day and My meals show it too.', 'The greeting at the top sometimes turns into a line about your next meal, like <b>Shake for breakfast?</b> Tap it to log that food at your usual amount.',
      'This week only counts days you logged; days with nothing logged are named underneath. Tap it, then <b>See past weeks and months</b>, for a calendar of every day.',
      '<b>More nutrients</b>, under your food list, shows your carbs and fat and how your calories split. There\'s no carb target unless you turn one on in <b>You → Carbs and fat</b>: with calories and protein set, carbs and fat are what\'s left. Totals show once most of the day has carb data. Foods missing data are listed there; tap one to add the number from its label (scanned foods fill in by themselves), or <b>Fill in all</b> to go through them one after another. You → Saved foods has the same for every food.',
      'Fibre works the same way. Foods without fibre data aren\'t counted, so it says \"at least\". A meal counts the ingredients that have it.',
      'With two or more meals logged, the Eaten header shows which meal is the biggest. Tap it for <b>When you eat</b>: your meals week by week, the morning after (how your weigh-in moves after bigger dinners or higher-carb days; it waits for about two weeks of daily weigh-ins, and it\'s water, not fat), records and badges.',
      'Subway subs and salads are counted without sauce or cheese. Pick yours on How much? (a salad gets a double portion of sauce, like Subway does).',
      '<b>Your recap</b> is a card of your week, month or year to share in Messages, WhatsApp or Instagram. Choose whether it shows your actual weights or only the change. It shows up on Today at the start of each month.')}`, 'i-today', 'Rings, What fits, This week'],
  ['Plan my day', `<p class="g-lead">Builds a day of meals from what you actually eat, aiming for your calories and protein. It\'s under the logging buttons once you\'ve logged a few days.</p>
    ${gStep('Pick a day at the top: today or any day this week.',
      'Tap <b>Log</b> on a meal when you eat it.',
      'Tap a food to change it, or its <b>×</b> to take it out. Don\'t like the plan? Tap <b>Shuffle</b>.',
      'Already know a meal? Tap <b>Add food</b> under it. A meal you change is <b>locked</b>, and the rest is planned around it.')}
    ${gTip('Not sure what dinner will be? Tap <b>Decide later</b>. Room is kept for it, and you log it when you know.')}
    ${gMore('Tap <b>Lock</b> beside a meal\'s name to keep it as it is when you Shuffle. <b>Locked</b> means it stays; tap it to let it change again.', 'Signed in, your plan is the same on your phone and laptop: change it on one and the other follows.', 'Tap <b>Plan days</b> to plan several days at once: <b>Mix it up</b> makes a different plan for each, <b>Copy a day</b> repeats one (handy for meal prep).',
      'On Today, a food you tap also has <b>Log just this now</b>, to log only that food.',
      'The <b>rings</b> show the plan against your targets, with its <b>carbs and fat</b> under them. Each meal shows its carbs (C).', 'It follows your <b>Meal times</b> (You → Meal times). In the hour before your latest meal it keeps what\'s left light, so it doesn\'t hurt your sleep.',
      'A planned meal that\'s past its time shows as <b>Late</b> until you log it or skip it.',
      'After your latest meal time, today\'s plan folds away; tap <b>See today\'s plan</b> on Today to look back at it, ⓘ included.',
      'Logged something by mistake? Logged meals list their foods: tap a food\'s × to take it back out.',
      'Ate something else? It offers to re-plan the rest of the day.',
      'Eating at different times today? Switch the day to <b>Off day</b> at the top (once off-day times are set up).',
      'It learns from your <b>×</b>: a food you take out is paired less with that meal next time.')}`, 'i-plan', 'Meals planned to hit your targets'],
  ['Saved meals', `<p class="g-lead">Build a meal once, then log it with one tap.</p>
    ${gStep('Tap <b>My meals</b>, then <b>Build a new meal</b>.',
      'Add the ingredients, and how many servings it makes.',
      'Next time, tap the meal to log it.')}
    ${gTip('Cooking a big pot? Weigh the food once it\'s cooked (without the pot) and enter the cooked weight. Then log whatever you dish out in grams.')}
    ${gMore('If the app closes while you\'re building a meal, it keeps your progress: My meals shows <b>Finish your unsaved meal</b>.',
      'To change the order of your meals, tap <b>Organize</b> in My meals, drag a meal by its handle, then tap <b>Done</b>. The order shows everywhere you pick a meal.',
      'On Today and in Plan my day, tap the <b>ⓘ</b> next to a meal to see its ingredients and their numbers, scaled to how much you logged or planned. Changing the recipe later doesn\'t change days already logged.',
      'Logged foods one by one? Tap <b>Group</b> on that meal on Today and name it (<b>Save to My meals</b> keeps it). Its <b>ⓘ</b> has <b>Copy to another day</b>, <b>Add to a plan</b> and <b>Ungroup</b>.',
      'On a meal\'s How much? or ⓘ, <b>Change ingredients</b> changes that copy only: swipe one left to remove it, or add one. <b>Save as new meal</b> keeps it.',
      '<b>Share this meal</b> (in Edit meal or a meal\'s <b>ⓘ</b>) sends a picture, the recipe as text, or a Cut Log link. A link that opened in your browser? Paste it in <b>My meals → Add a shared meal</b>.', 'To share just one of your foods, tap <b>Share this food</b> on its page in Saved foods, or the share button next to it in a meal\'s <b>ⓘ</b>.')}`, 'i-bowl', 'Build once, log in one tap'],
  ['Weigh in', `<p class="g-lead">Your weight moves around a lot day to day. Cut Log shows the real trend underneath.</p>
    ${gStep('Choose how often in <b>You → Weigh-ins</b>: every morning, once a week, or no scale.',
      'Weigh after the bathroom, before you eat or drink.',
      'Watch the <b>7-day average</b>, not a single day.')}
    ${gTip('A jump of a few pounds overnight is water and salt, not fat.')}
    ${gMore('Tap the weight chart, or <b>See full weight history</b>, to see every weigh-in since you started.',
      'No scale? Measure your <b>waist</b> at the belly button every two weeks. A smaller waist means fat is coming off.',
      'Turn on <b>body fat</b> in Trends, then measure your neck with your waist. Cut Log shows your body fat % and how much of what you lose is fat.',
      'Don\'t know your weight at all? In setup, tap <b>Estimate it</b> for a rough guess from your clothing sizes. After two weeks Cut Log asks for one real weigh-in (a pharmacy or gym scale is fine).')}`, 'i-scale', 'And why the average matters'],
  ['Trends', `<p class="g-lead">The Trends tab shows how you\'re really doing.</p>
    ${gStep('<b>Weight trend</b>: how fast you\'re losing or gaining each week, and the date you\'d reach your goal. It appears after about a week of weigh-ins.',
      '<b>Weekly check-in</b>: every Monday, a short summary of last week.',
      '<b>Your real burn</b>: after about 4 weeks, how many calories you actually burn, worked out from what you ate and how your weight moved. No watch needed.',
      'Charts for calories, protein, carbs (with your average protein, carbs and fat split) and fibre. Tap a bar to open that day.')}
    ${gTip('When your calories should change, a <b>Calorie check-in pop-up</b> asks you first, at most once a week. <b>Yes</b> updates your target; <b>Not now</b> leaves it.')}
    ${gMore('The goal date is the same on 7, 30 and 90 days: it always comes from your current pace, the last 14 days of weigh-ins.',
      'The weekly rate always uses at least 14 days of weigh-ins, because one week is mostly water. On the 7-day view, <b>Vs 7 days ago</b> compares the last 7 days\' average with the 7 days before (the weekly check-in compares whole Monday-to-Sunday weeks, so the two can differ).',
      'On the 7-day view, the advice under the rate reads your <b>last 30 days</b>, so a few days of water don\'t tell you to eat less.',
      'A new calorie or protein target counts from the day you set it. Earlier days, the check-in and History keep the range you had then.',
      'The middle number is your <b>7-day average</b> on the 7-day view, and the average of every weigh-in in the range on 30 and 90 days (it says <b>Since</b> a date when your weigh-ins start later than that).',
      `Your real burn uses your trend line over the last 4 weeks, whichever tab you're on, minus your first 2 weeks. Steps are ${BURN_STEP} kcal; if your last 2 weeks differ, it shows <b>Medium</b>.`,
      'On a cut, a day a little under your range still counts as <b>on target</b>. Only days more than 300 kcal under it are flagged.',
      'If your loss is slow but you already eat at the low end of your range, it suggests another week of full logging rather than eating less.',
      'Under the charts: See calendar by month, See full protein history, See full carbs and fat history and See full fibre history. Longer ranges (3M, 6M, 1Y) come on once you\'ve logged long enough.',
      'Milestones, with a little celebration, as you go.')}`, 'i-trend', 'Weight trend, check-ins, your real burn'],
  ['Free day and Pay it back', `<p class="g-lead">Eat more on a planned day, or make up for a big one. For Cutting and Maintaining.</p>
    ${gStep('<b>Free day</b>: in You → Free day, pick a day (every week, every other week, or <b>just once</b>).',
      'Pick how much extra: +300 to +1,000 kcal, or <b>no limit</b>.',
      'Pick how it\'s paid for. <b>Budgeted</b>: the other days that week are a little lower, so the week still lands on target. <b>Not paid back</b>: that week\'s loss is just a bit slower.')}
    ${gTip('<b>Pay it back</b>: when a day goes 100+ kcal over (a buffet, a party), Today offers it. Pick over how many days; those days are a little lower until it\'s paid, then your usual range comes back by itself.')}
    ${gMore('Protein stays the same on a free day.',
      'Tap <b>✦ Free day</b> on Today to see the numbers, or skip that one.',
      'A higher weigh-in the morning after is water and salt, not fat.',
      'Pay it back never drops below 1,800 kcal a day (or 200 under your range, if your range is lower). Going over a lowered day adds to what\'s left. Tap <b>Paying back</b> on Today to see how much is left, or stop it. Stopping before your latest meal time puts today back to your usual range too; after it, today stays and it ends from tomorrow. Stopped it by mistake? Tap it again and pick <b>Keep paying it back</b>.')}`, 'i-star', 'Eat more, or make up for it'],
  ['Settings and reminders', `<p class="g-lead">Make Cut Log yours in the <b>You</b> tab.</p>
    ${gStep('<b>Goal</b>: Cutting, Maintaining or Building, with suggested targets.',
      '<b>Meal times</b>: when you usually eat. Plan my day, reminders, the meal a new food goes in and "done eating" use them. If your days off look different, turn on <b>different times on off days</b>.',
      '<b>Notifications</b>: a lunch or dinner check only when that meal isn\'t logged yet, a last call before your latest meal, and a weigh-in reminder.',
      'Colours, Light or Dark, lb or kg, your saved foods, and a backup file.')}
    ${gTip('Notifications need Cut Log on your Home Screen and Cloud sync sign-in. They\'re set separately on each phone.')}
    ${gMore('Age, height and sex only suggest targets. Never saved.', 'Big calorie change? <b>Ease in</b>: 250 kcal a week.',
      '<b>Foods you avoid</b>: allergies or a diet. Ideas and plans work around them, with warnings.')}`, 'i-you', 'Goal, meal times, notifications'],
  ['What to expect', `${gStep('<b>First week:</b> your weight will bounce around. That\'s water, not fat. Keep logging and weighing.',
      '<b>After about a week:</b> your weekly rate and goal date show up on Trends.',
      '<b>After about 4 weeks:</b> your real burn is ready and can fine-tune your targets.')}
    ${gTip('A day over your range is fine. The weekly trend decides your progress.')}
    ${gMore('Hand portions, plate sizes and dishes are estimates. Consistency matters more than precision: your real burn adjusts to how you log.',
      'A steady cut is about 0.5–1% of your body weight a week. Hitting your protein target most days helps keep muscle while you lose fat.',
      '<b>Reaching your goal:</b> the first morning the scale shows it, you get a cheer. It counts once your 7-day average gets there. Then Today asks <b>What’s next?</b>: keep going, maintain or build.')}`, 'i-medal', 'The first week, month and beyond'],
];
const GUIDE_KEY = 'cutlog.guide', GUIDE_DAYS = 7;
function guideState() { try { return JSON.parse(localStorage.getItem(GUIDE_KEY)) || {}; } catch (e) { return {}; } }
function setGuide(x) { try { localStorage.setItem(GUIDE_KEY, JSON.stringify({ ...guideState(), ...x })); } catch (e) {} }
function openGuide() {
  setGuide({ seen: 1 }); $('guideBanner').hidden = true; $('guideWrap').hidden = true;
  openSheet('How to use Cut Log', `<p class="hint">Tap a topic to open it.</p>
    <div class="guide">${GUIDE.map(([t, h, ic, sub], i) => `<details class="guide-s"${i === 0 ? ' open' : ''}><summary><span class="g-ic" aria-hidden="true"><svg><use href="#${ic}"/></svg></span><span class="g-h"><b>${t}</b><small>${sub}</small></span></summary><div class="guide-b">${h}</div></details>`).join('')}</div>`);
}
/* Banner on Today: once per device, until the guide is opened, for up to a week */
function renderGuideBanner() {
  const b = $('guideBanner'); if (!b) return;
  const g = guideState();
  if (!g.seen && !g.first && S.onboarded) setGuide({ first: Date.now() });
  const first = guideState().first;
  b.hidden = !!g.seen || !S.onboarded || day !== todayIso() || !first || Date.now() - first > GUIDE_DAYS * 864e5;
  $('guideWrap').hidden = b.hidden;      // v68: the banner sits in a wrapper with its ✕
}
$('guideBtn').onclick = () => { haptic(); openGuide(); };
$('guideBanner').onclick = () => { haptic(); openGuide(); };
/* v68: ✕ hides the banner for good on this device, same as having opened the guide */
$('guideX').onclick = () => { setGuide({ seen: 1 }); haptic(); renderGuideBanner(); toast('The guide stays in You → Help'); };

/* =================== v45/v46: WEIGHT ESTIMATE WITHOUT A SCALE ===================
   A rough range from height and clothing sizes, only used to set starting targets: never saved as a weigh-in or a starting
   weight. v46 replaced the v45 rules of thumb with formulas fitted to real measured people:
   - Data: Heinz et al. (2003), "Exploring Relationships in Body Dimensions", Journal of Statistics Education 11(2):
     507 physically active adults (247 men, 260 women, ages 18-67, median 27) with measured weight, height and girths.
   - Clothing size -> body measurement: women's numeric sizes from ASTM D5585-11e1 (misses, straight figure: waist, hip);
     tops from Nike's published size charts (men's chest, women's bust; men's XS and women's 3XL extended by one step).
   - Each person's real measurements were turned into the size they'd buy, and weight was fitted (least squares, per sex)
     on height + those sizes, so the stated error includes the coarseness of sizes. 10-fold cross-validated error below.
   - "Do you lift?": average gap between real and predicted weight by muscularity (flexed arm girth / waist) in the same data:
     men -4 / +1.5 / +7 lb, women -1.5 / 0 / +3 lb for No / A bit / Yes. Very muscular lifters can be heavier still,
     so "Yes" widens the top of the range by the study's top-10% gap (men +10 lb). */
const SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL'];
const TOP_IN = { male: [33.5, 36, 39.25, 42.5, 46.25, 51, 55.75], female: [31, 34, 36.75, 39.5, 42.75, 46.5, 50.5] };   // chart midpoints, inches
const ASTM_NUM = { '00': [25.375, 33.25], '0': [26.125, 33.875], '2': [26.875, 35.125], '4': [27.625, 36.375], '6': [28.5, 37.5], '8': [29.5, 38.5],
  '10': [30.5, 39.5], '12': [32.25, 41], '14': [34, 42.5], '16': [36, 44.25], '18': [38.25, 46], '20': [40.5, 48] };   // waist, hip inches
const NUM_ORDER = ['00', '0', '2', '4', '6', '8', '10', '12', '14', '16', '18', '20'];   // object keys like '2' sort before '00', so keep the order here
const EST_MODEL = {                          // kg = b0 + b1*height_cm + ...girths in cm; p80 = 80% of people within ± (lb)
  male: { both: { b: [-98.519, 0.5654, 0.05172, 0.83748], p80: 13 }, waist: { b: [-95.43217, 0.56772, 0.85935], p80: 13 }, top: { b: [-80.35437, 0.74446, 0.25311], p80: 23 } },
  female: { both: { b: [-101.66441, 0.36639, 0.23856, 1.07057, 0.04444], p80: 8 }, num: { b: [-96.33003, 0.37187, 1.24826, 0.06026], p80: 8 }, top: { b: [-103.98038, 0.4308, 1.08713], p80: 14 } },
};
const BUILD_ADJ = { male: { no: -4, bit: 1.5, yes: 7, yesTop: 10 }, female: { no: -1.5, bit: 0, yes: 3, yesTop: 3 } };   // lb
/* women's jeans sold by waist inches -> nearest ASTM numeric size by waist */
const numFromWaist = w => Object.keys(ASTM_NUM).reduce((a, k) => Math.abs(ASTM_NUM[k][0] - w) < Math.abs(ASTM_NUM[a][0] - w) ? k : a, '8');
function estimateWeight({ cm, sex, top, waistIn, num, build }) {
  if (!(cm >= 120 && cm <= 230)) return null;
  const sx = sex === 'female' ? 'female' : 'male', IN = 2.54, ti = SIZES.indexOf(top), M = EST_MODEL[sx];
  const topCm = ti >= 0 ? TOP_IN[sx][ti] * IN : null;
  let kg, p80;
  if (sx === 'male') {
    const w = waistIn >= 20 && waistIn <= 70 ? Math.round(waistIn) * IN : null;
    if (topCm && w) { const b = M.both.b; kg = b[0] + b[1] * cm + b[2] * topCm + b[3] * w; p80 = M.both.p80; }
    else if (w) { const b = M.waist.b; kg = b[0] + b[1] * cm + b[2] * w; p80 = M.waist.p80; }
    else if (topCm) { const b = M.top.b; kg = b[0] + b[1] * cm + b[2] * topCm; p80 = M.top.p80; }
    else return null;
  } else {
    const n = ASTM_NUM[num] ? num : waistIn >= 20 && waistIn <= 50 ? numFromWaist(waistIn) : null;
    const nw = n ? ASTM_NUM[n][0] * IN : null, nh = n ? ASTM_NUM[n][1] * IN : null;
    if (topCm && n) { const b = M.both.b; kg = b[0] + b[1] * cm + b[2] * topCm + b[3] * nw + b[4] * nh; p80 = M.both.p80; }
    else if (n) { const b = M.num.b; kg = b[0] + b[1] * cm + b[2] * nw + b[3] * nh; p80 = M.num.p80; }
    else if (topCm) { const b = M.top.b; kg = b[0] + b[1] * cm + b[2] * topCm; p80 = M.top.p80; }
    else return null;
  }
  const adj = BUILD_ADJ[sx], bd = adj[build] != null ? build : 'no';
  const mid = kg / KG + adj[bd], r5 = x => Math.round(x / 5) * 5;
  const lo = Math.max(80, r5(mid - p80)), hi = r5(mid + p80 + (bd === 'yes' ? adj.yesTop : 0));
  return { lo, hi, mid: Math.max(80, r5(mid)), beyond: mid > 250 };       // the study's heaviest person was 256 lb
}
/* the "Estimate my weight" panel, shared by setup and Goal suggestions. ctx() gives {metric, sex, cm}; done(est) fills the weight box */
function estBox(el, p, ctx, done) {
  const st = { top: null, num: null, build: 'no' }, c0 = ctx(), fem = c0.sex === 'female';
  el.innerHTML = `<div class="est">
    <p class="hint">A rough guess from your clothing sizes, using a formula built from 507 measured adults. It's only used for your starting targets. For most people it lands within about ${fem ? (c0.metric ? '4 kg' : '8 lb') : (c0.metric ? '6 kg' : '13 lb')}, so weigh in once when you can.</p>
    <div class="ob-label">Your usual ${fem ? 'top' : 'shirt'} size</div>
    <div class="chips wrap" id="${p}Shirt">${SIZES.map(z => `<button type="button" class="chip" data-z="${z}" aria-pressed="false">${z}</button>`).join('')}</div>
    ${fem ? `<div class="ob-label">Pants size, if you know it</div>
      <div class="chips wrap" id="${p}Num">${NUM_ORDER.map(z => `<button type="button" class="chip" data-n="${z}" aria-pressed="false">${z}</button>`).join('')}</div>
      <label>Or jeans sold by waist (${c0.metric ? 'cm' : 'inches, like 28'})<input id="${p}Waist" type="number" inputmode="decimal" placeholder="${c0.metric ? 'e.g. 71' : 'e.g. 28'}"></label>`
    : `<label>Jeans waist size, optional (${c0.metric ? 'cm' : 'the inches number, like 34'})<input id="${p}Waist" type="number" inputmode="decimal" placeholder="${c0.metric ? 'e.g. 86' : 'e.g. 34'}"></label>`}
    <div class="ob-label">Do you lift, or have a muscular build?</div>
    ${obSeg(p + 'Build', [['no', 'No'], ['bit', 'A bit'], ['yes', 'Yes']], 'no')}
    <p class="err" id="${p}EErr" hidden></p>
    <button type="button" class="btn ghost" id="${p}EGo">Estimate my weight</button>
    <p class="est-out" id="${p}EOut" hidden></p></div>`;
  const chipRow = (id, key, attr) => { if ($(id)) $(id).onclick = e => { const b = e.target.closest(`[data-${attr}]`); if (!b) return; haptic(); st[key] = st[key] === b.dataset[attr] ? null : b.dataset[attr];
    [...$(id).children].forEach(x => x.setAttribute('aria-pressed', x.dataset[attr] === st[key])); }; };
  chipRow(p + 'Shirt', 'top', 'z'); chipRow(p + 'Num', 'num', 'n');
  $(p + 'Build').onclick = e => { const b = e.target.closest('[data-v]'); if (!b) return; haptic(); st.build = b.dataset.v;
    [...$(p + 'Build').children].forEach(x => x.setAttribute('aria-pressed', x === b)); };
  $(p + 'EGo').onclick = () => {
    const c = ctx(), err = t => { $(p + 'EErr').textContent = t; $(p + 'EErr').hidden = !t; };
    const w = parseFloat($(p + 'Waist').value), waistIn = w > 0 ? (c.metric ? w / 2.54 : w) : null;
    if (!(c.cm >= 120 && c.cm <= 230)) return err('Enter your height above first.');
    if (!st.top && !st.num && !waistIn) return err(fem ? 'Pick a top size or a pants size.' : 'Pick a shirt size or enter your jeans waist.');
    if (waistIn && !(waistIn >= 20 && waistIn <= (fem ? 50 : 70))) return err(c.metric ? 'Enter the waist in centimetres, like 86.' : 'Enter the inches number from your jeans, like 34.');
    err('');
    const est = estimateWeight({ cm: c.cm, sex: c.sex, top: st.top, waistIn, num: st.num, build: st.build });
    if (!est) return err(fem ? 'Pick a top size or a pants size.' : 'Pick a shirt size or enter your jeans waist.');
    const show = v => c.metric ? `${Math.round(v * KG)} kg` : `${v} lb`;
    $(p + 'EOut').textContent = `About ${show(est.lo).replace(/ (kg|lb)$/, '')}–${show(est.hi)}. We've put ${show(est.mid)} in your weight box. Change it if you know better.`
      + (st.build === 'yes' ? ' Very muscular people can weigh more than any size-based guess shows.' : '')
      + (est.beyond ? ' This is above the weights the formula was built from, so treat it as very rough.' : '');
    $(p + 'EOut').hidden = false; haptic(); done(est);
  };
}
const EST_KEY = 'cutlog.est', EST_DAYS = 14;
function loadEst() { try { return JSON.parse(localStorage.getItem(EST_KEY)); } catch (e) { return null; } }
function saveEst(e) { try { localStorage.setItem(EST_KEY, JSON.stringify({ at: Date.now(), lo: e.lo, hi: e.hi, mid: e.mid })); } catch (er) {} }
function clearEst() { try { localStorage.removeItem(EST_KEY); } catch (e) {} }
/* was the weight in setup the estimate (not typed over)? */
const estUsed = () => !!OB.est && !!OB.calc && Math.abs(OB.calc.lbNow - OB.est.mid) < 1;
/* Two weeks after an estimate, if there's still no weigh-in, Today asks for one real weigh-in */
function renderEstBanner() {
  const b = $('estBanner'); if (!b) return;
  const e = loadEst();
  if (e && weightsArr().length) { clearEst(); b.hidden = true; return; }     // a real weigh-in replaces the guess
  b.hidden = !e || !S.onboarded || day !== todayIso() || Date.now() - e.at < EST_DAYS * 864e5;
}
function openEstReminder() {
  const e = loadEst(); if (!e) return;
  const v = x => metric() ? `${Math.round(x * KG)} kg` : `${x} lb`;
  openSheet('Time for one real weigh-in', `
    <p>Your starting targets came from an estimate of about ${v(e.lo).replace(/ (kg|lb)$/, '')}–${v(e.hi)}. One real weigh-in makes your targets and your progress much more accurate.</p>
    <p class="hint">No scale at home? Pharmacies, gyms and some grocery stores have one, or borrow a friend's. Weigh in the morning if you can, before food.</p>
    <button class="btn" id="estLog">Log my weight</button>
    <button class="btn ghost" id="estLater">Remind me next week</button>`);
  $('estLog').onclick = () => {
    closeSheet(); showTab('today'); day = todayIso(); renderAll();
    if (scale() === 'none') $('haveScale').click();
    setTimeout(() => { $('wForm').scrollIntoView({ behavior: REDUCED ? 'auto' : 'smooth', block: 'center' }); $('wIn').focus(); }, 380);
  };
  $('estLater').onclick = () => {      // shows again in 7 days
    try { localStorage.setItem(EST_KEY, JSON.stringify({ ...e, at: Date.now() - (EST_DAYS - 7) * 864e5 })); } catch (er) {}
    closeSheet(); renderEstBanner(); toast("OK, I'll ask again next week"); };
}
$('estBanner').onclick = () => { haptic(); openEstReminder(); };

/* =================== v40: WEEK VIEW, CHECK-IN, WHAT FITS, MOVE DAY, APPEARANCE =================== */
const weekStart = d => shift(d, -((parseIso(d).getDay() + 6) % 7));     // weeks run Monday to Sunday
const kc = n => Math.round(n).toLocaleString();
const rangeTxt = (a, b) => { const A = parseIso(a), B = parseIso(b), f = { month: 'short', day: 'numeric' };
  return `${A.toLocaleDateString(undefined, f)}–${A.getMonth() === B.getMonth() ? B.getDate() : B.toLocaleDateString(undefined, f)}`; };

/* Weekly budget: finished days this week (today is still in progress, so it isn't counted) */
function weekStatus(d) {
  const T = S.targets, t = todayIso(), ws = weekStart(d), m = mode(), done = [];
  let bank = 0;
  for (let i = 0; i < 7; i++) { const x = shift(ws, i); if (x >= t) break; const tt = dayTotals(x); if (!tt) continue; done.push(tt.kcal);
    // cutting/maintaining: room under the top of each day's range; building: how far above the bottom
    // v99: a free day counts against its own top; with no limit, budgeted counts the usual top, and free forgives going over
    const D = dayT(x), top = D.bankHi !== undefined ? D.bankHi : D.calHi;
    bank += m === 'gain' ? tt.kcal - D.calLo : top == null ? Math.max(0, T.calHi - tt.kcal) : top - tt.kcal; }
  if (!done.length) return null;
  const sum = done.reduce((s, k) => s + k, 0), avg = sum / done.length;
  const current = ws === weekStart(t), left = current ? 7 - ((parseIso(t).getDay() + 6) % 7) : 0;   // days left including today
  return { ws, done: done.length, avg, bank, current, left, m };
}
/* v51: finished days this week with nothing logged (they aren't counted, so the line says so).
   Days before the first day anything was ever logged don't count as missing (a new user's first week). */
function weekMissing(w) {
  const t = todayIso(), first = Object.keys(S.log).filter(k => S.log[k] && S.log[k].length).sort()[0], out = [];
  for (let i = 0; i < 7; i++) { const x = shift(w.ws, i); if (x >= t) break; if (first && x < first) continue; if (!dayTotals(x)) out.push(x); }
  return out;
}
function wkOpen(v) { try { if (v === undefined) return localStorage.getItem('cutlog.wkOpen') === '1'; localStorage.setItem('cutlog.wkOpen', v ? '1' : '0'); } catch (e) { return false; } }
function renderWeek() {
  const el = $('wk'), w = weekStatus(day); el.hidden = !w; if (!w) return;
  const T = dayT(todayIso()), good = w.bank >= 0, live = w.current && w.left > 0 && isFinite(T.calHi);   // v99: today's own top
  const fw = freeOfWeek(w.ws), wdays = Array.from({ length: 7 }, (_, i) => shift(w.ws, i)), pbw = wdays.map(x => dayT(x).pbDay).filter(Boolean);
  const one = w.left === 1 || !!(w.current && fw && fw.d >= todayIso()) || !!(w.current && wdays.some(x => x >= todayIso() && dayT(x).pbDay));   // v109: pay-back days have their own tops too   // v99: the days left have different tops, so say "today"
  const span = one ? 'today' : `a day for the ${w.left} days left (including today)`;
  const short = one ? 'today' : `a day for ${w.left} days`;
  let v, s = `From ${w.done} day${w.done > 1 ? 's' : ''} logged, avg ${kc(w.avg)} kcal.`, line = '';
  if (w.m === 'gain') v = good ? `${kc(w.bank)} kcal above your minimum` : `${kc(-w.bank)} kcal short this week`;
  else v = good ? `${kc(w.bank)} kcal banked` : `${kc(-w.bank)} kcal over this week`;
  if (live && w.m !== 'gain' && good && w.bank >= 100) { const x = kc(T.calHi + w.bank / w.left), add = kc(w.bank / w.left);
    /* v153 (Kan, 16 Dec: the ring said 1,840–2,190 while this said "Up to 2,224 today", next to "Paying back"): say how the two
       connect. The banked kcal are what earlier days came in under their own tops (pay-back days included), shared over the days left. */
    s += ` That's today's top of ${kc(T.calHi)} plus ${add} of what you banked, so you can eat up to ${x} ${span} and stay on budget for the week.`;
    line = `Up to <b>${x}</b> ${short} <span class="wk-plus">(${kc(T.calHi)} + ${add} banked)</span>`; }
  else if (live && w.m !== 'gain' && !good) { const aim = T.calHi + w.bank / w.left;
    if (aim >= T.calLo) { s += ` About ${kc(aim)} ${span} brings it back.`; line = `Aim for about <b>${kc(aim)}</b> ${short}`; }
    else { s += ' Aim for the low end of your range for the rest of the week.'; line = 'Low end of your range for the rest of the week'; } }
  else if (live && w.m === 'gain' && !good) { const x = kc(T.calLo - w.bank / w.left); s += ` About ${x} ${span} catches up.`; line = `About <b>${x}</b> ${short} catches up`; }
  if (!line && w.current && !isFinite(T.calHi)) line = 'Free day today, no limit';
  if (!line) line = `avg <b>${kc(w.avg)}</b> kcal over ${w.done} day${w.done > 1 ? 's' : ''}`;
  // v99: say how the week's free day works
  if (fw) s += ` ${DAY_NAME(fw.d)} ${fw.d < todayIso() ? 'was' : 'is'} your free day (${fw.extra > 0 ? `+${kc(fw.extra)} kcal` : 'no limit'})${pbAbout(fw.d) ? `, ${pbAbout(fw.d).short}` : fw.cut ? `, and the other days are ${kc(fw.cut)} kcal less to pay for it` : fw.pay === 'budget' ? ', paid for by this week’s budget' : ', not paid back'}.`;
  if (pbw.length) { const p = pbw[0].p; if (!(fw && fw.d === p.d && pbAbout(fw.d) && weekStart(p.d) === w.ws))   // v109: this week's pay-back days
    s += ` ${pbw.length} day${pbw.length > 1 ? 's' : ''} this week ${w.current && wdays.some(x => x >= todayIso() && dayT(x).pbDay) ? 'are' : 'were'} paying back ${p.d === shift(todayIso(), -1) ? 'yesterday' : weekStart(p.d) === w.ws ? DAY_NAME(p.d) : pbDate(p.d)}: about ${kc(pbw[0].eff)} kcal less a day.`; }
  const miss = weekMissing(w), names = miss.map(x => parseIso(x).toLocaleDateString(undefined, { weekday: 'short' }));
  const warn = miss.length ? `<span class="wk-dot" aria-hidden="true">·</span><span class="wk-warn">${miss.length} day${miss.length > 1 ? 's' : ''} not logged</span>` : '';
  // Mon-Sun strip: logged days with their calories, missing days flagged, today ringed, days ahead faint
  const t = todayIso(), first = Object.keys(S.log).filter(k => S.log[k] && S.log[k].length).sort()[0];
  const cells = Array.from({ length: 7 }, (_, i) => { const x = shift(w.ws, i), tt = dayTotals(x), d = parseIso(x);
    const c0 = x === t ? 'now' : x > t ? 'ahead' : tt ? 'ok' : (first && x < first) ? 'pre' : 'miss', cls = c0 + (fw && fw.d === x ? ' fr' : '');
    const n = c0 === 'now' ? 'today' : tt ? kc(tt.kcal) : c0 === 'miss' ? 'none' : '';
    return `<span class="wkc ${cls}" title="${esc(d.toLocaleDateString(undefined, { weekday: 'long' }) + (fw && fw.d === x ? ', free day' : ''))}"><i>${esc(d.toLocaleDateString(undefined, { weekday: 'narrow' }))}</i><b></b><em>${n}</em></span>`; }).join('');
  const m = miss.length ? `<p class="wk-s wk-m" id="wkMiss">${esc(names.join(', '))} not logged, so ${miss.length > 1 ? 'they’re' : 'it’s'} not counted.</p>` : '';
  el.innerHTML = `<details class="wkd" id="wkD"${wkOpen() ? ' open' : ''}><summary><span class="wk-k">${w.current ? 'This week' : 'That week'}</span><span class="wk-v ${good ? 'ok' : 'hi'}">${v}</span><svg class="wk-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg><span class="wk-line" id="wkLine"><span>${line}</span>${warn}</span></summary><div class="wk-body"><div class="wk-days" id="wkDays">${cells}</div><p class="wk-s">${esc(s)}</p>${m}<button class="wk-more" id="wkMore" type="button">See past weeks and months${CHEV_R}</button></div></details>`;
  $('wkMore').onclick = () => openHistory(ym(day));   // v55
  $('wkD').addEventListener('toggle', e => { wkOpen(e.target.open); if (e.target.open && typeof haptic === 'function') try { haptic(); } catch (x) {} });
}

/* =================== v55: HISTORY (calendar by month) AND FULL WEIGHT HISTORY ===================
   Two pages (panels) that only read what's already saved. Nothing new is stored: the month and range being looked at
   live in memory. History opens from This week ("See past weeks and months") and Trends → Calories; the weight page
   opens by tapping a weight chart (Today or Trends) or "See full weight history". */
const ym = d => d.slice(0, 7);
const monthName = (m, short) => parseIso(m + '-01').toLocaleDateString(undefined, short ? { month: 'short', year: 'numeric' } : { month: 'long', year: 'numeric' });
const addMonth = (m, n) => { const d = parseIso(m + '-01'); d.setMonth(d.getMonth() + n); return iso(d).slice(0, 7); };
function monthDays(m) { const out = []; for (let x = m + '-01'; ym(x) === m; x = shift(x, 1)) out.push(x); return out; }
function firstLogDay() { return Object.keys(S.log).filter(k => S.log[k] && S.log[k].length).sort()[0] || null; }
function historyStart() { const a = [firstLogDay(), weightsArr()[0]?.date].filter(Boolean).sort()[0]; return ym(a && a < todayIso() ? a : todayIso()); }
const signed = (n, f = kc) => (n > 0 ? '+' : n < 0 ? '−' : '') + f(Math.abs(n));
/* a day's colour, same as the Trends calorie bars: over the range, in it, or under it */
function dayClass(x, tt, t, first) {
  if (x > t) return 'ahead';
  if (x === t) return 'now';
  if (tt) { const D = dayT(x); return kcalOver(tt.kcal, D) ? 'over' : kcalIn(tt.kcal, D) ? 'ok' : 'under'; }   // v99: each day's own targets
  return first && x >= first ? 'miss' : 'pre';
}
/* a month's numbers, from finished days only (today is still in progress) */
function monthStats(m) {
  const T = S.targets, t = todayIso(), first = firstLogDay(), days = monthDays(m).filter(x => x < t);
  const tots = days.map(dayTotals).filter(Boolean), n = tots.length, avg = k => n ? tots.reduce((a, x) => a + x[k], 0) / n : null;
  const ws = weightsArr().filter(w => ym(w.date) === m).map(w => w.lb);
  return { m, n, kcal: avg('kcal'), pro: avg('pro'), inRange: days.filter(x => { const tt = dayTotals(x); return tt && kcalIn(tt.kcal, dayT(x)); }).length,
    proHit: days.filter(x => { const tt = dayTotals(x); return tt && proHit(tt.pro, baseT(x)); }).length, miss: days.filter(x => first && x >= first && !dayTotals(x)).length,
    wavg: ws.length ? ws.reduce((a, b) => a + b, 0) / ws.length : null, weighs: ws.length, wlo: ws.length ? Math.min(...ws) : null, whi: ws.length ? Math.max(...ws) : null };
}
const monthList = () => { const out = [], s = historyStart(); for (let m = ym(todayIso()); m >= s; m = addMonth(m, -1)) out.push(m); return out; };
/* laptop: these two panels get a wider window. The class comes off when the panel closes (after it has faded) or is replaced. */
let wideTok = 0;
function wideSheet() {
  const tok = ++wideTok; sheetEl.classList.add('wide');
  return () => queueMicrotask(() => { if (wideTok !== tok) return; if (SH.open) sheetEl.classList.remove('wide');
    else setTimeout(() => { if (wideTok === tok && !SH.open) sheetEl.classList.remove('wide'); }, 380); });
}
const CHEV_L = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>', CHEV_R = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';

/* ---- History: a calendar for one month, with each week's bank, and every month listed underneath ---- */
const HS = { m: null };
function openHistory(m) {
  HS.m = m && m >= historyStart() && m <= ym(todayIso()) ? m : ym(todayIso());
  openSheet('History', '<div class="hs" id="hsWrap"></div>', wideSheet());
  renderHistory();
  sheetBody.onclick = e => {
    const d = e.target.closest('[data-hd]'), mm = e.target.closest('[data-hm]'), nav = e.target.closest('[data-hn]');
    if (d && !d.disabled) { if (HS.swiped) return; closeSheet(); day = d.dataset.hd; showTab('today'); renderAll(); return; }
    if (mm) { HS.m = mm.dataset.hm; haptic(); renderHistory(); sheetBody.scrollTo({ top: 0, behavior: REDUCED ? 'auto' : 'smooth' }); return; }
    if (nav && !nav.disabled) historyMove(+nav.dataset.hn);
    if (e.target.closest('#hsShare')) { haptic(); openRecap('month', HS.m); }   // v98
  };
}
function historyMove(n) {
  const m = addMonth(HS.m, n); if (m < historyStart() || m > ym(todayIso())) return;
  HS.m = m; haptic(); renderHistory(n);
}
function historyCal(m) {
  const T = S.targets, t = todayIso(), first = firstLogDay(), days = monthDays(m), last = days[days.length - 1];
  let h = ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(x => `<span class="hs-dh" aria-hidden="true">${x}</span>`).join('') + '<span class="hs-dh hs-dw" aria-hidden="true">Week</span>';
  for (let w = weekStart(days[0]); w <= last; w = shift(w, 7)) {
    for (let i = 0; i < 7; i++) {
      const x = shift(w, i); if (ym(x) !== m) { h += '<span class="hc out"></span>'; continue; }
      const tt = dayTotals(x), c = dayClass(x, tt, t, first), pro = tt && proHit(tt.pro, baseT(x)), dt = parseIso(x), fr = !!freeOf(x);
      const say = `${dt.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}${fr ? ', free day' : ''}: ${tt ? `${kc(tt.kcal)} kcal, ${Math.round(tt.pro)}g protein` : c === 'miss' ? 'not logged' : 'nothing logged'}`;
      h += `<button class="hc ${c}${fr ? ' fr' : ''}" data-hd="${x}"${c === 'ahead' ? ' disabled' : ''} aria-label="${esc(say)}"><i>${dt.getDate()}</i><em>${tt ? kc(tt.kcal) : c === 'miss' ? '–' : ''}</em><s${pro ? ' class="on"' : ''}></s></button>`;
    }
    const st = w < t ? weekStatus(w) : null;   // the week's finished, logged days, measured like This week
    h += st ? `<span class="hw ${st.bank >= 0 ? 'ok' : 'hi'}" title="${st.bank >= 0 ? (st.m === 'gain' ? 'Above your minimum' : 'Banked') : (st.m === 'gain' ? 'Short' : 'Over')} that week">${signed(st.bank)}</span>` : '<span class="hw"></span>';
  }
  return h;
}
function renderHistory(dir) {
  const box = $('hsWrap'); if (!box) return;
  const m = HS.m, s = monthStats(m), prev = monthStats(addMonth(m, -1)), T = S.targets, cur = m === ym(todayIso());
  const wch = s.wavg != null && prev.wavg != null ? s.wavg - prev.wavg : null;
  const tile = (v, k, id) => `<div${id ? ` id="${id}"` : ''}><span class="v">${v}</span><span class="k">${k}</span></div>`;
  const note = s.n ? `${s.n} day${s.n > 1 ? 's' : ''} logged${s.miss ? `, ${s.miss} not logged` : ''}${cur ? ' so far (today isn’t counted until it’s over)' : ''}. Protein target hit on ${s.proHit} of them.`
    : cur ? 'Nothing logged yet this month (today isn’t counted until it’s over).' : 'Nothing logged this month.';
  const rows = monthList().map(x => { const a = monthStats(x), b = monthStats(addMonth(x, -1)), d = a.wavg != null && b.wavg != null ? a.wavg - b.wavg : null;
    const sub = a.n ? `${a.n} day${a.n > 1 ? 's' : ''} · avg ${kc(a.kcal)} kcal · ${Math.round(a.pro)}g protein · ${a.inRange} in range` : 'No food logged';
    const right = a.wavg != null ? `<span class="r"><b>${fW(a.wavg)}</b><small class="${d == null ? '' : goodness(d)}">${d == null ? `avg ${wU()}` : `${signed(d, fW)} ${wU()}`}</small></span>` : '<span class="r"></span>';
    return `<button class="hm" data-hm="${x}"${x === m ? ' aria-current="true"' : ''}><b>${esc(monthName(x))}</b>${right}<small>${esc(sub)}</small></button>`; }).join('');
  box.innerHTML = `<div class="hs-nav"><button type="button" data-hn="-1" aria-label="Earlier month"${m <= historyStart() ? ' disabled' : ''}>${CHEV_L}</button><b id="hsMonth">${esc(monthName(m))}</b><button type="button" data-hn="1" aria-label="Later month"${cur ? ' disabled' : ''}>${CHEV_R}</button></div>`
    + `<div class="hs-sum" id="hsSum">${tile(s.kcal != null ? kc(s.kcal) : '–', 'avg kcal')}${tile(s.pro != null ? Math.round(s.pro) + '<small>g</small>' : '–', 'avg protein')}${tile(s.n ? `${s.inRange}<small>/${s.n}</small>` : '–', 'days in range')}${tile(s.wavg != null ? fW(s.wavg) : '–', wch != null ? `avg ${wU()}, <span class="${goodness(wch)}">${signed(wch, fW)}</span>` : `avg ${wU()}`)}</div>`
    + `<p class="hint" id="hsNote">${esc(note)}</p>`
    + (!cur && s.n >= RC_MIN ? `<button class="linkbtn" id="hsShare" type="button">Share ${esc(monthName(m))} as a recap</button>` : '')
    + `<div class="hs-cal" id="hsCal" role="group" aria-label="${esc(monthName(m))}">${historyCal(m)}</div>`
    + `<div class="hs-leg"><span><i class="ok"></i>In range</span><span><i class="over"></i>Over</span><span><i class="under"></i>Under</span><span><i class="miss"></i>Not logged</span><span><i class="dot"></i>Protein hit</span>${monthDays(m).some(x => freeOf(x)) ? '<span id="hsFreeLeg"><i class="fr">✦</i>Free day</span>' : ''}</div>`
    + `<p class="hint">Tap a day to open it. <b>Week</b> is what that week banked (green) or went over (orange) against ${kc(mode() === 'gain' ? T.calLo : T.calHi)} a day, counting only days you logged, like This week.${monthDays(m).some(x => freeOf(x)) ? ' A free day, and the days paying for it, count against their own range.' : ''}${monthDays(m).some(x => dayT(x).pbDay) ? ' Days paying back a day that went over count against their lower range.' : ''} Swipe the calendar for other months.</p>`
    + `<h3 class="hs-h">By month</h3><div class="hs-months" id="hsMonths">${rows}</div>`;
  if (dir && !REDUCED) { const c = $('hsCal'); c.style.setProperty('--dx', dir > 0 ? '24px' : '-24px'); replay(c, 'hs-in'); }
  // swipe the calendar left or right for the next or previous month
  const cal = $('hsCal'); let x0 = null, y0 = 0;
  cal.addEventListener('pointerdown', e => { x0 = e.clientX; y0 = e.clientY; HS.swiped = false; });
  cal.addEventListener('pointerup', e => { if (x0 == null) return; const dx = e.clientX - x0, dy = e.clientY - y0; x0 = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > 2 * Math.abs(dy)) { HS.swiped = true; setTimeout(() => { HS.swiped = false; }, 350); historyMove(dx < 0 ? 1 : -1); } });
  cal.addEventListener('pointercancel', () => { x0 = null; });
}

/* ---- Full weight history: every weigh-in, the trend line, the goal, drag to read any day, and monthly averages ---- */
const WH_R = [['1m', '1M', 30], ['3m', '3M', 91], ['6m', '6M', 182], ['1y', '1Y', 365], ['all', 'All', 0]];
const WH = { r: '3m', pts: null };
function openWeightHistory() {
  openSheet('Weight history', `<div class="chips wh-r" id="whRange" role="group" aria-label="Range">${WH_R.map(([k, l]) => `<button class="chip" data-wr="${k}" aria-pressed="${k === WH.r}">${l}</button>`).join('')}</div><div class="wh" id="whWrap"></div>`, wideSheet());
  renderWeightHistory();
  sheetBody.onclick = e => { const b = e.target.closest('[data-wr]'); if (!b || b.dataset.wr === WH.r) return;
    WH.r = b.dataset.wr; [...$('whRange').children].forEach(c => c.setAttribute('aria-pressed', c === b)); haptic(); renderWeightHistory(); };
}
function whRead(i) {
  const p = WH.pts && WH.pts[i]; if (!p) return;
  $('whRead').innerHTML = `<span class="dt">${esc(parseIso(p.date).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }))}${i === WH.pts.length - 1 ? ' · latest' : ''}</span><span class="n">${p.lb.toFixed(1)}<small>${wU()}</small></span><span class="tr">trend ${p.avg.toFixed(1)}</span>`;
  const cur = $('whCur'); if (cur) { cur.setAttribute('transform', `translate(${p.x.toFixed(1)},0)`); $('whCurD').setAttribute('cy', p.y.toFixed(1)); cur.style.opacity = 1; }
  WH.i = i;
}
function whSpanTxt(d0) {
  const n = daysBetween(d0, todayIso()) + 1, when = parseIso(d0).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `Change and rate: your trend line, ${when} to today (${n} days).`;
}
function renderWeightHistory() {
  const box = $('whWrap'); if (!box) return;
  const t = todayIso(), all = weightsArr().map(w => ({ date: w.date, lb: toW(w.lb) }));
  const r = WH_R.find(x => x[0] === WH.r), from = r[2] ? shift(t, -(r[2] - 1)) : (all[0] ? all[0].date : t);
  const pts = all.filter(w => w.date >= from);
  if (pts.length < 2) {
    WH.pts = null;
    box.innerHTML = `<p class="empty" id="whEmpty">${all.length < 2 ? 'Two or more weigh-ins will draw your full history here.' : 'Fewer than two weigh-ins in this range. Try a longer one.'}</p>`;
    return;
  }
  const W = Math.max(280, Math.round(box.clientWidth || sheetBody.clientWidth - 36)), H = Math.round(Math.min(260, Math.max(190, W * 0.5))), L = 34, R = 10, T0 = 12, B = 24;
  const G = S.targets.goal ? toW(S.targets.goal) : null, vals = pts.map(p => p.lb);
  const withG = G != null && G >= Math.min(...vals) - 3 && G <= Math.max(...vals) + 3;
  const lo = Math.floor(Math.min(...vals, ...(withG ? [G] : [])) - 1), hi = Math.ceil(Math.max(...vals, ...(withG ? [G] : [])) + 1);
  const t0 = parseIso(from).getTime(), t1 = Math.max(parseIso(t).getTime(), t0 + 864e5);
  const X = s => L + (parseIso(s).getTime() - t0) / (t1 - t0) * (W - L - R), Y = v => T0 + (hi - v) / (hi - lo) * (H - T0 - B);
  WH.pts = pts.map(p => { const avg = avgBetween(all, shift(p.date, -6), p.date); return { ...p, avg, x: X(p.date), y: Y(p.lb), ya: Y(avg) }; });
  const line = WH.pts.map(p => `${p.x.toFixed(1)},${p.ya.toFixed(1)}`).join(' ');
  const txt = 'font-size="11" fill="var(--muted)" font-family="Barlow, system-ui, sans-serif"';
  let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Weight from ${esc(shortDate(from))} to today"><defs><linearGradient id="whg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--accent)" stop-opacity=".2"/><stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>`;
  niceTicks(lo, hi).forEach(v => { svg += `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line)"/><text x="${L - 6}" y="${Y(v) + 4}" text-anchor="end" ${txt}>${v}</text>`; });
  // month starts along the bottom (labels skipped where they'd crowd)
  let lastX = -99; const mk = [];
  for (let m = addMonth(ym(from), 1); m <= ym(t); m = addMonth(m, 1)) mk.push(m);
  if (r[2] && r[2] <= 30) mk.length = 0;
  mk.forEach(m => { const x = X(m + '-01'); svg += `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${T0}" y2="${H - B}" stroke="var(--line)" stroke-dasharray="2 3"/>`;
    if (x - lastX >= 30 && x > L + 26 && x < W - R - 30) { const d = parseIso(m + '-01'); svg += `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="middle" ${txt}>${esc(d.toLocaleDateString(undefined, d.getMonth() === 0 ? { month: 'short', year: '2-digit' } : { month: 'short' }))}</text>`; lastX = x; } });
  if (!mk.length) svg += `<text x="${L}" y="${H - 6}" ${txt}>${esc(parseIso(from).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</text>`;
  svg += `<text x="${W - R}" y="${H - 6}" text-anchor="end" ${txt}>Today</text>`;
  if (withG) svg += `<line x1="${L}" x2="${W - R}" y1="${Y(G)}" y2="${Y(G)}" stroke="var(--protein)" stroke-width="1.5" stroke-dasharray="5 4"/><text x="${L + 4}" y="${Y(G) - 5}" font-size="11" fill="var(--protein)" font-family="Barlow, system-ui, sans-serif">Goal ${fWs(S.targets.goal)}</text>`;
  const p0 = WH.pts[0], pn = WH.pts[WH.pts.length - 1];
  svg += `<polygon points="${p0.x.toFixed(1)},${H - B} ${line} ${pn.x.toFixed(1)},${H - B}" fill="url(#whg)"/>`;
  const rd = WH.pts.length > 120 ? 2 : 3;
  WH.pts.forEach(p => { svg += `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${rd}" fill="var(--muted)" opacity=".5"/>`; });
  svg += `<polyline class="draw" pathLength="1" points="${line}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>`;
  svg += `<g id="whCur" style="opacity:0"><line x1="0" x2="0" y1="${T0}" y2="${H - B}" stroke="var(--ink)" stroke-opacity=".35" stroke-width="1.5"/><circle id="whCurD" cx="0" cy="0" r="5.5" fill="var(--ink)" stroke="var(--surface)" stroke-width="2"/></g>`;
  svg += `<rect x="${L}" y="0" width="${W - L - R}" height="${H}" fill="transparent"/></svg>`;
  // the range in numbers
  const rate = WH.pts.length >= 3 && daysBetween(p0.date, pn.date) >= RATE_MIN_SPAN ? slopePerWeek(WH.pts.map(p => ({ date: p.date, lb: p.avg }))) : null, ch = pn.avg - p0.avg, low = WH.pts.reduce((a, p) => p.lb < a.lb ? p : a), Gd = G != null ? pn.avg - G : null;
  const tile = (v, k, cls) => `<div><span class="v${cls ? ' ' + cls : ''}">${v}</span><span class="k">${k}</span></div>`;
  const stats = tile(signed(ch, n => n.toFixed(1)), `${wU()} change`, goodness(fromW(ch))) + tile(rate == null ? '–' : signed(rate, n => n.toFixed(1)), `${wU()} a week`, rate == null ? '' : goodness(fromW(rate)))
    + tile(low.lb.toFixed(1), `lowest, ${esc(parseIso(low.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}`) + tile(Gd == null ? '–' : Math.abs(Gd).toFixed(1), Gd == null ? 'to goal' : mode() === 'maintain' ? `${wU()} from goal` : `${wU()} to goal`);
  // months, newest first
  const months = []; all.forEach(w => { const m = ym(w.date), x = months[months.length - 1]; if (x && x.m === m) x.v.push(w.lb); else months.push({ m, v: [w.lb] }); });
  const mrows = months.map((x, i) => { const a = x.v.reduce((s, v) => s + v, 0) / x.v.length, b = i ? months[i - 1].v.reduce((s, v) => s + v, 0) / months[i - 1].v.length : null, d = b == null ? null : a - b;
    return `<div class="whm"><b>${esc(monthName(x.m))}</b><span class="r"><b>${a.toFixed(1)}</b><small class="${d == null ? '' : goodness(fromW(d))}">${d == null ? `avg ${wU()}` : `avg · ${signed(d, n => n.toFixed(1))} ${wU()}`}</small></span><small>${x.v.length} weigh-in${x.v.length > 1 ? 's' : ''} · ${Math.min(...x.v).toFixed(1)}–${Math.max(...x.v).toFixed(1)}</small></div>`; }).reverse().join('');
  box.innerHTML = `<div class="wh-read" id="whRead" aria-live="polite"></div><div class="wh-chart" id="whChart">${svg}</div>`
    + `<p class="hint">Dots are weigh-ins; the line is your 7-day average${withG ? ' and the dashed line your goal' : ''}. Drag along the chart to read any day.</p>`
    + `<div class="hs-sum wh-stats" id="whStats">${stats}</div>`
    + `<p class="hint" id="whSpan">${whSpanTxt(p0.date)}</p>`
    + `<h3 class="hs-h">By month</h3><div class="hs-months" id="whMonths">${mrows}</div>`;
  whRead(WH.pts.length - 1);
  // drag (or tap) along the chart to read the nearest weigh-in; arrow keys step through them
  const svgEl = $('whChart').querySelector('svg'), at = e => { const b = svgEl.getBoundingClientRect(), x = (e.clientX - b.left) * W / b.width;
    let k = 0; WH.pts.forEach((p, j) => { if (Math.abs(p.x - x) < Math.abs(WH.pts[k].x - x)) k = j; }); if (k !== WH.i) { whRead(k); } };
  let down = false;
  svgEl.addEventListener('pointerdown', e => { down = true; try { svgEl.setPointerCapture(e.pointerId); } catch (x) {} at(e); });
  svgEl.addEventListener('pointermove', e => { if (down || e.pointerType === 'mouse') at(e); });
  ['pointerup', 'pointercancel'].forEach(n => svgEl.addEventListener(n, () => { down = false; }));
  svgEl.setAttribute('tabindex', '0');
  svgEl.addEventListener('keydown', e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); whRead(Math.max(0, Math.min(WH.pts.length - 1, WH.i + (e.key === 'ArrowLeft' ? -1 : 1)))); } });
}

/* ways in: the weight charts (tap them), "See full weight history" and "See calendar by month" */
const openWH = () => { if (weightsArr().length >= 2) openWeightHistory(); };
$('chart').addEventListener('click', openWH); $('tWeightChart').addEventListener('click', openWH);
$('wHist').onclick = openWH; $('tWHist').onclick = openWH;
$('tCalHist').onclick = () => openHistory();

/* ===================== v87: NUTRIENT HISTORY ===================== */
/* Kan (4 Nov): tapping protein, carbs and fibre on Trends should open a full history like "See full weight history".
   One panel, three kinds: protein, carbs and fat, fibre. Daily bars (coloured like the Trends cards), a 7-day average line,
   the target (protein) or the 25–38g band (fibre), drag to read any day, the range in numbers and every month underneath.
   Days count the same way as the Trends cards: protein from every logged day, fibre only on days where some food has fibre
   data, carbs and fat only on days where most food has carb data (dayMac().enough). Averages use finished days (today is in
   progress). Read-only: the kind, range and Carbs/Fat choice live in memory; nothing is stored. */
const NH = { k: 'pro', r: '3m', mk: 'carb', pts: null, i: 0 };
const NH_KIND = {
  pro: { title: 'Protein history', name: 'protein' },
  mac: { title: 'Carbs and fat history', name: 'carbs and fat' },
  fib: { title: 'Fibre history', name: 'fibre' }
};
/* one day's value for what's being charted (null = no data that day, never zero) */
function nhVal(k, d, cache) {
  if (k === 'pro') { const t = dayTotals(d); return t ? t.pro : null; }
  if (k === 'fib') { const f = dayFib(d); return f.known || f.part ? f.g : null; }
  const m = cache[d] || (cache[d] = dayMac(d)); return m.enough ? m : null;     // carbs and fat: the whole object
}
const nhHit = (k, v) => k === 'pro' ? proHit(v) : k === 'fib' ? Math.round(v) >= FIB_LO : false;
function nhColor(k, v) {
  if (k === 'pro') return proHit(v) ? 'var(--protein)' : 'var(--accent)';
  if (k === 'fib') return v >= FIB_LO ? 'var(--protein)' : 'var(--accent)';
  return NH.mk === 'fat' ? 'var(--fat)' : 'var(--carb)';
}
function nhStep(max) { for (const s of [5, 10, 20, 25, 50, 100, 200, 250, 500]) if (max / s <= 4.5) return s; return 1000; }
function openNutHistory(k) {
  NH.k = NH_KIND[k] ? k : 'pro';
  const which = NH.k === 'mac' ? `<div class="seg2" id="nhWhich" role="group" aria-label="Show">${[['carb', 'Carbs'], ['fat', 'Fat']].map(([v, l]) => `<button type="button" data-nk="${v}" aria-pressed="${v === NH.mk}">${l}</button>`).join('')}</div>` : '';
  openSheet(NH_KIND[NH.k].title, `<div class="chips wh-r" id="nhRange" role="group" aria-label="Range">${WH_R.map(([kk, l]) => `<button class="chip" data-nr="${kk}" aria-pressed="${kk === NH.r}">${l}</button>`).join('')}</div>${which}<div class="wh" id="nhWrap"></div>`, wideSheet());
  renderNutHistory();
  sheetBody.onclick = e => {
    const b = e.target.closest('[data-nr]'), w = e.target.closest('[data-nk]'), o = e.target.closest('#nhOpen');
    if (o) { const p = NH.pts && NH.pts[NH.i]; if (!p) return; closeSheet(); day = p.date; showTab('today'); renderAll(); return; }
    if (b && !b.disabled && b.dataset.nr !== NH.r) { NH.r = b.dataset.nr; [...$('nhRange').children].forEach(c => c.setAttribute('aria-pressed', c === b)); haptic(); renderNutHistory(); }
    if (w && w.dataset.nk !== NH.mk) { NH.mk = w.dataset.nk; [...$('nhWhich').children].forEach(c => c.setAttribute('aria-pressed', c === w)); haptic(); renderNutHistory(); }
  };
}
const nhG = v => `${Math.round(v)}<small>g</small>`;
function nhRead(i) {
  const p = NH.pts && NH.pts[i]; if (!p) return;
  const k = NH.k, word = k === 'mac' ? (NH.mk === 'fat' ? 'fat' : 'carbs') : NH_KIND[k].name;
  const extra = k === 'mac' ? `<span class="tr2">${NH.mk === 'fat' ? `${Math.round(p.m.carb)}g carbs` : `${Math.round(p.m.fat)}g fat`}</span>` : '';
  $('nhRead').innerHTML = `<span class="dt">${esc(parseIso(p.date).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }))}${p.date === todayIso() ? ' · today so far' : ''}</span>`
    + `<span class="n">${Math.round(p.v)}<small>g ${word}</small></span><span class="tr">7-day avg ${Math.round(p.avg)}g</span>${extra}<button class="linkbtn nh-open" id="nhOpen" type="button">Open day</button>`;
  const cur = $('nhCur'); if (cur) { cur.setAttribute('transform', `translate(${p.x.toFixed(1)},0)`); $('nhCurD').setAttribute('cy', p.ya.toFixed(1)); cur.style.opacity = 1; }
  NH.i = i;
}
function renderNutHistory() {
  const box = $('nhWrap'); if (!box) return;
  const k = NH.k, t = todayIso(), cache = {}, first = firstLogDay();
  const val = d => { const v = nhVal(k, d, cache); return v == null ? null : k === 'mac' ? v[NH.mk] : v; };
  // the first day with this kind of data
  let start = null; if (first) for (let d = first; d <= t; d = shift(d, 1)) if (nhVal(k, d, cache) != null) { start = d; break; }
  /* v88: a range only lights up once your data is longer than the range before it (until you've logged more than a month, only
     1M and All); a longer range would show exactly the same days. If the remembered range isn't on yet, the longest one that is is used. */
  const span = start ? daysBetween(start, t) + 1 : 0, rOn = WH_R.map(([kk, , dd], i) => !dd || i === 0 || span > WH_R[i - 1][2]);
  if (!rOn[WH_R.findIndex(x => x[0] === NH.r)]) NH.r = WH_R[rOn.lastIndexOf(true, WH_R.length - 2)][0];
  const rb = $('nhRange'); if (rb) [...rb.children].forEach((c, i) => { c.disabled = !rOn[i]; c.setAttribute('aria-pressed', c.dataset.nr === NH.r);
    c.title = rOn[i] ? '' : `Comes on once you've logged more than ${WH_R[i - 1][1] === '1M' ? 'a month' : WH_R[i - 1][1].replace('M', ' months').replace('1Y', 'a year')}`; });
  const r = WH_R.find(x => x[0] === NH.r), from0 = r[2] ? shift(t, -(r[2] - 1)) : start, from = start && from0 < start ? start : from0;
  const days = []; if (start) for (let d = from; d <= t; d = shift(d, 1)) days.push(d);
  const vals = days.map(val), have = vals.filter(v => v != null).length;
  if (!start || have < 2) {
    NH.pts = null;
    const what = k === 'pro' ? 'Log food on two or more days to see your protein history here.' : k === 'fib' ? 'Two or more days with fibre data will draw your history here.' : 'Two or more days where most food has carb data will draw your history here.';
    box.innerHTML = `<p class="empty" id="nhEmpty">${!start || r[2] === 0 || from === start ? what : 'Fewer than two days with data in this range. Try a longer one.'}</p>`;
    return;
  }
  const W = Math.max(280, Math.round(box.clientWidth || sheetBody.clientWidth - 36)), H = Math.round(Math.min(260, Math.max(190, W * 0.5))), L = 34, R = 10, T0 = 12, B = 24, n = days.length;
  const T = S.targets, line = k === 'pro' ? T.protein : null, band = k === 'fib' ? [FIB_LO, FIB_HI] : null;
  const max = Math.max(line || 0, band ? band[1] : 0, ...vals.map(v => v || 0)) * 1.1 || 1;
  const Y = v => T0 + (1 - v / max) * (H - T0 - B), bw = (W - L - R) / n, X = i => L + (i + 0.5) * bw;
  const txt = 'font-size="11" fill="var(--muted)" font-family="Barlow, system-ui, sans-serif"';
  let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(NH_KIND[k].title)} from ${esc(shortDate(from))} to today">`;
  const st = nhStep(max); for (let v = st; v < max; v += st) svg += `<line x1="${L}" x2="${W - R}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" stroke="var(--line)"/><text x="${L - 6}" y="${(Y(v) + 4).toFixed(1)}" text-anchor="end" ${txt}>${v}</text>`;
  if (band) svg += `<rect x="${L}" width="${W - L - R}" y="${Y(band[1]).toFixed(1)}" height="${(Y(band[0]) - Y(band[1])).toFixed(1)}" fill="var(--protein)" opacity=".12"/>`;
  // month starts along the bottom (labels skipped where they'd crowd), like Weight history
  let lastX = -99; const mk = [];
  for (let m = addMonth(ym(from), 1); m <= ym(t); m = addMonth(m, 1)) mk.push(m);
  if (n <= 31) mk.length = 0;
  mk.forEach(m => { const i = days.indexOf(m + '-01'); if (i < 0) return; const x = L + i * bw;
    svg += `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${T0}" y2="${H - B}" stroke="var(--line)" stroke-dasharray="2 3"/>`;
    if (x - lastX >= 30 && x > L + 26 && x < W - R - 30) { const d = parseIso(m + '-01'); svg += `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="middle" ${txt}>${esc(d.toLocaleDateString(undefined, d.getMonth() === 0 ? { month: 'short', year: '2-digit' } : { month: 'short' }))}</text>`; lastX = x; } });
  if (!mk.length) svg += `<text x="${L}" y="${H - 6}" ${txt}>${esc(parseIso(from).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</text>`;
  svg += `<text x="${W - R}" y="${H - 6}" text-anchor="end" ${txt}>Today</text>`;
  const bwd = Math.max(1, bw * (n > 120 ? 0.8 : 0.7));
  vals.forEach((v, i) => { if (v == null) return; svg += `<rect class="bar" x="${(X(i) - bwd / 2).toFixed(1)}" y="${Y(v).toFixed(1)}" width="${bwd.toFixed(1)}" height="${(H - B - Y(v)).toFixed(1)}" rx="${Math.min(3, bwd / 2).toFixed(1)}" fill="${nhColor(k, v)}"${days[i] === t ? ' opacity=".55"' : ''}/>`; });
  if (line) svg += `<line x1="${L}" x2="${W - R}" y1="${Y(line).toFixed(1)}" y2="${Y(line).toFixed(1)}" stroke="var(--protein)" stroke-width="1.5" stroke-dasharray="5 4"/><text x="${L + 4}" y="${(Y(line) - 5).toFixed(1)}" font-size="11" fill="var(--protein)" font-family="Barlow, system-ui, sans-serif">Target ${line}g</text>`;
  // the 7-day average of the days with data, drawn through each one
  NH.pts = []; vals.forEach((v, i) => { if (v == null) return; const w = vals.slice(Math.max(0, i - 6), i + 1).filter(x => x != null);
    NH.pts.push({ date: days[i], v, avg: w.reduce((a, b) => a + b, 0) / w.length, x: X(i), m: k === 'mac' ? nhVal(k, days[i], cache) : null }); });
  NH.pts.forEach(p => { p.ya = Y(p.avg); });
  svg += `<polyline class="draw" pathLength="1" points="${NH.pts.map(p => `${p.x.toFixed(1)},${p.ya.toFixed(1)}`).join(' ')}" fill="none" stroke="var(--ink)" stroke-opacity=".75" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>`;
  svg += `<g id="nhCur" style="opacity:0"><line x1="0" x2="0" y1="${T0}" y2="${H - B}" stroke="var(--ink)" stroke-opacity=".35" stroke-width="1.5"/><circle id="nhCurD" cx="0" cy="0" r="5" fill="var(--ink)" stroke="var(--surface)" stroke-width="2"/></g>`;
  svg += `<rect x="${L}" y="0" width="${W - L - R}" height="${H}" fill="transparent"/></svg>`;
  // the range in numbers: finished days only (today is still in progress)
  const done = NH.pts.filter(p => p.date < t), nD = done.length, av = f => nD ? done.reduce((a, p) => a + f(p), 0) / nD : null;
  const last7 = done.filter(p => p.date >= shift(t, -7)), a7 = last7.length ? last7.reduce((a, p) => a + p.v, 0) / last7.length : null;
  const top = NH.pts.reduce((a, p) => p.v > a.v ? p : a), topD = esc(parseIso(top.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
  const tile = (v, kk) => `<div><span class="v">${v}</span><span class="k">${kk}</span></div>`;
  let stats, extra = '', note;
  if (k === 'mac') {
    const aC = av(p => p.m.carb), aF = av(p => p.m.fat);
    stats = tile(aC == null ? '–' : nhG(aC), 'avg carbs') + tile(aF == null ? '–' : nhG(aF), 'avg fat') + tile(nhG(top.v), `most ${NH.mk === 'fat' ? 'fat' : 'carbs'}, ${topD}`) + tile(nD || '–', `day${nD === 1 ? '' : 's'} counted`);
    if (nD) extra = `<div class="mac-wrap" id="nhSplit">${macSplitHtml(av(p => p.m.pro), aC, aF)}</div>`;
    note = `Bars are each day's ${NH.mk === 'fat' ? 'fat' : 'carbs'}; the line is your 7-day average. Only days where most of the food has carb data are shown, like the Trends card. Drag along the chart to read any day.`;
  } else {
    const hits = done.filter(p => nhHit(k, p.v)).length;
    stats = tile(nD ? nhG(av(p => p.v)) : '–', 'avg a day') + tile(a7 == null ? '–' : nhG(a7), 'last 7 days')
      + tile(nD ? `${hits}<small>/${nD}</small>` : '–', k === 'pro' ? 'days at target' : `days ${FIB_LO}g+`) + tile(nhG(top.v), `highest, ${topD}`);
    note = k === 'pro' ? `Bars are each day's protein (green when you hit ${T.protein}g); the line is your 7-day average and the dashed line your target. Drag along the chart to read any day.`
      : `Bars are each day's fibre (green at ${FIB_LO}g or more); the line is your 7-day average and the band the ${FIB_LO}–${FIB_HI}g most adults aim for. Days with no fibre data are left out, and foods without it aren't counted, so real totals can be higher.`;
  }
  // months, newest first (finished days only)
  const months = []; NH.pts.filter(p => p.date < t).forEach(p => { const m = ym(p.date), x = months[months.length - 1]; if (x && x.m === m) x.p.push(p); else months.push({ m, p: [p] }); });
  const mAvg = ps => ps.reduce((a, p) => a + p.v, 0) / ps.length;
  const mrows = months.map((x, i) => { const a = mAvg(x.p), b = i ? mAvg(months[i - 1].p) : null, d = b == null ? null : a - b;
    const cls = d == null || k === 'mac' || Math.round(d) === 0 ? '' : d > 0 ? 'good' : 'bad';
    const sub = k === 'pro' ? `${x.p.length} day${x.p.length > 1 ? 's' : ''} · target hit on ${x.p.filter(p => proHit(p.v)).length}`
      : k === 'fib' ? `${x.p.length} day${x.p.length > 1 ? 's' : ''} · ${FIB_LO}g+ on ${x.p.filter(p => nhHit('fib', p.v)).length}`
      : `${x.p.length} day${x.p.length > 1 ? 's' : ''} · avg ${Math.round(x.p.reduce((s, p) => s + p.m[NH.mk === 'fat' ? 'carb' : 'fat'], 0) / x.p.length)}g ${NH.mk === 'fat' ? 'carbs' : 'fat'}`;
    return `<div class="whm"><b>${esc(monthName(x.m))}</b><span class="r"><b>${Math.round(a)}g</b><small class="${cls}">${d == null ? 'avg a day' : Math.round(d) === 0 ? 'same' : `${signed(d, z => Math.round(z))}g`}</small></span><small>${esc(sub)}</small></div>`; }).reverse().join('');
  box.innerHTML = `<div class="wh-read" id="nhRead" aria-live="polite"></div><div class="wh-chart" id="nhChart">${svg}</div>`
    + `<p class="hint" id="nhNote">${esc(note)}</p>`
    + `<div class="hs-sum wh-stats" id="nhStats">${stats}</div>${extra}`
    + (mrows ? `<h3 class="hs-h">By month</h3><div class="hs-months" id="nhMonths">${mrows}</div>` : '');
  nhRead(NH.pts.length - 1);
  // drag (or tap) along the chart to read the nearest day; arrow keys step through them
  const svgEl = $('nhChart').querySelector('svg'), at = e => { const bb = svgEl.getBoundingClientRect(), x = (e.clientX - bb.left) * W / bb.width;
    let j = 0; NH.pts.forEach((p, q) => { if (Math.abs(p.x - x) < Math.abs(NH.pts[j].x - x)) j = q; }); if (j !== NH.i) nhRead(j); };
  let down = false;
  svgEl.addEventListener('pointerdown', e => { down = true; try { svgEl.setPointerCapture(e.pointerId); } catch (x) {} at(e); });
  svgEl.addEventListener('pointermove', e => { if (down || e.pointerType === 'mouse') at(e); });
  ['pointerup', 'pointercancel'].forEach(nn => svgEl.addEventListener(nn, () => { down = false; }));
  svgEl.setAttribute('tabindex', '0');
  svgEl.addEventListener('keydown', e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); nhRead(Math.max(0, Math.min(NH.pts.length - 1, NH.i + (e.key === 'ArrowLeft' ? -1 : 1)))); } });
}
/* ways in: the "See full … history" links under the Trends cards, or tapping the chart anywhere but a bar (a bar opens that day) */
$('tProHist').onclick = () => openNutHistory('pro'); $('tMacHist').onclick = () => openNutHistory('mac'); $('tFibHist').onclick = () => openNutHistory('fib');

/* ===================== v80: DAY SHAPE ===================== */
/* Which meal carries the day. Today's Eaten card shows a bar split by meal and names the biggest one; tapping it opens
   "When you eat": each meal's share and average over 4 weeks / 3 months / all time, which meal is usually the heaviest and
   lightest, when the kitchen closes, how the next morning's weigh-in moves after bigger vs lighter dinners, and records.
   Only finished, logged days count (today is in progress). Everything is worked out from the log; nothing new is stored. */
const SHAPE_R = [['4w', '4W', 28], ['3m', '3M', 91], ['all', 'All', 0]];
const SHAPE = { r: '4w' };
const SHAPE_MIN = 3, SHAPE_PAIRS = 7,   // v81: 14 nights (7 bigger, 7 lighter) before the morning after shows numbers
     SHAPE_WEEKS = 26, SHAPE_LATE = 20, SHAPE_REC_DAYS = 7, SHAPE_LIGHT_MIN = 150;
const SLOT_NAME = Object.fromEntries(SLOTS);
function slotSums(d) {
  const o = {}; SLOTS.forEach(([k]) => { o[k] = { kcal: 0, pro: 0, n: 0 }; });
  (S.log[d] || []).forEach(e => { const s = o[slotOf(e)]; if (!s) return; s.kcal += e.kcal || 0; s.pro += e.pro || 0; s.n++; });
  return o;
}
/* the time the last food was logged that day, in hours (8.5 = 8:30 am); entries logged on another day (copied, moved, logged
   the next morning) say nothing about when you ate, so they're left out */
function lastHour(d) {
  let h = null;
  (S.log[d] || []).forEach(e => { if (!(e.at > 1e11)) return; const t = new Date(e.at); if (iso(t) !== d) return;
    const x = t.getHours() + t.getMinutes() / 60; if (h == null || x > h) h = x; });
  return h;
}
/* a weight change with its sign, never "−0.0" (v71) */
const sgW = x => { const v = toW(Math.abs(x)).toFixed(1); return v === '0.0' ? '0.0' : (x > 0 ? '+' : '−') + v; };
const hourText = h => { const d = new Date(2000, 0, 1, Math.floor(h), Math.round((h % 1) * 60)); return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); };
function shapeDays(r) {
  const t = todayIso(), first = firstLogDay(); if (!first) return [];
  const rr = SHAPE_R.find(x => x[0] === r) || SHAPE_R[0], from = rr[2] ? shift(t, -rr[2]) : first, out = [];
  for (let d = from < first ? first : from; d < t; d = shift(d, 1)) if (dayTotals(d)) out.push(d);
  return out;
}
/* the most protein in one meal on any logged day other than this one, so a new best can be cheered on Today */
function bestProMeal(skip) {
  let best = 0, n = 0;
  Object.keys(S.log).forEach(d => { if (d === skip || d > todayIso() || !dayTotals(d)) return; n++;
    const o = slotSums(d); SLOTS.forEach(([k]) => { if (o[k].pro > best) best = o[k].pro; }); });
  return { best, n };
}
function renderShape() {
  safe(checkBadges);
  const b = $('shapeBtn'); if (!b) return;
  const o = slotSums(day), tot = SLOTS.reduce((a, [k]) => a + o[k].kcal, 0), used = SLOTS.filter(([k]) => o[k].n);
  const show = used.length >= 2 && tot > 0, tx = $('shapeTxt');
  b.hidden = tx.hidden = !show; $('eatH').classList.toggle('folded', show); if (!show) return;   // v82: folded into the Eaten header
  $('shapeBar').innerHTML = SLOTS.filter(([k]) => o[k].kcal > 0).map(([k, l]) => `<i class="s-${k}" style="flex:${(o[k].kcal / tot).toFixed(4)} 1 0" title="${l}"></i>`).join('');
  const big = used.reduce((a, s) => o[s[0]].kcal > o[a[0]].kcal ? s : a), pct = Math.round(o[big[0]].kcal / tot * 100);
  const top = used.reduce((a, s) => o[s[0]].pro > o[a[0]].pro ? s : a), rec = bestProMeal(day);
  const isRec = rec.n >= SHAPE_REC_DAYS && Math.round(o[top[0]].pro) > Math.round(rec.best);
  const split = SLOTS.filter(([k]) => o[k].kcal > 0).map(([k, l]) => `${l} ${Math.round(o[k].kcal / tot * 100)}%`).join(', ');
  tx.innerHTML = (isRec ? `🏆 <b>${top[1]}</b> ${Math.round(o[top[0]].pro)}g` : `<b>${big[1]}</b> ${pct}%`) + '<svg aria-hidden="true"><use href="#i-chev-r"/></svg>';
  const say = isRec ? `Protein record: ${Math.round(o[top[0]].pro)}g at ${top[1].toLowerCase()}` : `${big[1]} ${day === todayIso() ? 'is' : 'was'} the biggest meal, ${pct}%`;
  tx.title = say; tx.setAttribute('aria-label', `${say}. See when you eat`);
  b.setAttribute('aria-label', `${split}. See when you eat`);
}
function shapeStats(days) {
  const per = {}, biggest = {}; SLOTS.forEach(([k]) => { per[k] = { kcal: 0, pro: 0, days: 0 }; biggest[k] = 0; });
  let all = 0;
  days.forEach(d => { const o = slotSums(d); let bk = null;
    SLOTS.forEach(([k]) => { const s = o[k]; if (!s.n) return; per[k].kcal += s.kcal; per[k].pro += s.pro; per[k].days++; all += s.kcal;
      if (!bk || s.kcal > o[bk].kcal) bk = k; });
    if (bk) biggest[bk]++; });
  SLOTS.forEach(([k]) => { const p = per[k]; p.share = all ? p.kcal / all : 0; p.avgK = p.days ? p.kcal / p.days : 0; p.avgP = p.days ? p.pro / p.days : 0; });
  const regular = SLOTS.map(s => s[0]).filter(k => per[k].days >= Math.max(1, days.length * 0.25));   // meals you actually eat
  const heavy = regular.reduce((a, k) => !a || per[k].share > per[a].share ? k : a, null);
  const light = regular.length > 1 ? regular.reduce((a, k) => !a || per[k].share < per[a].share ? k : a, null) : null;
  return { per, biggest, heavy, light, n: days.length };
}
/* v150: "done eating" counts against each day's own latest meal time (You → Meal times; 8 pm unless you changed it) */
const lateOf = d => dayTimes(d).last;
function lateWord() { const t = mealTimes(), c = timesCfg(); return c.offOn && c.off && T4({ ...t, ...c.off }).last !== t.last ? 'your latest meal time' : hShort(t.last).toLowerCase(); }
const lateDesc = x => x.replace('by 8 pm', 'by ' + lateWord());
function shapeLate(days) {
  const hs = days.map(d => ({ d, h: lastHour(d) })).filter(x => x.h != null);
  if (hs.length < 5) return null;
  const sorted = hs.map(x => x.h).sort((a, b) => a - b), med = sorted[Math.floor(sorted.length / 2)];
  let best = { n: 0, end: null }, run = 0, prev = null;
  hs.forEach(x => { const e = x.h < lateOf(x.d); run = e && (run && prev === shift(x.d, -1)) ? run + 1 : e ? 1 : 0; prev = x.d;
    if (run && run >= best.n) best = { n: run, end: x.d }; });   // ties go to the latest run
  return { med, early: hs.filter(x => x.h < lateOf(x.d)).length, n: hs.length, best };
}
/* the morning after: the change from that morning's weigh-in to the next, after bigger vs lighter dinners (split at the median) */
const AFTER_MIN = 0.3;   // lb: a smaller gap isn't worth calling a link
function shapeAfter(days) {
  const pairs = days.filter(d => S.weights[d] != null && S.weights[shift(d, 1)] != null)
    .map(d => ({ d, din: slotSums(d).dinner.kcal, tot: dayTotals(d).kcal, carb: (m => m.enough ? m.carb : 0)(dayMac(d)), dw: S.weights[shift(d, 1)] - S.weights[d] }));
  const split = key => { const p = pairs.filter(x => x[key] > 0).sort((a, b) => a[key] - b[key]); if (p.length < 2 * SHAPE_PAIRS) return null;
    const h = Math.floor(p.length / 2), lo = p.slice(0, h), hi = p.slice(p.length - h), avg = a => a.reduce((s, x) => s + x.dw, 0) / a.length;
    // v81: the gap only counts as a link when it's clearly bigger than the usual night-to-night swing (about two standard errors)
    const sd = Math.sqrt([lo, hi].reduce((t, g) => { const m = avg(g); return t + g.reduce((u, x) => u + (x.dw - m) ** 2, 0); }, 0) / Math.max(1, lo.length + hi.length - 2));
    const gap = avg(hi) - avg(lo), se = sd * Math.sqrt(1 / lo.length + 1 / hi.length);
    return { lo: avg(lo), hi: avg(hi), cut: (lo[lo.length - 1][key] + hi[0][key]) / 2, n: lo.length + hi.length, sd, clear: Math.abs(gap) >= Math.max(2 * se, AFTER_MIN) }; };
  return { pairs: pairs.length, din: split('din'), day: split('tot'), carb: split('carb'), carbN: pairs.filter(x => x.carb > 0).length };   // v150: carbs too
}
function shapeRecords(days) {
  const rec = {};
  days.forEach(d => { const o = slotSums(d);
    SLOTS.forEach(([k, l]) => { const s = o[k]; if (!s.n) return;
      if (!rec.pro || s.pro >= rec.pro.v) rec.pro = { v: s.pro, d, l };
      if (!rec.big || s.kcal >= rec.big.v) rec.big = { v: s.kcal, d, l };
      if (k === 'dinner' && s.kcal >= SHAPE_LIGHT_MIN && (!rec.light || s.kcal <= rec.light.v)) rec.light = { v: s.kcal, d, l }; }); });
  return rec;
}
function openShape() {
  openSheet('When you eat', `<div class="chips wh-r" id="shRange" role="group" aria-label="Range">${SHAPE_R.map(([k, l]) => `<button class="chip" data-sr="${k}" aria-pressed="${k === SHAPE.r}">${l}</button>`).join('')}</div><div class="sh" id="shWrap"></div>`, wideSheet());
  renderShapePanel();
  sheetBody.onclick = e => {
    const r = e.target.closest('[data-sr]'), d = e.target.closest('[data-sd]');
    if (r && r.dataset.sr !== SHAPE.r) { SHAPE.r = r.dataset.sr; [...$('shRange').children].forEach(c => c.setAttribute('aria-pressed', c === r)); haptic(); renderShapePanel(); return; }
    if (d) { closeSheet(); day = d.dataset.sd; showTab('today'); renderAll(); }
  };
}
function renderShapePanel() {
  const box = $('shWrap'); if (!box) return;
  const days = shapeDays(SHAPE.r), rr = SHAPE_R.find(x => x[0] === SHAPE.r);
  const span = rr[2] ? `in the last ${rr[2] === 28 ? '4 weeks' : '3 months'}` : 'since you started';
  if (days.length < SHAPE_MIN) {
    box.innerHTML = `<p class="empty" id="shEmpty">Log ${SHAPE_MIN} full days and your patterns show up here: which meal carries your day, when you finish eating, and how dinner shows on the scale next morning.${days.length ? ` You have ${days.length} so far.` : ''}</p>`;
    return;
  }
  const s = shapeStats(days), late = shapeLate(days), after = shapeAfter(days), rec = shapeRecords(days);
  const pc = x => Math.round(x * 100) + '%';
  const bar = SLOTS.filter(([k]) => s.per[k].share > 0).map(([k, l]) => `<i class="s-${k}" style="flex:${s.per[k].share.toFixed(4)} 1 0" title="${l}"></i>`).join('');
  const rows = SLOTS.filter(([k]) => s.per[k].days).map(([k, l]) => { const p = s.per[k], tag = k === s.heavy ? '<em class="sh-tag hi">Heaviest</em>' : k === s.light ? '<em class="sh-tag lo">Lightest</em>' : '';
    return `<div class="sh-m" data-slot="${k}"><i class="sh-dot s-${k}"></i><span class="n"><b>${l}</b>${tag}<small>avg ${kc(p.avgK)} kcal · ${Math.round(p.avgP)}g · on ${p.days} of ${s.n} days</small></span><span class="p">${pc(p.share)}</span></div>`; }).join('');
  const hv = s.heavy && SLOT_NAME[s.heavy], lt = s.light && SLOT_NAME[s.light];
  let sum = hv ? `<b>${hv}</b> is usually your heaviest meal, about ${pc(s.per[s.heavy].share)} of your calories` : '';
  const topBig = SLOTS.map(x => x[0]).reduce((a, k) => s.biggest[k] > s.biggest[a] ? k : a);
  if (hv) sum += topBig === s.heavy ? ` (the biggest of the day on ${s.biggest[topBig]} of ${s.n} days).` : `. ${SLOT_NAME[topBig]} was the biggest on more days, though (${s.biggest[topBig]} of ${s.n}).`;
  if (lt) sum += ` <b>${lt}</b> is the lightest.`;
  let h = `<p class="hint" id="shIntro">From the ${s.n} days you logged ${span}. Today isn’t counted until it’s over.</p>`
    + `<div class="sh-bar" aria-hidden="true">${bar}</div><div class="sh-meals" id="shMeals">${rows}</div><p class="sh-sum" id="shSum">${sum}</p>` + shapeWeeksHtml(days);
  if (late) {
    h += `<h3 class="hs-h">When you finish eating</h3><p class="sh-p" id="shLate">You usually log your last food around <b>${esc(hourText(late.med))}</b>. Done before ${esc(lateWord())} on <b>${late.early} of ${late.n}</b> days.</p>`;
  }
  // the morning after
  h += `<h3 class="hs-h">The morning after</h3>`;
  const dw = (x, c) => `<b class="${!c || sgW(x) === '0.0' ? '' : x > 0 ? 'up' : 'down'}">${sgW(x)} ${wU()}</b>`;
  if (after.din) {
    const a = after.din, gap = a.hi - a.lo;
    h += `<div class="sh-after" id="shAfter"><div><span class="k">After bigger dinners</span>${dw(a.hi, a.clear)}<small>over about ${kc(Math.round(a.cut / 50) * 50)} kcal</small></div><div><span class="k">After lighter dinners</span>${dw(a.lo, a.clear)}<small>under that</small></div></div>`
      + `<p class="sh-p" id="shAfterNote">From ${a.n} nights${after.day ? ` (by whole day: bigger ${sgW(after.day.hi)}, lighter ${sgW(after.day.lo)} ${wU()})` : ''}. `
      + (a.clear && gap > 0 ? 'A big dinner does show up, but it’s food and water, not fat, and fades in a day or two. Judge by your 7-day average.'
        : a.clear ? 'Bigger dinners haven’t meant a higher scale so far.'
        : `No clear link yet: it’s within your normal swing (±${toW(a.sd).toFixed(1)} ${wU()}), so it could be chance.`) + '</p>';
  } else {
    const need = Object.keys(S.weights).length;
    h += `<p class="sh-p" id="shAfterNote">${need ? `This needs a morning weigh-in the day after at least ${2 * SHAPE_PAIRS} logged days with dinner (about two weeks of daily weigh-ins), so a single salty dinner can’t skew it. You have ${after.pairs} so far in this range.` : 'Weigh in in the mornings and this shows how the scale moves after bigger dinners compared with lighter ones.'}</p>`;
  }
  // v150: carbs and the morning scale (Kan, 15 Dec: carb follow-up parked since v84). Stored carbs hold water, so a high-carb day
  // often shows on the next morning's weigh-in. Same split, minimums and honest framing as the dinner one; days count only when
  // most of the day has carb data (dayMac().enough).
  if (after.carb) {
    const a = after.carb, gap = a.hi - a.lo;
    h += `<div class="sh-after" id="shCarb"><div><span class="k">After higher-carb days</span>${dw(a.hi, a.clear)}<small>over about ${Math.round(a.cut / 10) * 10}g carbs</small></div><div><span class="k">After lower-carb days</span>${dw(a.lo, a.clear)}<small>under that</small></div></div>`
      + `<p class="sh-p" id="shCarbNote">From ${a.n} days with carb data. `
      + (a.clear && gap > 0 ? 'Carbs are stored with water, so a high-carb day shows up the next morning. It’s water, not fat, and it evens out.'
        : a.clear ? 'Higher-carb days haven’t meant a higher scale so far.'
        : `No clear link yet: it’s within your normal swing (±${toW(a.sd).toFixed(1)} ${wU()}).`) + '</p>';
  } else if (after.carbN) {
    h += `<p class="sh-p" id="shCarbNote">Carbs and the scale show here after ${2 * SHAPE_PAIRS} mornings that follow a day with carb data. You have ${after.carbN} so far in this range.</p>`;
  }
  // records
  const tileR = (key, ico, k, v, sub, d) => `<button class="sh-rec" data-rec="${key}" data-sd="${d}"><span class="ico" aria-hidden="true">${ico}</span><span class="k">${k}</span><b>${v}</b><small>${esc(sub)}</small></button>`;
  const when = r => `${r.l} · ${shortDate(r.d)}`;
  let tiles = '';
  if (rec.pro) tiles += tileR('pro', '💪', 'Most protein in one meal', `${Math.round(rec.pro.v)}<small>g</small>`, when(rec.pro), rec.pro.d);
  if (rec.light) tiles += tileR('light', '🪶', 'Lightest dinner', `${kc(rec.light.v)}<small> kcal</small>`, shortDate(rec.light.d), rec.light.d);
  if (late && late.best.n) tiles += tileR('early', '🌙', lateWord().startsWith('your') ? 'Done by your latest meal' : 'Done by ' + lateWord(), `${late.best.n}<small> day${late.best.n > 1 ? 's' : ''} in a row</small>`, `best run, to ${shortDate(late.best.end)}`, late.best.end);
  if (rec.big) tiles += tileR('big', '🍽️', 'Biggest meal', `${kc(rec.big.v)}<small> kcal</small>`, when(rec.big), rec.big.d);
  h += `<h3 class="hs-h">Records</h3><div class="sh-recs" id="shRecs">${tiles}</div><p class="hint">Tap a record to open that day. A big meal now and then is fine; the week decides.</p>` + badgesHtml();
  box.innerHTML = h;
}
/* v81: week by week. One bar per Mon–Sun week (100% of that week's calories, split by meal), oldest at the top, so a shift
   (dinner shrinking, breakfast growing) is easy to see. Weeks count only finished, logged days. */
function shapeWeeksHtml(days) {
  const wk = new Map();
  days.forEach(d => { const w = weekStart(d), o = slotSums(d); if (!wk.has(w)) wk.set(w, { n: 0, tot: 0, s: Object.fromEntries(SLOTS.map(([k]) => [k, 0])) });
    const x = wk.get(w); x.n++; SLOTS.forEach(([k]) => { x.s[k] += o[k].kcal; x.tot += o[k].kcal; }); });
  let ws = [...wk.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1);
  if (ws.length < 2) return '';
  const cut = ws.length > SHAPE_WEEKS; if (cut) ws = ws.slice(-SHAPE_WEEKS);
  const lbl = w => parseIso(w).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const rows = ws.map(([w, x]) => `<div class="sh-w" data-wk="${w}"><span class="d">${esc(lbl(w))}</span><span class="sh-wbar" aria-label="${esc(SLOTS.filter(([k]) => x.s[k] > 0).map(([k, l]) => `${l} ${Math.round(x.s[k] / x.tot * 100)}%`).join(', '))}">${SLOTS.filter(([k]) => x.s[k] > 0).map(([k]) => `<i class="s-${k}" style="flex:${(x.s[k] / x.tot).toFixed(4)} 1 0"></i>`).join('')}</span><span class="v">${kc(x.tot / x.n)}<small> /day</small></span></div>`).join('');
  // the biggest shift between the first and last full-ish weeks (3+ logged days each), if it's 5 points or more
  const full = ws.filter(([, x]) => x.n >= 3); let note = '';
  if (full.length >= 2) {
    const [w0, a] = full[0], [w1, z] = full[full.length - 1];
    const ch = SLOTS.map(([k, l]) => ({ l, from: a.s[k] / a.tot, to: z.s[k] / z.tot })).sort((p, q) => Math.abs(q.to - q.from) - Math.abs(p.to - p.from))[0];
    if (Math.abs(ch.to - ch.from) >= 0.05) note = `${ch.l} went from ${Math.round(ch.from * 100)}% of your day (week of ${lbl(w0)}) to ${Math.round(ch.to * 100)}% (week of ${lbl(w1)}).`;
    else note = 'Your meal split has stayed about the same from week to week.';
  }
  return `<h3 class="hs-h">Week by week</h3><div class="sh-weeks" id="shWeeks">${rows}</div><div class="sh-leg" aria-hidden="true">${SLOTS.map(([k, l]) => `<span><i class="s-${k}"></i>${l}</span>`).join('')}</div>`
    + (note || cut ? `<p class="sh-p" id="shWeekNote">${esc(note)}${cut ? `${note ? ' ' : ''}Showing the last ${SHAPE_WEEKS} weeks.` : ''}</p>` : '');
}

/* v81: badges to earn. Worked out from every finished, logged day (not just the range shown). A new one gets the
   celebration once per device: the ids already celebrated live in localStorage cutlog.badges (not synced, not saved data).
   The first time this runs on a device, badges already earned are marked as seen without a celebration. */
const BADGE_KEY = 'cutlog.badges';
const BADGES = [
  ['early7', '🌙', 'Kitchen closed', 'Done eating by 8 pm, 7 days in a row', 7],
  ['spread7', '🥚', 'Protein all day', '30g+ protein at breakfast, lunch and dinner, on 7 days', 7],
  ['pro50', '💪', 'Protein-packed meal', '50g+ protein in one meal', 50],
  ['full14', '📋', 'Full days', 'Breakfast, lunch and dinner all logged, on 14 days', 14],
  ['even5', '⚖️', 'Even day', '3+ meals with none over 40% of the day, on 5 days', 5],
  ['early14', '🌌', 'Two weeks closed', 'Done eating by 8 pm, 14 days in a row', 14],
];
function badgeState() {
  const t = todayIso(), first = firstLogDay(), out = Object.fromEntries(BADGES.map(b => [b[0], { cur: 0, at: null }]));
  if (!first) return out;
  let run = 0, prev = null, spread = 0, full = 0, even = 0, best = 0;
  const hit = (id, v, d) => { const o = out[id], need = BADGES.find(b => b[0] === id)[4]; if (v > o.cur) o.cur = v; if (!o.at && v >= need) o.at = d; };
  for (let d = first; d < t; d = shift(d, 1)) {
    const tt = dayTotals(d); if (!tt) continue;
    const o = slotSums(d), h = lastHour(d);
    run = h != null && h < lateOf(d) ? (prev === shift(d, -1) ? run + 1 : 1) : 0; prev = run ? d : null;
    hit('early7', run, d); hit('early14', run, d);
    const main = ['breakfast', 'lunch', 'dinner'];
    if (main.every(k => o[k].pro >= 30)) spread++; hit('spread7', spread, d);
    if (main.every(k => o[k].n)) full++; hit('full14', full, d);
    const used = SLOTS.filter(([k]) => o[k].n), tot = SLOTS.reduce((a, [k]) => a + o[k].kcal, 0);
    if (used.length >= 3 && tot > 0 && used.every(([k]) => o[k].kcal / tot <= 0.4)) even++; hit('even5', even, d);
    SLOTS.forEach(([k]) => { if (o[k].pro > best) best = o[k].pro; }); hit('pro50', Math.round(best), d);
  }
  return out;
}
function badgesSeen() { try { const v = JSON.parse(localStorage.getItem(BADGE_KEY)); return Array.isArray(v) ? v : null; } catch (e) { return null; } }
function checkBadges() {
  if (!S.onboarded) return;
  const st = badgeState(), earned = BADGES.filter(b => st[b[0]].at).map(b => b[0]), seen = badgesSeen();
  const save = v => { try { localStorage.setItem(BADGE_KEY, JSON.stringify(v)); } catch (e) {} };
  if (!seen) { save(earned); return; }   // first run on this device: no celebrations for what was already earned
  const fresh = earned.filter(id => !seen.includes(id)); if (!fresh.length) return;
  save([...seen, ...fresh]);
  if (msSilent) return;
  const recent = shift(todayIso(), -2);   // only cheer badges earned yesterday or the day before, never old history arriving by sync
  fresh.filter(id => st[id].at >= recent).slice(-2).forEach(id => { const b = BADGES.find(x => x[0] === id); celQueue.push({ title: `Badge earned: ${b[2]} ${b[1]}`, sub: `${lateDesc(b[3])}. See all your badges in When you eat.` }); });
  if (celQueue.length) setTimeout(showNextCel, 600);
}
function badgesHtml() {
  const st = badgeState();
  const tile = ([id, ico, name, desc, need]) => { const o = st[id], got = !!o.at, cur = Math.min(o.cur, need);
    return `<${got ? `button data-sd="${o.at}"` : 'div'} class="sh-badge${got ? ' got' : ''}" data-badge="${id}"><span class="ico" aria-hidden="true">${ico}</span><b>${esc(name)}</b><small>${esc(lateDesc(desc))}</small>`
      + (got ? `<em>Earned ${esc(parseIso(o.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</em>` : `<span class="sh-prog" role="img" aria-label="${cur} of ${need}"><i style="width:${(cur / need * 100).toFixed(1)}%"></i></span><em>${cur} / ${need}${id === 'pro50' ? 'g' : ''}</em>`)
      + `</${got ? 'button' : 'div'}>`; };
  const n = BADGES.filter(b => st[b[0]].at).length;
  return `<h3 class="hs-h">Badges <span class="sh-bn">${n} of ${BADGES.length}</span></h3><div class="sh-badges" id="shBadges">${BADGES.map(tile).join('')}</div><p class="hint">Badges count every day you've logged, not just this range. Tap an earned one to open the day you got it.</p>`;
}
$('shapeBtn').onclick = () => { haptic(); openShape(); };
$('shapeTxt').onclick = () => { haptic(); openShape(); };
$('tShape').onclick = () => openShape();

/* What fits: picks from your own meals, recent and saved foods, most protein per calorie first */
function fitsCandidates() {
  const seen = new Set(), out = [];
  const add = (f, qty, unit) => { if (!f || seen.has(f.id)) return; const v = calc(f, qty, unit); if (!(v.kcal >= 20)) return; seen.add(f.id); out.push({ f, qty, unit, kcal: v.kcal, pro: v.pro }); };
  S.meals.forEach(m => add(mealFood(m), 1, 'serving'));
  S.recent.forEach(r => add(freshFood(r.food), r.qty, r.unit));
  S.foods.forEach(f => { const us = unitsFor(f), u = us.find(x => x.key === 'serving') || us.find(x => x.key === 'piece') || us.find(x => x.key === 'g'); if (u) add(f, u.key === 'g' ? 100 : 1, u.key); });
  return out;
}
/* v97: What fits learns (Kan, 6 Nov: "I keep seeing the same thing... I wanted the app to learn and give me other options").
   Before, it sorted the same list the same way every time, so the same two picks came back. Now it's a small multi-armed
   bandit run on the phone (Thompson sampling): every food keeps a running score of how often it was shown, tapped and then
   logged. Each visit it draws a guess from each food's score (foods you log after seeing them tend to win, foods you keep
   passing over fade, and something untried gets a fair chance now and then), times how well the food fits right now
   (protein per calorie, the protein still needed, a sensible share of the calories left, light picks late in the evening).
   Next to your own foods it can put one new idea from the built-in foods or the home ideas, tagged "New".
   Scores fade by half every FL_HALF days, so tastes can change. Kept on this phone only (localStorage cutlog.fitsLearn),
   never in saved data or sync. Picks stay put for a visit (FL_KEEP, or until the calories left move or you log one). */
const FL_KEY = 'cutlog.fitsLearn', FL_HALF = 14, FL_KEEP = 45 * 6e4, FL_MAX = 300;
const FITS = { explore: (() => { try { return localStorage.getItem('cutlog.fitsFixed') !== '1'; } catch (e) { return true; } })() };   // e2e's ready() sets cutlog.fitsFixed for the old fixed order
const flLoad = () => { try { return JSON.parse(localStorage.getItem(FL_KEY)) || {}; } catch (e) { return {}; } };
const flSave = o => { try { localStorage.setItem(FL_KEY, JSON.stringify(o)); } catch (e) {} };
function flStat(st, id) {
  const x = st.items?.[id]; if (!x) return { s: 0, t: 0, l: 0 };
  const k = Math.pow(0.5, Math.max(0, Date.now() - x.at) / 864e5 / FL_HALF);
  return { s: x.s * k, t: x.t * k, l: x.l * k };
}
function flBump(id, field, st = flLoad()) {
  const o = flStat(st, id); o[field] += 1; o.at = Date.now(); (st.items ||= {})[id] = o;
  const ids = Object.keys(st.items); if (ids.length > FL_MAX) ids.sort((a, b) => st.items[a].at - st.items[b].at).slice(0, ids.length - FL_MAX).forEach(i => delete st.items[i]);
  flSave(st); return st;
}
/* a food from the row was logged: count it, and let the row move on */
function flLogged(id) {
  const st = flLoad(); if (!st.cur || st.cur.d !== todayIso() || !st.cur.ids.some(x => x.id === id)) return;
  flBump(id, 'l', st); delete st.cur; flSave(st);
}
function gammaS(a) {          // Marsaglia and Tsang
  if (a < 1) return gammaS(a + 1) * Math.pow(Math.random() || 1e-12, 1 / a);
  const d = a - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) { let x, v; do { const u1 = Math.random() || 1e-12, u2 = Math.random(); x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2); v = 1 + c * x; } while (v <= 0);
    v = v * v * v; const u = Math.random(); if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v; }
}
const betaS = (a, b) => { const x = gammaS(a), y = gammaS(b); return x / (x + y); };
/* new ideas: home ideas, and built-in foods that are ready to eat and high in protein, at an everyday amount */
function fitsNew() {
  const out = [], seen = new Set();
  ideaFoods().forEach(f => out.push({ f, qty: 1, unit: 'serving' }));
  BUILTIN_FOODS.forEach(f => {
    if (!f.kcal100 || f.state === 'raw' || f.state === 'dry' || (f.pro100 || 0) / f.kcal100 < 0.08 || seen.has(f.name)) return; seen.add(f.name);
    const u = f.piece ? 'piece' : f.cup ? 'cup' : 'g', q = u === 'g' ? 100 : 1, v = calc(f, q, u);
    if (v.kcal >= 60 && v.kcal <= 600) out.push({ f, qty: q, unit: u });
  });
  return out.filter(x => !clashes(x.f)).map(x => { const v = calc(x.f, x.qty, x.unit); return { ...x, kcal: v.kcal, pro: v.pro, isNew: true }; });   // v131: no new idea with something you avoid
}
function pickFits(left, proLeft = 0) {
  const own = fitsCandidates().filter(x => x.kcal <= left), ownIds = new Set(own.map(x => x.f.id)), st = flLoad();
  const since = shift(todayIso(), -28), freq = {};
  Object.keys(S.log).filter(d => d >= since).forEach(d => new Set(S.log[d].map(e => e.food?.id).filter(Boolean)).forEach(id => { freq[id] = (freq[id] || 0) + 1; }));
  const fresh = FITS.explore ? fitsNew().filter(x => !ownIds.has(x.f.id) && x.kcal <= left && x.pro >= IDEA_MIN_PRO && x.pro / x.kcal * 100 >= IDEA_MIN_DENS) : [];
  const late = lateNow(), need = Math.max(20, Math.min(proLeft || 40, 40));
  const score = x => {
    const dens = Math.min(1, x.pro / Math.max(x.kcal, 1) * 100 / 12), got = Math.min(1, x.pro / need), size = 1 - Math.abs(Math.min(x.kcal / left, 1) - 0.45);
    const base = (0.45 * dens + 0.35 * got + 0.2 * size) * (late && x.kcal > 350 ? 0.5 : 1);
    const o = flStat(st, x.f.id), fam = x.isNew ? 0 : Math.min(freq[x.f.id] || 0, 8) * 0.25;
    const a = 1 + o.t + 3 * o.l + fam, b = (x.isNew ? 1.5 : 1) + Math.max(0, o.s - o.t - o.l) * 0.6;
    return base * (0.4 + (FITS.explore ? betaS(a, b) : a / (a + b))) * (clashes(x.f) ? 0.3 : 1);   // v131: your own food with something you avoid steps back
  };
  const scored = list => list.map(x => ({ x, v: score(x) })).sort((p, q) => q.v - p.v);
  if (!FITS.explore) {          // the old fixed order (tests): most protein per calorie first, your own foods only
    const c = own.slice().sort((p, q) => q.pro / q.kcal - p.pro / p.kcal || q.pro - p.pro), picks = []; let k = left;
    for (const x of c) { if (picks.length >= 2) break; if (x.kcal <= k) { picks.push(x); k -= x.kcal; } }
    return picks;
  }
  const so = scored(own), sn = scored(fresh), picks = []; let k = left;
  const fits = y => y.x.kcal <= k && !picks.some(p => p.f.id === y.x.f.id);
  const take = y => { picks.push(y.x); k -= y.x.kcal; };
  const o1 = so.find(fits); if (o1) take(o1);                  // your own best first
  /* the second tile: a new idea about half the time, more often the more your top pick gets passed over (up to 85%);
     otherwise whichever scores higher, your next food or the best new idea, so a food you keep skipping steps aside */
  const top = picks[0] && flStat(st, picks[0].f.id), ign = top ? Math.max(0, top.s - top.t - 2 * top.l) : 0;
  const n1 = sn.find(fits), o2 = so.find(fits);
  if (n1 && (!o2 || Math.random() < Math.min(0.85, 0.5 + 0.05 * ign) || n1.v > o2.v * 1.5)) take(n1);   // your own foods get an edge
  else if (o2) take(o2);
  if (!picks.length) { const n = sn.find(fits); if (n) take(n); }
  return picks.slice(0, 2);
}
/* the row for this visit: kept while the day, the calories left (to 50) and the protein left (to 10 g) stay the same */
function fitsForNow(left, proLeft) {
  const st = flLoad(), key = `${todayIso()}|${Math.round(left / 50)}|${Math.round(proLeft / 10)}|${FITS.explore ? 1 : 0}`, c = st.cur;
  if (c && c.key === key && Date.now() - c.at < FL_KEEP) {
    const pool = [...fitsCandidates(), ...(FITS.explore ? fitsNew() : [])];
    const got = c.ids.map(y => { const z = pool.find(x => x.f.id === y.id && x.unit === y.unit); return z && { ...z, qty: y.qty, ...calcKP(z.f, y.qty, y.unit), isNew: y.isNew }; });
    if (got.every(Boolean) && got.reduce((a, x) => a + x.kcal, 0) <= left) return got;
  }
  const picks = pickFits(left, proLeft);
  picks.forEach(x => flBump(x.f.id, 's', st));
  st.cur = { d: todayIso(), key, at: Date.now(), ids: picks.map(x => ({ id: x.f.id, qty: x.qty, unit: x.unit, isNew: !!x.isNew })) }; flSave(st);
  return picks;
}
const calcKP = (f, q, u) => { const v = calc(f, q, u); return { kcal: v.kcal, pro: v.pro }; };
let fitPicks = [];
function renderFits() {
  const el = $('fits'), T = dayTf(day), es = entriesFor(day);   // v99
  const cal = es.reduce((s, e) => s + e.kcal, 0), pro = es.reduce((s, e) => s + e.pro, 0), left = Math.round(T.calHi - cal);
  const on = day === todayIso() && es.length && left >= 150;
  fitPicks = on ? fitsForNow(left, Math.max(0, Math.round(T.protein - pro))) : [];
  const mi = on ? moreIdeas(left) : null, more = !!mi && mi.count > 0;      // v67: ideas beyond your own foods
  el.hidden = !fitPicks.length && !more;
  /* v68: while the picks show, they say what the "under your range, room for a snack" line said, so that line steps aside
     (it still shows when you're in range, over, or haven't logged anything) */
  $('status').hidden = !el.hidden && cal < T.calLo;
  if (el.hidden) return;
  const proLeft = Math.max(0, Math.round(T.protein - pro));
  const moreSub = mi && `${mi.count} that fit`;
  /* v68: one swipeable row, full names, with More ideas as its last tile (was two cut-off tiles plus a separate button) */
  el.innerHTML = `<span class="fits-k">Fits the ${kc(left)} kcal${proLeft ? ` and ${proLeft}g protein` : ''} left</span>`
    + `<div class="fits-row" id="fitsRow">${fitPicks.map((x, i) => `<button class="fit" data-fit="${i}"${x.isNew ? ' data-new="1"' : ''}><b>${x.isNew ? '<i class="fit-new">New</i>' : ''}${clashes(x.f) ? `<i class="fit-av" title="${esc(clashTxt(clashes(x.f)))}, which you avoid">⚠</i>` : ''}${esc(x.f.name)}</b><small>${Math.round(x.kcal)} kcal · ${fmtG(x.pro)}g</small></button>`).join('')}`
    + (more ? `<button class="fit fit-more" id="fitsMore" type="button"><b>More ideas${CHEV_R}</b><small>${esc(moreSub)}</small></button>` : '') + '</div>';
  const row = $('fitsRow'), fade = () => row.classList.toggle('more', row.scrollLeft + row.clientWidth < row.scrollWidth - 4);
  row.addEventListener('scroll', fade, { passive: true }); requestAnimationFrame(fade);
}
$('fits').onclick = e => {
  if (e.target.closest('#fitsMore')) { haptic(); openMoreIdeas(); return; }
  const b = e.target.closest('[data-fit]'); if (!b) return; const x = fitPicks[+b.dataset.fit]; if (x) { haptic(); flBump(x.f.id, 't'); openAmount(x.f, { qty: x.qty, unit: x.unit }); }   // v97: a tap counts
};

/* =================== v67: MORE IDEAS (beyond your own foods) ===================
   From What fits: simple high-protein things to make at home (built from the built-in foods) and Canadian chain menu items,
   only those that fit what's left today, most protein per calorie first. After about 7 pm lighter picks come first (Kan eats
   his last meal by 7-8 pm). Nothing is saved until something is logged, and then only the entry (like a built-in food). */
const IDEA_MIN_PRO = 10, IDEA_MIN_DENS = 4;   // only suggest things with real protein: 10 g or more, and 4 g or more per 100 kcal
let ideaCache = null;
function ideaFoods() {
  if (ideaCache) return ideaCache;
  return ideaCache = HOME_IDEAS.map(h => {
    const items = h.items.map(([n, qty, unit]) => ({ food: BUILTIN_FOODS.find(b => b.name === n), qty, unit })).filter(it => it.food);
    const v = items.map(it => calc(it.food, it.qty, it.unit)), k = v.reduce((a, x) => a + x.kcal, 0), p = v.reduce((a, x) => a + x.pro, 0);
    const f = { id: 'idea-' + h.key, name: h.name, source: 'idea', kcalServ: Math.round(k), proServ: r1(p), snack: !!h.snack, what: h.what, items };
    if (v.every(x => x.fib != null)) f.fibServ = r1(v.reduce((a, x) => a + x.fib, 0));
    if (v.every(x => x.carb != null)) { f.carbServ = r1(v.reduce((a, x) => a + x.carb, 0)); f.fatServ = r1(v.reduce((a, x) => a + x.fat, 0)); }   // v84
    return f;
  });
}
const lateNow = () => { const h = nowH(); return h >= dayTimes(todayIso()).last - 1 || h < 4; };   // v90: the hour before your latest meal (7 pm by default)
const ideaWhat = f => f.what || (ideaFoods().find(x => x.id === f.id) || {}).what || '';
function moreIdeas(left) {
  const late = lateNow(), light = f => f.source === 'idea' ? f.snack : f.kcalServ <= 350;   // home ideas are tagged; chain items by size
  const rank = list => list.filter(f => f.kcalServ <= left && f.proServ >= IDEA_MIN_PRO && f.proServ / f.kcalServ * 100 >= IDEA_MIN_DENS)
    .sort((a, b) => (late ? light(b) - light(a) : 0) || b.proServ / b.kcalServ - a.proServ / a.kcalServ || b.proServ - a.proServ)
    .map((f, i) => [f, i, !!clashes(f)]).sort((a, b) => a[2] - b[2] || a[1] - b[1]).map(x => x[0]);   // v131: what clashes with foods you avoid goes last (with a warning)
  const home = rank(ideaFoods()), out = rank(CHAIN_FOODS);
  return { home, out, late, count: home.length + out.length };
}
const MI = { tab: 'home', chain: 'all' };
function openMoreIdeas() {
  openSheet('More ideas', '<div id="miWrap"></div>');
  renderMoreIdeas();
  sheetBody.onclick = e => {
    const t = e.target.closest('[data-mt]'), c = e.target.closest('[data-mc]'), it = e.target.closest('[data-mi]');
    if (t) { MI.tab = t.dataset.mt; haptic(); renderMoreIdeas(); return; }
    if (c) { MI.chain = c.dataset.mc; haptic(); renderMoreIdeas(); return; }
    if (it) { const f = [...ideaFoods(), ...CHAIN_FOODS].find(x => x.id === it.dataset.mi); if (f) openAmount(f, { qty: 1, unit: 'serving' }, { back: { label: 'Back to More ideas', fn: openMoreIdeas } }); }
  };
}
function renderMoreIdeas() {
  const box = $('miWrap'); if (!box) return;
  const T = dayTf(todayIso()), es = entriesFor(todayIso()), left = Math.round(T.calHi - es.reduce((s, e) => s + e.kcal, 0));   // v99
  const proLeft = Math.max(0, Math.round(T.protein - es.reduce((s, e) => s + e.pro, 0)));
  const m = moreIdeas(left), chains = Object.keys(CHAIN_INFO);
  if (MI.chain !== 'all' && !chains.includes(MI.chain)) MI.chain = 'all';
  const row = (f, sub) => `<button class="item" data-mi="${esc(f.id)}"><span class="nm">${esc(f.item || f.name)}<small>${esc(sub)}</small>${ppBadge(f)}${avBadge(f)}</span><span class="meta">${kc(f.kcalServ)} kcal · ${fmtG(f.proServ)}g</span></button>`;
  let list;
  if (MI.tab === 'home') {
    list = m.home.length ? m.home.map(f => row(f, ideaWhat(f))).join('') : '<p class="empty">Nothing from the home ideas fits what’s left today.</p>';
  } else {
    const out = m.out.filter(f => MI.chain === 'all' || f.chain === MI.chain);
    list = `<div class="chips mi-ch" id="miChains" role="group" aria-label="Restaurant">${['all', ...chains].map(c => `<button class="chip" data-mc="${esc(c)}" aria-pressed="${c === MI.chain}">${c === 'all' ? 'All' : esc(c)}</button>`).join('')}</div>`
      + (out.length ? `<div class="list" id="miOut">${out.map(f => row(f, MI.chain === 'all' ? f.chain : '')).join('')}</div>` : '<p class="empty">Nothing here fits what’s left today.</p>')
      + `<p class="hint">Numbers come from each chain’s own Canadian nutrition info, checked ${esc(chainChecked(MI.chain))}. Sauces and changes to an order add calories.${MI.chain === 'Subway' || MI.chain === 'all' ? ' ' + esc(CHAIN_INFO.Subway.note) : ''}${MI.chain !== 'all' && MI.chain !== 'Subway' && CHAIN_INFO[MI.chain] && CHAIN_INFO[MI.chain].note ? ' ' + esc(CHAIN_INFO[MI.chain].note) : ''}</p>`;
  }
  box.innerHTML = `<p class="hint mi-left" id="miLeft">Fits the ${kc(left)} kcal${proLeft ? ` and ${proLeft}g protein` : ''} you have left today, most protein per calorie first. Only picks with real protein (${IDEA_MIN_PRO}g or more, and ${IDEA_MIN_DENS}g per 100 kcal).</p>`
    + (m.late ? '<p class="mi-late" id="miLate">It’s evening, so lighter high-protein snacks come first.</p>' : '')
    + `<div class="seg2 mi-tabs" id="miTabs" role="group" aria-label="Where"><button type="button" data-mt="home" aria-pressed="${MI.tab === 'home'}">Make at home <small>${m.home.length}</small></button><button type="button" data-mt="out" aria-pressed="${MI.tab === 'out'}">Eating out <small>${m.out.length}</small></button></div>`
    + (MI.tab === 'home' ? `<div class="list" id="miHome">${list}</div><p class="hint">Made from Cut Log’s built-in foods. Tap one to log it, or save it as one of your meals and change it to suit you.</p>` : list);
  const on = box.querySelector('#miChains [aria-pressed=true]'), chRow = on && on.parentElement;   // v144: keep the picked restaurant in view
  if (on && chRow.scrollWidth > chRow.clientWidth) chRow.scrollLeft = Math.max(0, on.offsetLeft - chRow.offsetLeft - (chRow.clientWidth - on.offsetWidth) / 2);
}
/* v149: How much? for a canned food: what one can is, and a place to put the weighed drained weight */
function canHtml(f, editing) {
  if (!isCan(f)) return '';
  const saved = !editing && S.foods.some(x => x.id === f.id);
  return `<div class="lml" id="aCan"><p class="hint" id="aCanT">1 can is ${f.canMl} mL, ${f.canEst ? `about ${Math.round(f.canG)} g drained (an estimate)` : `${Math.round(f.canG)} g drained (you weighed it)`}.</p>`
    + (saved ? `<details class="hand" id="aCanD"><summary>${f.canEst ? 'Weighed a drained can? Make it exact' : 'Weighed another can?'}</summary><div class="lml" style="margin-top:10px"><div class="wrow"><input id="aCanG" type="number" inputmode="decimal" min="0" placeholder="Grams drained" aria-label="Drained weight of one can in grams"><button class="btn" id="aCanSave" type="button">Save</button></div><p class="hint">Drain one can, weigh just the beans and enter the grams. This food's numbers are worked out again from it.</p></div></details>` : '')
    + '</div>';
}
/* How much? for a home idea or a chain item: what's in it, or where the numbers come from */
function moreNote(f) {
  if (f.densEst && f.servingMl && f.servingG) return `<p class="hint mi-note" id="aDens">The weight is an estimate: ${f.servingMl} mL is about ${f.servingG} g (${f.dens < 0.45 ? 'whipped foods are mostly air' : 'ice cream is about half air'}). Weigh one serving and use Fix them to make it exact.</p>`;   // v104
  if (f.source === 'idea' && ideaWhat(f)) return `<p class="hint mi-note" id="aIdea">${esc(ideaWhat(f))}.</p>`;
  if (f.source === 'chain' && CHAIN_INFO[f.chain]) return `<p class="hint mi-note" id="aChain">From ${esc(CHAIN_INFO[f.chain].src)}, checked ${esc(parseIso(CHAIN_INFO[f.chain].checked).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }))}.${CHAIN_INFO[f.chain].note ? ' ' + esc(CHAIN_INFO[f.chain].note) : ''}</p>`;
  return '';
}
/* v75: sauce and cheese on Subway subs and salads. Subway counts both without them (Kan's DoorDash salads read 220 and 260
   kcal against 140 and 110 here: the difference was the ranch). The entry's calories include what was picked, and the
   picked keys are kept on the entry (adds) so editing shows them again. Rice bowls aren't on Subway's sauce chart, so no picker. */
const SUB_ADD = Object.fromEntries(['sauce', 'cheese'].flatMap(t => SUBWAY_ADDS[t].map(([key, name, k, p]) => [key, { key, name, k, p, t }])));
const SUB_ORDER = Object.keys(SUB_ADD);
/* v143: when a chain's numbers were checked ("Dec 2026"); with every chain shown, the span ("Oct to Dec 2026") */
function chainChecked(c) {
  const fmt = d => parseIso(d).toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
  if (CHAIN_INFO[c]) return fmt(CHAIN_INFO[c].checked);
  const ds = Object.values(CHAIN_INFO).map(x => x.checked).sort(), a = fmt(ds[0]), b = fmt(ds[ds.length - 1]);
  return a === b ? a : `${a.split(' ')[0]} to ${b}`;
}
const isSubItem = f => !!f && f.source === 'chain' && f.chain === 'Subway' && !/bowl/i.test(f.item || f.name);
const subSalad = f => /salad/i.test(f.item || f.name);
const subMult = (f, a) => a.t === 'sauce' && subSalad(f) ? 2 : 1;          // a salad gets a double portion of sauce
const cleanAdds = (f, a) => isSubItem(f) && Array.isArray(a) ? SUB_ORDER.filter(k => a.includes(k)) : [];
function addsVal(f, adds, q) {
  let k = 0, p = 0; adds.forEach(key => { const a = SUB_ADD[key]; if (a) { k += a.k * subMult(f, a); p += a.p * subMult(f, a); } });
  return { kcal: k * (q > 0 ? q : 0), pro: p * (q > 0 ? q : 0) };
}
const addsD = adds => adds.length ? ` · with ${adds.map(k => SUB_ADD[k].name).join(', ')}` : '';
const addsKey = e => (e.adds || []).join(',');
function addsHtml(f, adds) {
  const chip = (a, on) => `<button class="chip" data-add="${a.key}" aria-pressed="${on}">${esc(a.name)} <small>+${a.k * subMult(f, a)}</small></button>`;
  const sauces = SUBWAY_ADDS.sauce.map(x => SUB_ADD[x[0]]), cheeses = SUBWAY_ADDS.cheese.map(x => SUB_ADD[x[0]]);
  return `<div class="oil adds" id="aAdds"><span class="oil-k">Sauce?${subSalad(f) ? ' A salad gets a double portion.' : ''} Pick any.</span>
    <div class="chips wrap" id="aSauce" role="group" aria-label="Sauce"><button class="chip" data-add="none" aria-pressed="${!adds.some(k => SUB_ADD[k].t === 'sauce')}">None</button>${sauces.map(a => chip(a, adds.includes(a.key))).join('')}</div>
    <span class="oil-k">Cheese?</span>
    <div class="chips wrap" id="aCheese" role="group" aria-label="Cheese"><button class="chip" data-add="nocheese" aria-pressed="${!adds.some(k => SUB_ADD[k].t === 'cheese')}">None</button>${cheeses.map(a => chip(a, adds.includes(a.key))).join('')}</div></div>`;
}
function saveIdeaMeal(f) {
  if (S.meals.some(m => m.name === f.name)) { toast('Already in My meals'); return; }
  const m = { id: uid(), name: f.name, servings: 1, items: f.items.map(it => ({ food: { ...it.food }, qty: it.qty, unit: it.unit })) };
  const t = mealTotals(m); m.kcal = Math.round(t.kcal); m.pro = Math.round(t.pro);   // like Save meal, without touching a meal you're building
  S.meals.push(m); touchMeta(); haptic(); toast('Saved to My meals');
}

/* =================== v131: FOODS YOU AVOID ===================
   Kan, 30 Nov 2026: "a feature that asks users, old and new for any dietary restrictions… when the app is suggesting meals it will
   be around what restrictions they have". He chose "show it with a warning" for foods that clash, rather than hiding them.
   Saved inside the targets (synced like times and free, nothing new at the top level): S.targets.diet = {avoid: [keys], own: [words], at}.
   No diet = not asked yet (Today asks once); avoid: [] = "None". Old data loads unchanged.
   What a food has (worked out when shown, never stored, except what Open Food Facts says about a pack):
   1. Open Food Facts, for scanned packs: allergens and traces, the vegan/vegetarian reading of the ingredients, and halal, kosher,
      vegan or gluten-free labels (alg, dok, dchk on the food). Older scans ask once, only when you avoid something.
   2. A short list for built-in dishes whose names don't say it (egusi usually has crayfish, pizza has cheese).
   3. Words in the name, in English and French (bacon, fromage, wraps…), with exceptions (turkey bacon, peanut butter, almond milk).
   Meals, home ideas and grouped meals add up their ingredients. With what's left unknown, nothing is promised safe: the
   warnings say to check the label. Home ideas that clash are left out of Plan my day and What fits; your own foods stay, with a
   warning, and the planner leans away from them. More ideas lists everything that fits, clashing ones last with a warning. */
const DIET_OPTS = [['vegetarian', 'Vegetarian'], ['vegan', 'Vegan'], ['pescatarian', 'Pescatarian'], ['halal', 'Halal'], ['kosher', 'Kosher'], ['nopork', 'No pork'], ['nobeef', 'No beef']];
const ALG_OPTS = [['peanut', 'Peanuts'], ['treenut', 'Tree nuts'], ['sesame', 'Sesame'], ['milk', 'Milk / dairy'], ['lactose', 'Lactose'], ['egg', 'Eggs'], ['fish', 'Fish'], ['shellfish', 'Shellfish'],
  ['soy', 'Soy'], ['gluten', 'Gluten / wheat'], ['mustard', 'Mustard'], ['sulphite', 'Sulphites']];
const DT_KEYS = [...DIET_OPTS, ...ALG_OPTS].map(x => x[0]), DT_LABEL = Object.fromEntries([...DIET_OPTS, ...ALG_OPTS]);
const DT_ALLERGY = new Set(ALG_OPTS.map(x => x[0]));
const DT_WORD = { pork: 'pork', beef: 'beef', poultry: 'chicken or turkey', meat: 'meat', fish: 'fish', shellfish: 'shellfish', egg: 'egg', milk: 'milk', gluten: 'gluten', soy: 'soy',
  peanut: 'peanuts', treenut: 'tree nuts', sesame: 'sesame', mustard: 'mustard', sulphite: 'sulphites', alcohol: 'alcohol', honey: 'honey', animal: 'animal products', meatmilk: 'meat with dairy' };
const DT_MEATS = ['pork', 'beef', 'poultry', 'meat'];
const DT_RULE = { vegetarian: [...DT_MEATS, 'fish', 'shellfish'], vegan: [...DT_MEATS, 'fish', 'shellfish', 'egg', 'milk', 'honey', 'animal'], pescatarian: DT_MEATS,
  halal: ['pork', 'alcohol'], kosher: ['pork', 'shellfish'], nopork: ['pork'], nobeef: ['beef'], lactose: ['milk'] };
/* [tag, words that mean it, phrases taken out first (they don't)] on the name, lowercased with accents taken off (pkgName) */
const DT_WORDS = [
  ['pork', /\b(pork|porc|ham|jambon|bacon|sausages?|saucisses?|pepperoni|salami|prosciutto|chorizo|pancetta|lard|b\.?m\.?t)\b/,
    /\b(turkey|dinde|veggie|vegan|plant[- ]based) (style )?(bacon|ham|sausages?|pepperoni|salami|jambon)\b|\b(bacon|ham|sausages?|jambon|saucisses?)( \w+)? (turkey|dinde)\b/g],
  ['beef', /\b(beef|boeuf|steak|burgers?|hamburger|cheeseburger|mcdouble|big mac|quarter pounder|smoked meat|suya|veal|veau|brisket|meatballs?|bolognese|chili|pho)\b/,
    /\b(chicken|poulet|turkey|dinde|veggie|vegan|plant[- ]based|beyond|impossible|fish|salmon|bean|lentil) (burgers?|chili|pho|meatballs?|bolognese)\b|\bsalmon steak\b|\btuna steak\b|\bsweet chill?i\b|\bchill?i (sauce|flakes|powder|oil)\b/g],
  ['poultry', /\b(chicken|poulet|turkey|dinde|mcnuggets?|nuggets?|mcchicken|mccrispy|wings?|duck|canard|buffalo|snack wrap)\b/, /\b(veggie|vegan|plant[- ]based|meatless) (chicken|nuggets?|poulet)\b/g],
  ['meat', /\b(lamb|agneau|goat|mutton|mouton|venison|bison|gelatine?|meat|viande)\b/, /\bgoat cheese\b|\bfromage de chevre\b|\bmeat(less)?[- ]free\b|\bmeatless\b|\bplant[- ]based meat\b/g],
  ['fish', /\b(fish|poisson|salmon|saumon|tuna|thon|basa|swai|tilapia|cod|morue|whiting|merlan|mackerel|maquereau|sardines?|anchov\w*|trout|truite|halibut|haddock|pollock|goberge|croaker|stockfish|catfish|herring|hareng|filet-o-fish|sushi)\b/, null],
  ['shellfish', /\b(shrimps?|crevettes?|prawns?|crabe?s?|lobster|homard|crayfish|scallops?|petoncles?|mussels?|moules?|clams?|oysters?|huitres?|calamari|squid|octopus|california roll)\b/, null],
  ['egg', /\b(eggs?|oeufs?|omelett?e|mayo|mayonnaise|aioli|mcmuffin|pancakes?|hotcakes|waffles?|crepes?|muffins?|brioche|custard|meringue|caesar|tartar|chin chin|ranch|mcchicken|junior chicken)\b/, /\b(eggplant|egg-?free|sans oeufs?|egg roll)\b/g],
  ['milk', /\b(milk|lait|cheese|cheesy|cheeseburgers?|mcdouble|big mac|fromage|ranch|cheddar|mozzarella|parmesan|yogh?o?urts?|skyr|kefir|cream|creme|butter|beurre|whey|lactoserum|casein\w*|ghee|ice cream|gelato|latte|cappuccino|mocha|paneer|ricotta|cottage|queso|milkshake|parfait|poutine|alfredo|whipped|cool whip|halo top|pancakes?|hotcakes|waffles?|muffins?|mac and cheese|mashed|caesar|pizza|chin chin)\b/,
    /\b(almond|amande|soy|soja|oat|avoine|coconut|coco|cashew|cajou|rice|riz|plant[- ]based) (milk|lait|boisson|drink|beverage|cream|yogh?o?urt)\b|\b(peanut|arachides?|nut|almond|amande|cashew|apple|pomme|cocoa|cacao|shea|sunflower) (butter|beurre)\b|\bbeurre d.(arachides?|amandes?)\b|\bdairy-?free\b|\bsans produits laitiers\b|\bcream of (wheat|rice)\b|\bice cream cone\b/g],
  ['gluten', /\b(wheat|ble|bread|pain|toast|bagels?|buns?|wraps?|mcwrap|tortillas?|pitas?|naan|pasta|pates|spaghetti|macaroni|noodles?|nouilles?|ramen|indomie|couscous|semolina|semo|semovita|barley|orge|rye|seigle|flour|farine|crackers?|biscuits?|cookies?|cakes?|muffins?|donuts?|doughnuts?|pancakes?|hotcakes|waffles?|crepes?|croissants?|pastry|pie|pizza|burgers?|hamburger|cheeseburger|mcdouble|big mac|quarter pounder|sandwich|sub|6-inch|footlong|timwich|mcmuffin|nuggets?|mcnuggets?|mcchicken|mccrispy|filet-o-fish|breaded|panko|crispy|tempura|seitan|beer|biere|soy sauce|teriyaki|granola|cereals?|chin chin|puff-puff|agege|gravy|poutine|bulgur|farro|spelt|malt|burrito|caesar|mac and cheese|junior chicken)\b/,
    /\b(gluten-?free|sans gluten|corn tortillas?|rice (noodles?|cakes?|crackers?)|rice paper)\b|\bgf\b/g],
  ['soy', /\b(soy|soja|soya|tofu|tempeh|edamame|miso|teriyaki|soy sauce)\b/, /\bsoy-?free\b/g],
  ['peanut', /\b(peanuts?|arachides?|groundnuts?|cacahuetes?|satay|suya)\b/, /\bpeanut-?free\b|\bsans arachides\b/g],
  ['treenut', /\b(almonds?|amandes?|cashews?|cajou|walnuts?|pecans?|pistachios?|pistaches?|hazelnuts?|noisettes?|nutella|macadamia|brazil nuts?|pine nuts?|praline|marzipan|pesto|nuts|noix)\b/,
    /\b(coconut|noix de coco|nut-?free|sans noix|doughnuts?|peanuts?|nutmeg|butternut)\b/g],
  ['sesame', /\b(sesame|tahini|tahina|hummus|houmous|halva)\b/, null],
  ['mustard', /\b(mustard|moutarde|dijon)\b/, null],
  ['sulphite', /\b(wine|vin|sulphites?|sulfites?|raisins?|dried apricots?|dried fruit)\b/, null],
  ['alcohol', /\b(wine|vin|beer|biere|vodka|rum|rhum|whisk(e)?y|bourbon|liqueur|cocktail|sake|brandy|cognac|tequila)\b/, /\bbourbon bbq\b|\bnon-?alcoholic\b|\bsans alcool\b/g],
  ['honey', /\b(honey|miel)\b/, null],
];
/* "free" on the pack rules a tag out, whatever else the name says */
const DT_FREE = { gluten: /\b(gluten-?free|sans gluten)\b/, milk: /\b(dairy-?free|sans produits laitiers|vegan)\b/, egg: /\b(egg-?free|sans oeufs?|vegan)\b/, peanut: /\b(peanut-?free|sans arachides)\b/,
  treenut: /\b(nut-?free|sans noix)\b/, soy: /\b(soy-?free|sans soja)\b/ };
/* may have: usually, not always */
const DT_MAY = [['fish', /\bcaesar\b/], ['gluten', /\b(oats?|oatmeal|avoine|gruau|oat porridge|caesar)\b/], ['treenut', /\b(granola|butter chicken)\b/], ['sesame', /\b(bagels?|burgers?|buns?|cheeseburger|big mac|mcdouble|quarter pounder|shawarma)\b/],
  ['milk', /\b(protein (shake|powder)|shake|chocolate|chocolat|donuts?|doughnuts?|cookies?|cakes?|croissants?|brioche|naan|bread)\b/], ['egg', /\b(noodles?|pasta|cookies?|cakes?|donuts?|doughnuts?|mashed)\b/],
  ['soy', /\b(protein bar|bars?|bread|donuts?|doughnuts?)\b/], ['peanut', /\b(protein bar|granola|chocolate bar)\b/]];
/* low in lactose: hard cheese and butter (for "Lactose" only; they still have milk for a milk allergy), and lactose-free products */
const DT_LOWLAC = /\b(fromage )?(cheddar|parmesan|parmigiano|swiss|gouda|emmental)( cheese)?\b|\b(butter|beurre|ghee)\b/g, DT_LACFREE = /\b(lactose-?free|sans lactose)\b/;
/* built-in dishes whose names don't say it: added to what the name gives (a trailing ? = may have) */
const DT_FOODS = {
  'Egusi soup': ['meat?', 'fish?', 'shellfish?'], 'Okra soup': ['meat?', 'fish?', 'shellfish?'], 'Efo riro': ['meat?', 'fish?', 'shellfish?'], 'Ogbono soup': ['meat?', 'fish?', 'shellfish?'],
  'Tomato stew': ['meat?'], 'White rice and stew': ['meat?'], 'Jollof rice': ['meat?'], 'Fried rice (Nigerian)': ['meat?', 'shellfish?', 'egg?'], 'Moi moi': ['egg?', 'fish?'],
  'Meat pie': ['beef', 'gluten', 'egg', 'milk'], 'Indomie noodles (dry weight)': ['soy?', 'egg?'], 'Akara (bean fritters)': [], 'Agege bread': ['milk?'],
  'Chicken shawarma wrap': ['sesame?', 'milk?'], 'Chicken shawarma plate': ['sesame?', 'milk?'], 'Butter chicken': ['milk', 'treenut?'], 'Pizza, pepperoni': ['beef?'],
  'Spaghetti with meat sauce': ['beef'], 'Chicken stir fry': ['soy'], 'Beef pho': ['fish'], 'Sushi, California roll': ['egg?', 'sesame?', 'soy?'], 'Chicken burrito': ['milk?'],
  'Burrito bowl': ['meat?', 'milk?'], 'Donut, glazed': ['egg', 'milk'], 'Granola bar': ['soy?'], 'Breakfast sandwich (egg, cheese, sausage)': [], 'Chili con carne': [],
  /* chain items (from each chain's own ingredient lists) */
  "McDonald's Breakfast Burrito": ['pork', 'egg', 'milk'], "McDonald's Filet-O-Fish": ['milk', 'egg'], "McDonald's Big Mac": ['egg'], "McDonald's McCrispy": ['egg?', 'milk?'],
  "McDonald's Spicy Buffalo Snack Wrap (grilled)": ['milk?', 'egg?'], "McDonald's Creamy Chipotle Chicken McWrap (grilled)": ['milk', 'egg'], "McDonald's Sweet Chili McWrap (grilled)": ['poultry'],
  'Tim Hortons Turkey Bacon Club': ['pork', 'gluten', 'egg?'], 'Tim Hortons Bagel BELT': ['pork', 'egg'], 'Tim Hortons Steak Classic Breakfast Wrap': ['egg', 'milk?'],
  "Tim Hortons Bacon Farmer's Wrap": ['egg', 'milk'], "Tim Hortons Sausage Farmer's Wrap": ['egg', 'milk'], 'Tim Hortons Bacon Maple Timwich': ['egg', 'milk'],
  'Tim Hortons Chili, regular': ['milk?'], 'Tim Hortons Chili, large': ['milk?'], 'Subway Tuna 6-inch': ['egg'],
  /* v143: A&W, from A&W's own allergen table and ingredients per item (12 Dec 2026); lettuce-wrapped: no bun, so gluten and sesame may still be there */
  "A&W Teen Burger": ["pork", "beef", "sesame", "milk", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Teen Burger, lettuce-wrapped": ["pork", "beef", "sesame?", "milk", "gluten?", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Mozza Burger": ["pork", "beef", "peanut?", "sesame", "milk", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard?"],
  "A&W Mozza Burger, lettuce-wrapped": ["pork", "beef", "peanut?", "sesame?", "milk", "gluten?", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard?"],
  "A&W Double Teen Burger": ["pork", "beef", "sesame", "milk", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Double Teen Burger, lettuce-wrapped": ["pork", "beef", "sesame?", "milk", "gluten?", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Double Mozza Burger": ["pork", "beef", "peanut?", "sesame", "milk", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard?"],
  "A&W Mama Burger": ["beef", "sesame", "milk?", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Mama Burger, lettuce-wrapped": ["beef", "sesame?", "milk?", "gluten?", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Papa Burger": ["beef", "sesame", "milk?", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Papa Burger, lettuce-wrapped": ["beef", "sesame?", "milk?", "gluten?", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Grandpa Burger": ["beef", "sesame", "milk?", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Grandpa Burger, lettuce-wrapped": ["beef", "sesame?", "milk?", "gluten?", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Buddy Burger": ["beef", "sesame?", "milk?", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Buddy Cheeseburger": ["beef", "sesame?", "milk", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Double Buddy Burger": ["beef", "sesame?", "milk?", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Double Buddy Burger with cheese": ["beef", "sesame?", "milk?", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Cheddar Bacon Uncle Burger": ["pork", "beef", "sesame", "milk", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Chubby Chicken Burger": ["poultry", "sesame", "milk?", "gluten", "soy", "egg", "sulphite?", "mustard?"],
  "A&W Chubby Chicken Burger, lettuce-wrapped": ["poultry", "sesame?", "milk?", "gluten?", "soy", "egg", "sulphite?", "mustard?"],
  "A&W Chicken Buddy Burger": ["poultry", "sesame?", "gluten", "soy", "egg", "sulphite?", "mustard"],
  "A&W Double Chicken Buddy Burger": ["poultry", "sesame?", "gluten", "soy", "egg", "sulphite?", "mustard"],
  "A&W Chubby Chicken Cruncher": ["poultry", "sesame?", "milk?", "gluten", "soy", "egg", "sulphite?", "mustard?"],
  "A&W BLT Chicken Burger": ["pork", "poultry", "sesame", "milk?", "gluten", "soy", "egg", "sulphite?", "mustard?"],
  "A&W Spicy Habanero Chicken Burger": ["poultry", "treenut?", "sesame", "milk?", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Chicken Strips, 3 pieces": ["poultry", "milk?", "gluten", "soy?", "egg", "mustard?"],
  "A&W Chicken Strips, 5 pieces": ["poultry", "milk?", "gluten", "soy?", "egg", "mustard?"],
  "A&W Spicy Chipotle Chicken Wrap": ["poultry", "sesame?", "milk", "gluten", "soy?", "egg", "fish?", "sulphite?", "mustard"],
  "A&W Bacon Chicken Wrap": ["pork", "poultry", "milk?", "gluten", "soy?", "egg", "sulphite?", "mustard?"],
  "A&W Spicy Piri Piri Chicken Buddy": ["poultry", "treenut?", "sesame?", "milk?", "gluten", "soy", "egg?", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Plant-Based Burger": ["sesame", "milk?", "gluten", "soy", "egg", "fish?", "shellfish?", "sulphite?", "mustard"],
  "A&W Fish Sandwich": ["peanut?", "treenut?", "sesame?", "milk?", "gluten", "soy", "egg", "fish", "shellfish?", "sulphite?", "mustard"],
  "A&W Bacon & Egger": ["milk", "pork", "sesame", "gluten", "soy", "egg", "sulphite?"],
  "A&W Sausage & Egger": ["pork", "sesame", "milk", "gluten", "soy", "egg", "sulphite?"],
  "A&W Cheese & Egger": ["sesame", "milk", "gluten", "soy", "egg", "sulphite?"],
  "A&W Chicken & Cheddar (breakfast)": ["poultry", "sesame?", "milk", "gluten", "soy", "egg", "sulphite?"],
  "A&W Classic Bacon & Eggs": ["pork", "peanut", "sesame?", "milk?", "gluten", "soy", "egg", "sulphite?"],
  "A&W All-Canadian Special": ["pork", "sesame?", "milk", "gluten", "soy", "egg", "sulphite?"],
  "A&W Breakfast Wrap": ["pork", "milk", "gluten", "soy", "egg", "fish?", "sulphite?", "mustard?"],
  "A&W Hash Brown": ["milk?", "gluten?", "soy?"],
  "A&W Fries, regular": ["gluten?", "soy?"],
  "A&W Sweet Potato Fries": ["sesame?", "milk?", "gluten?", "soy?", "egg", "fish?", "sulphite?", "mustard"],
  "A&W Onion Rings": ["sesame?", "milk?", "gluten", "soy?", "egg?", "fish?", "shellfish?", "sulphite?", "mustard?"],
  "A&W Poutine": ["treenut?", "sesame?", "milk", "gluten?", "soy?", "egg?", "fish?", "shellfish?", "sulphite?", "mustard?"],
  // v144: Wendy's, from the allergens Wendy's lists for each item and the meats in its ingredients
  "Wendy's Dave's Single": ["beef", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Dave's Double": ["beef", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Dave's Triple": ["beef", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Baconator": ["pork", "beef", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Son of Baconator": ["pork", "beef", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Bacon Deluxe Single": ["pork", "beef", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Bacon Deluxe Double": ["pork", "beef", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Double Stack": ["beef", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Double Jr. Bacon Cheeseburger": ["pork", "beef", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Jr. Hamburger Deluxe": ["beef", "egg", "gluten", "mustard"],
  "Wendy's Jr. Cheeseburger Deluxe": ["beef", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Jr. Bacon Cheeseburger": ["pork", "beef", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Cheesy Cheddarburger": ["beef", "milk", "gluten", "soy"],
  "Wendy's Classic Chicken Sandwich": ["poultry", "egg", "gluten", "mustard"],
  "Wendy's Spicy Chicken Sandwich": ["poultry", "egg", "gluten", "mustard"],
  "Wendy's Buffalo Chicken Sandwich": ["poultry", "milk", "egg", "gluten"],
  "Wendy's Spicy Buffalo Chicken Sandwich": ["poultry", "milk", "egg", "gluten", "mustard"],
  "Wendy's Classic Asiago Ranch Chicken Club": ["pork", "poultry", "milk", "egg", "gluten"],
  "Wendy's Spicy Asiago Ranch Chicken Club": ["pork", "poultry", "milk", "egg", "gluten", "mustard"],
  "Wendy's Crispy Chicken Sandwich": ["poultry", "egg", "gluten", "mustard"],
  "Wendy's Chicken Strips, 3 pieces": ["poultry", "gluten"],
  "Wendy's Chicken Strips, 5 pieces": ["poultry", "gluten"],
  "Wendy's Crispy Chicken Nuggets, 6 pieces": ["poultry", "gluten"],
  "Wendy's Crispy Chicken Nuggets, 10 pieces": ["poultry", "gluten"],
  "Wendy's Grilled Chicken Wrap": ["poultry", "milk", "egg", "gluten"],
  "Wendy's Spicy Chicken Wrap": ["poultry", "milk", "egg", "gluten", "mustard"],
  "Wendy's Classic Chicken Wrap": ["poultry", "milk", "egg", "gluten"],
  "Wendy's Cobb Salad": ["pork", "poultry", "milk", "egg", "gluten", "mustard"],
  "Wendy's Grilled Caesar Salad": ["pork", "poultry", "milk", "egg", "gluten", "fish", "mustard"],
  "Wendy's Apple Pecan Chicken Salad": ["poultry", "milk", "soy", "treenut"],
  "Wendy's Taco Salad": ["beef", "milk", "gluten?", "soy"],
  "Wendy's Caesar Side Salad": ["pork", "milk", "egg", "gluten", "fish", "mustard"],
  "Wendy's Fries, small": [],
  "Wendy's Fries, medium": [],
  "Wendy's Fries, large": [],
  "Wendy's Baconator Fries": ["pork", "milk"],
  "Wendy's Poutine, small": ["poultry", "milk", "gluten", "soy"],
  "Wendy's Poutine": ["poultry", "milk", "gluten", "soy"],
  "Wendy's Bacon Poutine": ["pork", "poultry", "milk", "gluten", "soy"],
  "Wendy's Chili, small": ["beef", "milk", "gluten", "soy"],
  "Wendy's Chili, large": ["beef", "milk", "gluten", "soy"],
  "Wendy's Plain Baked Potato": [],
  "Wendy's Sour Cream & Chive Baked Potato": ["milk"],
  "Wendy's Apple Bites": [],
  "Wendy's Breakfast Baconator": ["pork", "milk", "egg", "gluten", "soy"],
  "Wendy's Bacon, Egg & Swiss Croissant": ["pork", "milk", "egg", "gluten", "soy"],
  "Wendy's Sausage, Egg & Swiss Croissant": ["pork", "milk", "egg", "gluten", "soy"],
  "Wendy's Egg & Cheese Croissant": ["milk", "egg", "gluten", "soy"],
  "Wendy's Bacon, Egg & Cheese Classic": ["pork", "milk", "egg", "gluten", "soy"],
  "Wendy's Sausage, Egg & Cheese Classic": ["pork", "milk", "egg", "gluten", "soy"],
  "Wendy's Egg & Cheese Classic": ["milk", "egg", "gluten", "soy"],
  "Wendy's Egg BLT": ["pork", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Bacon Breakfast Wrap": ["pork", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Sausage Breakfast Wrap": ["pork", "milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Egg & Cheese Breakfast Wrap": ["milk", "egg", "gluten", "soy", "mustard"],
  "Wendy's Seasoned Potatoes, small": [],
  "Wendy's Seasoned Potatoes, medium": [],
  "Wendy's Chocolate Frosty, junior": ["milk"],
  "Wendy's Chocolate Frosty, small": ["milk"],
  "Wendy's Chocolate Frosty, medium": ["milk"],
  "Wendy's Vanilla Frosty, small": ["milk"],
};
const DT_FULL = ['A&W', "Wendy's"];   // v143: chains whose DT_FOODS entries come from their own allergen tables and ingredients, not just extras
const OFF_ALG = { milk: 'milk', gluten: 'gluten', eggs: 'egg', soybeans: 'soy', peanuts: 'peanut', nuts: 'treenut', 'sesame-seeds': 'sesame', fish: 'fish', crustaceans: 'shellfish',
  molluscs: 'shellfish', mustard: 'mustard', 'sulphur-dioxide-and-sulphites': 'sulphite' };
const OFF_DIET_FIELDS = 'allergens_tags,traces_tags,ingredients_analysis_tags,labels_tags';
/* what Open Food Facts says about a pack: alg (our tags, ? = traces), dok (labels that rule things out), dchk (looked up) */
function offDiet(f, p) {
  if (!p || !['allergens_tags', 'traces_tags', 'ingredients_analysis_tags', 'labels_tags'].some(k => Array.isArray(p[k]))) return f;
  const tag = a => [...new Set((a || []).map(x => OFF_ALG[String(x).replace(/^[a-z]{2}:/, '')]).filter(Boolean))];
  const c = tag(p.allergens_tags), m = tag(p.traces_tags).filter(x => !c.includes(x));
  const an = (p.ingredients_analysis_tags || []).map(x => String(x).replace(/^[a-z]{2}:/, '')), lb = (p.labels_tags || []).map(x => String(x).replace(/^[a-z]{2}:/, ''));
  const ok = [];
  if (an.includes('vegan') || lb.some(x => /^vegan/.test(x))) ok.push('vegan');
  else if (an.includes('vegetarian') || lb.some(x => /^vegetarian/.test(x))) ok.push('vegetarian');
  if (lb.some(x => /halal/.test(x))) ok.push('halal');
  if (lb.some(x => /kosher/.test(x))) ok.push('kosher');
  if (lb.some(x => /gluten-free|no-gluten|sans-gluten/.test(x))) ok.push('glutenfree');
  if (!ok.includes('vegan') && an.includes('non-vegan') && !c.some(x => ['milk', 'egg', 'fish', 'shellfish'].includes(x))) m.push('animal');
  if (!ok.length && an.includes('non-vegetarian') && !c.some(x => ['fish', 'shellfish'].includes(x))) m.push('meat');
  delete f.alg; delete f.dok;
  if (c.length || m.length) f.alg = [...c, ...m.map(x => x + '?')];
  if (ok.length) f.dok = ok;
  f.dchk = 1; return f;
}
const dtCache = new Map();
function dtLeaf(f) {
  const key = `${f.source}|${f.name}|${f.brand || ''}|${(f.alg || []).join()}|${(f.dok || []).join()}`;
  if (dtCache.has(key)) return dtCache.get(key);
  const n = pkgName(`${f.name || ''} ${f.brand || ''}`).replace(/[’`]/g, "'"), out = new Set();
  const veto = new Set(Object.keys(DT_FREE).filter(t => DT_FREE[t].test(n)));   // "gluten-free bread" has no gluten
  DT_WORDS.forEach(([t, re, ex]) => { if (!veto.has(t) && re.test(ex ? n.replace(ex, ' ') : n)) out.add(t); });
  DT_MAY.forEach(([t, re]) => { if (!veto.has(t) && !out.has(t) && re.test(n)) out.add(t + '?'); });
  if (f.source === 'chain' && DT_FULL.includes(f.chain) && DT_FOODS[f.name]) out.clear();   // v143: these chains' own allergen tables are the whole list ("Chicken Buddy Burger" has no beef)
  if (f.source === 'built-in' || f.source === 'chain') (DT_FOODS[f.name] || []).forEach(t => out.add(t));
  (f.alg || []).forEach(t => out.add(t));
  if (out.has('milk')) {   // low in lactose when the only dairy words are hard cheese or butter (or it says lactose-free)
    const mw = DT_WORDS.find(x => x[0] === 'milk'), n1 = n.replace(mw[2], ' '), named = mw[1].test(n1), other = (f.alg || []).includes('milk') || ((f.source === 'built-in' || f.source === 'chain') && (DT_FOODS[f.name] || []).includes('milk'));
    if (DT_LACFREE.test(n) || (named && !other && !mw[1].test(n1.replace(DT_LOWLAC, ' ')))) out.add('lowlac');
  }
  const ok = f.dok || [], drop = ts => ts.forEach(t => { out.delete(t); out.delete(t + '?'); });
  if (ok.includes('vegan')) drop([...DT_MEATS, 'fish', 'shellfish', 'egg', 'milk', 'honey', 'animal']);
  else if (ok.includes('vegetarian')) drop([...DT_MEATS, 'fish', 'shellfish']);
  if (ok.includes('glutenfree')) drop(['gluten']);
  [...out].forEach(t => { if (t.endsWith('?') && out.has(t.slice(0, -1))) out.delete(t); });
  if (dtCache.size > 3000) dtCache.clear();
  dtCache.set(key, out); return out;
}
/* the foods inside a meal, home idea or grouped meal (and a cooked pack's own pack) */
function dtParts(f) {
  if (!f) return [];
  if (f.items?.length) return f.items.map(i => i.food).filter(Boolean);
  if (f.source === 'meal') { const m = mealOf(f); if (m?.items?.length) return m.items.map(i => i.food).filter(Boolean); }
  if (f.source === 'idea') { const i = ideaFoods().find(x => x.id === f.id); if (i) return i.items.map(x => x.food); }
  return [];
}
function dtTags(f, depth = 0) {
  const parts = depth < 3 ? dtParts(f) : [];
  if (!parts.length) {
    const own = f.cookOf ? S.foods.find(x => x.id === f.cookOf) : null;
    return own ? new Set([...dtLeaf(f), ...dtLeaf(own)]) : dtLeaf(f);
  }
  const out = new Set(); parts.forEach(p => dtTags(p, depth + 1).forEach(t => out.add(t)));
  [...out].forEach(t => { if (t.endsWith('?') && out.has(t.slice(0, -1))) out.delete(t); });
  if (out.has('lowlac') && parts.some(p => { const s = dtTags(p, depth + 1); return s.has('milk') && !s.has('lowlac'); })) out.delete('lowlac');
  return out;
}
const dtDiet = () => S.targets?.diet || null;
const dtAvoid = () => (dtDiet()?.avoid || []).filter(k => DT_KEYS.includes(k));
const dtOwn = () => (dtDiet()?.own || []).filter(Boolean);
const dtOn = () => !!(dtAvoid().length || dtOwn().length);
const dtStem = w => { w = pkgName(w).trim(); return w.length > 4 ? w.replace(/(ies)$/, 'y').replace(/(es|s)$/, '') : w; };
const dtNames = f => [f, ...dtParts(f)].map(x => pkgName(x?.name || ''));
/* what in this food clashes with what you avoid: {has, may, own} (null when nothing does, or you avoid nothing) */
function clashes(f) {
  if (!f || !dtOn()) return null;
  const tg = dtTags(f), has = new Set(), may = new Set();
  dtAvoid().forEach(k => {
    (DT_RULE[k] || [k]).forEach(t => { if (k === 'lactose' && tg.has('lowlac')) return; if (tg.has(t)) has.add(t); else if (tg.has(t + '?')) may.add(t); });
    if (k === 'kosher' && ['beef', 'poultry', 'meat'].some(t => tg.has(t)) && tg.has('milk')) has.add('meatmilk');
  });
  const names = dtNames(f), own = dtOwn().filter(w => { const s = dtStem(w); return s.length >= 3 && names.some(n => n.includes(s)); });
  if (!has.size && !may.size && !own.length) return null;
  const allergy = dtAvoid().some(k => DT_ALLERGY.has(k) && (has.has(k) || may.has(k) || (k === 'lactose' && has.has('milk'))));
  return { has: [...has], may: [...may].filter(t => !has.has(t)), own, allergy };
}
const dtList = a => a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`;
function clashTxt(c) {
  const has = [...c.has.map(t => DT_WORD[t]), ...c.own], may = c.may.map(t => DT_WORD[t]);
  return [has.length ? `Has ${dtList(has)}` : '', may.length ? `${has.length ? 'may have' : 'May have'} ${dtList(may)}` : ''].filter(Boolean).join(', ');
}
/* a small warning under a food's name in lists */
function avBadge(f) { const c = clashes(f); return c ? `<span class="av-b" title="${esc(clashTxt(c))}, which you avoid">⚠ ${esc(clashTxt(c))}</span>` : ''; }
/* How much?: the warning, worded for what you avoid */
function avoidHtml(f) {
  const c = clashes(f); if (!c) return '';
  return `<p class="gwarn av-w" id="aAvoid">⚠ ${esc(clashTxt(c))}, which you avoid.${c.allergy ? ' With an allergy, always check the label.' : ''}</p>`;
}
/* older scans: ask Open Food Facts once for allergens and labels, only when you avoid something */
const dtTried = new Set();
async function dietFill(f) {
  if (!dtOn() || !f?.barcode || !['scan', 'label'].includes(f.source) || f.dchk || !navigator.onLine || dtTried.has(f.id)) return;
  dtTried.add(f.id);
  try {
    const res = await fetch(`${OFF}/api/v2/product/${f.barcode}.json?fields=${OFF_DIET_FIELDS}`);
    if (!res.ok) { dtTried.delete(f.id); return; }
    const j = await res.json(); if (j.status !== 1 || !j.product) return;
    const add = offDiet({}, j.product); if (!add.dchk) return;
    const saved = S.foods.find(x => x.id === f.id);
    [f, saved].forEach(t => { if (!t) return; delete t.alg; delete t.dok; if (add.alg) t.alg = add.alg; if (add.dok) t.dok = add.dok; t.dchk = 1; });
    if (saved) touchMeta();
    if (SH.open && $('aFood')?.dataset.id === f.id) { $('aAvoid')?.remove(); if (clashes(f)) $('aFood').insertAdjacentHTML('afterend', avoidHtml(f)); }
  } catch (e) { dtTried.delete(f.id); }
}
function dietFillAll() { if (dtOn()) S.foods.filter(f => f.barcode && !f.dchk).slice(0, 12).forEach(f => dietFill(f)); }
/* the picker: diets, allergies and intolerances, and your own words */
function dtPickerHtml(st) {
  const chip = ([k, l]) => `<button type="button" class="chip" data-dt="${k}" aria-pressed="${st.avoid.includes(k)}">${esc(l)}</button>`;
  return `<div class="dt-pick"><div class="ob-label">Diet</div><div class="chips wrap dt-chips" id="dtDiet" role="group" aria-label="Diet">${DIET_OPTS.map(chip).join('')}</div>
    <div class="ob-label">Allergies and intolerances</div><div class="chips wrap dt-chips" id="dtAlg" role="group" aria-label="Allergies and intolerances">${ALG_OPTS.map(chip).join('')}</div>
    <label class="dt-own">Anything else you don’t eat?<input id="dtOwn" maxlength="120" autocomplete="off" placeholder="e.g. mushrooms, strawberries" value="${esc(st.own.join(', '))}"></label></div>`;
}
const dtParse = s => [...new Set(String(s || '').split(/[,;\n]/).map(x => x.trim().toLowerCase().slice(0, 30)).filter(x => x.length >= 3))].slice(0, 12);
function dtWire(el, st) {
  el.querySelectorAll('[data-dt]').forEach(b => b.onclick = () => { const k = b.dataset.dt, on = !st.avoid.includes(k); haptic();
    st.avoid = on ? [...st.avoid, k] : st.avoid.filter(x => x !== k); b.setAttribute('aria-pressed', on); st.touched = true; });
  const o = el.querySelector('#dtOwn'); if (o) o.oninput = () => { st.own = dtParse(o.value); st.touched = true; };
}
const dtClean = st => { const avoid = DT_KEYS.filter(k => st.avoid.includes(k)), own = dtParse((st.own || []).join(',')); return { avoid, ...(own.length ? { own } : {}), at: todayIso() }; };
function dtSet(st, quiet) {
  const prev = S.targets.diet, nx = dtClean(st);
  S.targets = { ...S.targets, diet: nx }; touchMeta(); renderAll();
  if (quiet) return;
  const n = nx.avoid.length + (nx.own || []).length;
  toast(n ? `Saved: ${n} to avoid` : 'Saved: nothing to avoid', { label: 'Undo', fn: () => { const t = { ...S.targets }; if (prev === undefined) delete t.diet; else t.diet = prev; S.targets = t; touchMeta(); renderAll(); } });
}
function dtSummary() {
  const d = dtDiet(); if (!d) return 'Not set yet';
  const xs = [...dtAvoid().map(k => DT_LABEL[k]), ...dtOwn()];
  return xs.length ? xs.join(', ') : 'Nothing';
}
function openDiet() {
  const st = { avoid: [...dtAvoid()], own: [...dtOwn()] };
  openSheet('Foods you avoid', `<p class="hint" id="dtIntro">Pick anything you don’t eat. Meal ideas and Plan my day work around them, and foods that have them show a warning.</p>
    ${dtPickerHtml(st)}
    <p class="hint dt-note" id="dtNote">Warnings come from food names, ingredients and Open Food Facts, so they can miss things. With an allergy, always check the label.</p>
    <button class="btn" id="dtSave" type="button">Save</button>`);
  dtWire(sheetBody, st);
  $('dtSave').onclick = () => { st.own = dtParse($('dtOwn').value); haptic(); closeSheet(); dtSet(st); dietFillAll(); };
}
/* Today asks once, everyone who hasn't answered (old and new). cutlog.dietAsk = '0' (tests) never asks on this phone */
const dtAskOff = () => { try { return localStorage.getItem('cutlog.dietAsk') === '0'; } catch (e) { return false; } };
function renderDtAsk() {
  const el = $('dtAsk'); if (!el) return;
  el.hidden = !S.onboarded || day !== todayIso() || S.targets?.diet !== undefined || dtAskOff();
}
$('dtAskGo').onclick = () => { haptic(); openDiet(); };
$('dtAskNo').onclick = () => { haptic(); dtSet({ avoid: [], own: [] }); };
function renderDietCard() {
  if (!$('dietV')) return;
  const d = dtDiet(); $('dietV').textContent = dtSummary(); $('dietV').classList.toggle('muted', !d || !dtOn());
}
$('dietEdit').onclick = () => { haptic(); openDiet(); };

/* =================== v131: MEALS THAT GO TOGETHER ===================
   Kan, 30 Nov: "make the app learn and smartly combine meals instead of throwing weird combos at you". Plan my day already leans
   toward foods you've had in the same meal. Now, for foods you've never had together, it also steers away from sweet with savoury
   (yogurt with rice, oats with tuna) and two starches in one meal (rice with pasta), and it learns from your ×: a suggested food
   you take out of a meal is paired less with what stayed, and planned less in that meal (localStorage cutlog.planNo, per phone,
   fading by half every 3 weeks). Roles come from the food's name (English and French), or its ingredients. */
const ROLE_SWEET = /\b(yogh?o?urts?|skyr|berr\w*|blueberr\w*|bananas?|apples?|oats?|oatmeal|avoine|gruau|granola|cereals?|cereales?|pancakes?|waffles?|hotcakes|muffins?|donuts?|doughnuts?|cookies?|chocolate|chocolat|honey|miel|jam|confiture|syrup|sirop|ice cream|halo top|cool whip|whipped|fruits?|smoothies?|pudding|parfait|custard|pap|ogi|akamu|puff-puff|chin chin|cakes?|dessert|overnight|over night)\b/;
const ROLE_SAVORY = /\b(chicken|poulet|beef|boeuf|steak|pork|porc|ham|jambon|bacon|turkey|dinde|sausages?|fish|poisson|basa|swai|salmon|saumon|tuna|thon|shrimps?|tilapia|whiting|cod|rice|riz|pasta|pates|spaghetti|noodles?|potato(es)?|patates?|fries|beans?|lentils?|chickpeas?|tofu|stew|soup|soupe|chili|curry|broccoli|spinach|vegetables?|veggies?|salad|egusi|okra|jollof|eba|fufu|yam|amala|semo|shawarma|burrito|pizza|burgers?|sushi|suya|moi moi|akara|stir fry|wings?|thighs?|efo|ogbono|eggs?|omelett?e)\b/;
const ROLE_STARCH = /\b(rice|riz|pasta|pates|spaghetti|macaroni|noodles?|potato(es)?|patates?|fries|bread|pain|toast|bagels?|wraps?|tortillas?|pitas?|eba|fufu|pounded yam|amala|semo|yam|plantains?|oats?|oatmeal|quinoa|couscous|pancakes?|waffles?|garri|indomie)\b/;
function roleOf(f, depth = 0) {
  const n = pkgName(f?.name || ''), r = { sw: ROLE_SWEET.test(n), sv: ROLE_SAVORY.test(n), st: ROLE_STARCH.test(n) };
  if (!r.sw && !r.sv && !r.st && depth < 2) dtParts(f).forEach(p => { const q = roleOf(p, depth + 1); r.sw ||= q.sw; r.sv ||= q.sv; r.st ||= q.st; });
  return r;
}
const PNO_KEY = 'cutlog.planNo', PNO_HALF = 21, PNO_MAX = 200;
const pnoLoad = () => { try { return JSON.parse(localStorage.getItem(PNO_KEY)) || {}; } catch (e) { return {}; } };
function pnoMap() {
  const st = pnoLoad(), m = new Map(), now = Date.now();
  Object.entries(st.p || {}).forEach(([k, x]) => { const v = x.n * Math.pow(0.5, Math.max(0, now - x.at) / 864e5 / PNO_HALF); if (v >= 0.2) m.set(k, v); });
  return m;
}
/* you took a suggested food out of a meal: remember it with what stayed, and in that meal */
function pnoNote(gone, rest, slot) {
  if (!gone?.food?.id) return;
  const st = pnoLoad(), p = st.p ||= {}, now = Date.now(), bump = k => { const x = p[k], n = x ? x.n * Math.pow(0.5, Math.max(0, now - x.at) / 864e5 / PNO_HALF) : 0; p[k] = { n: n + 1, at: now }; };
  bump(`@${slot}:${gone.food.id}`);
  rest.forEach(x => { if (x.food?.id && x.food.id !== gone.food.id) bump([gone.food.id, x.food.id].sort().join('|')); });
  const ks = Object.keys(p); if (ks.length > PNO_MAX) ks.sort((a, b) => p[a].at - p[b].at).slice(0, ks.length - PNO_MAX).forEach(k => delete p[k]);
  try { localStorage.setItem(PNO_KEY, JSON.stringify(st)); } catch (e) {}
}

/* =================== v73: PLAN MY DAY ===================
   Builds a day of meals from what you actually eat (your saved meals and the foods you've logged in the last 4 weeks, at your
   usual amounts, in the meals you usually have them), plus one or two of the built-in home ideas, rotated. It aims for the
   calorie range and the protein target, leaning on the most protein per calorie, and changes things up from the last few
   plans (Shuffle gives another version). Today fills only the meals still ahead; Tomorrow plans a whole day. Nothing is planned
   after 8 pm. Plans are kept in localStorage cutlog.plan (not in the saved data); since v124 they also sync through their own
   Firestore document (users/{uid}/meta/plan, see PLAN SYNC below); logging a meal from the plan makes ordinary entries. */
const PLAN_KEY = 'cutlog.plan', PLAN_DAYS = 28, PLAN_END_H = 20, PLAN_MIN_KCAL = 30;
const SLOT_END = { breakfast: 11.5, lunch: 16, dinner: PLAN_END_H, snacks: PLAN_END_H };   // the defaults; v90: slotEnd() follows your meal times
const IDEA_SLOTS = { protoats: ['breakfast'], eggstoast: ['breakfast', 'lunch'], beanseggs: ['breakfast', 'lunch'], yogbowl: ['snacks', 'breakfast'], cottage: ['snacks', 'breakfast'], whites: ['snacks', 'breakfast'] };
function planStore() { try { return JSON.parse(localStorage.getItem(PLAN_KEY)) || {}; } catch (e) { return {}; } }
function planSave(x, remote) { try {
  if (!remote) { x.updatedAt = Math.max(Date.now(), (x.updatedAt || 0) + 1); x.dirty = true; }   // v124: a change here gets sent to your other devices
  localStorage.setItem(PLAN_KEY, JSON.stringify(x));
} catch (e) {} if (!remote) planFlushSoon(); }
/* =================== v124: PLAN SYNC ===================
   Kan, 20 Nov 2026: "Plan my day on pc is different from plan my day on mobile" (plans were per device), then "Yes please make them
   sync". The plans go in their own document, users/{uid}/meta/plan = {plans, recent, updatedAt}, so a plan change never fights with
   a food or meal change in meta/main (the invite-list rules already cover everything under users/{uid}). Nothing new in cutlog.v1.
   Merging is per day: a plan you've touched (locked, chose, shuffled, left for later, logged from) beats one the app only built by
   itself (u = touched); otherwise the newer one wins. So a laptop that opens Plan my day a second before your phone's plan arrives
   doesn't wipe it. Days before yesterday are dropped. Merging is the same on both sides, so the two devices settle on one plan. */
const PLAN_SYNC = { timer: null, busy: false };
function planPick(a, b) { if (!a) return b; if (!b) return a; if (!!a.u !== !!b.u) return a.u ? a : b; return (b.at || 0) > (a.at || 0) ? b : a; }
function planMerge(local, remote) {
  const keep = shift(todayIso(), -1), plans = {};
  new Set([...Object.keys(local.plans || {}), ...Object.keys(remote.plans || {})]).forEach(d => { if (d >= keep) { const w = planPick(local.plans?.[d], remote.plans?.[d]); if (w) plans[d] = w; } });
  const newer = (remote.updatedAt || 0) > (local.updatedAt || 0);
  return { plans, recent: (newer ? remote.recent : local.recent) || [], updatedAt: Math.max(local.updatedAt || 0, remote.updatedAt || 0) };
}
const planDocOf = st => ({ plans: st.plans || {}, recent: st.recent || [], updatedAt: st.updatedAt || Date.now() });
/* a plan document from another device */
function planRemote(data) {
  if (!data) return false;
  const st = planStore(), m = planMerge(st, data);
  const sameAsRemote = JSON.stringify(m.plans) === JSON.stringify(Object.fromEntries(Object.entries(data.plans || {}).filter(([d]) => d >= shift(todayIso(), -1))));
  const changed = JSON.stringify(m.plans) !== JSON.stringify(st.plans || {}) || JSON.stringify(m.recent) !== JSON.stringify(st.recent || []);
  const out = { ...m, dirty: !sameAsRemote || (st.dirty && (st.updatedAt || 0) > (data.updatedAt || 0)) };
  if (out.dirty) out.updatedAt = Math.max(Date.now(), out.updatedAt + 1);
  planSave(out, true); if (out.dirty) planFlushSoon();
  if (changed) safe(() => { renderPlanBtn(); if (SH.open && $('sheetTitle').textContent === 'Plan my day' && $('plWrap')) renderPlan(); });
  return changed;
}
function planFlushSoon() { if (!Sync.user) return; clearTimeout(PLAN_SYNC.timer); PLAN_SYNC.timer = setTimeout(planFlush, 900); }
async function planFlush() {
  const st = planStore(); if (!Sync.user || !Sync.db || !st.dirty || PLAN_SYNC.busy) return;
  if (!navigator.onLine) { clearTimeout(PLAN_SYNC.timer); PLAN_SYNC.timer = setTimeout(planFlush, 15000); return; }
  PLAN_SYNC.busy = true; const doc = planDocOf(st);
  try {
    await Sync.db.collection('users').doc(Sync.user.uid).collection('meta').doc('plan').set(doc);
    const now = planStore(); if (now.updatedAt === doc.updatedAt) { now.dirty = false; planSave(now, true); }
    PLAN_SYNC.busy = false; if (planStore().dirty) planFlushSoon();
  } catch (e) { PLAN_SYNC.busy = false; if (e?.code !== 'permission-denied') { clearTimeout(PLAN_SYNC.timer); PLAN_SYNC.timer = setTimeout(planFlush, 15000); } }
}
function planListen(base) {
  return base.collection('meta').doc('plan').onSnapshot(snap => {
    if (snap.metadata.hasPendingWrites) return;
    if (snap.exists) planRemote(snap.data());
    else { const st = planStore(); if (st.plans && Object.keys(st.plans).length) { st.dirty = true; planSave(st, true); planFlushSoon(); } }   // first device to sync: send its plans
  }, () => {});
}
const nowH = () => { const d = new Date(); return d.getHours() + d.getMinutes() / 60; };
const slotLabel = k => SLOTS.find(s => s[0] === k)[1];

/* ===================== v90: MEAL TIMES, LIGHT DINNER, PLAN LATER =====================
   Kan (5 Nov): "because I like to have my dinner before 7 or 8pm doesn't mean everyone does": anyone can set when they have
   breakfast, lunch and dinner and their latest meal (You → Meal times). Kept in the targets (targets.times, hours as numbers,
   so it syncs like adjWk; nothing new at the top level). Not set = the old fixed hours, so nothing changes for anyone who
   doesn't touch it (breakfast can be planned until 11:30, lunch until 4 pm, dinner and snacks until 8 pm).
   In the last hour before the latest meal, Today's plan keeps what's left light (LIGHT_KCAL at most, protein first) however
   many calories are left, so a late meal doesn't hurt sleep; the rest stays in the weekly budget.
   Plan later: a meal can be left "not planned yet" (you'll eat it, you just don't know what). The planner keeps room for it
   (about your usual size of that meal) and plans the rest around it. Kept in the plan (localStorage cutlog.plan, `later`). */
const TIMES_DEF = { breakfast: 8, lunch: 12.5, dinner: 18.5, last: 20 };
const LIGHT_KCAL = 450, LIGHT_PRO = 40, LIGHT_H = 1;
const T4 = t => ({ breakfast: t.breakfast, lunch: t.lunch, dinner: t.dinner, last: t.last });
const mealTimes = () => T4({ ...TIMES_DEF, ...(S.targets?.times || {}) });     // your usual (work-day) times; v102: only the four times
/* ===================== v102: OFF DAYS =====================
   Kan (7 Nov): he doesn't have breakfast at the same time on his days off, and his days off change week to week.
   You → Meal times can keep a second set of times for off days (`times.offOn`, `times.off`) and the usual off days
   (`times.offDays`, 0 = Sunday; Sat and Sun to start). Plan my day has a Work day / Off day switch for Today and Tomorrow,
   kept per date in `times.days` ({date: 'off' | 'work'}, only when it differs from the usual pattern, last 14 days kept).
   All inside targets.times, so it syncs like the times themselves; nothing new at the top level. Off days switched off,
   or not set: every day uses the usual times, exactly as before. */
const OFF_DAYS_DEF = [6, 0];
const timesCfg = () => S.targets?.times || {};
const offOn = () => !!(timesCfg().offOn && timesCfg().off);
const offDays = () => timesCfg().offDays || OFF_DAYS_DEF;
const usualKind = d => offDays().includes(parseIso(d).getDay()) ? 'off' : 'work';
function dayKind(d) { if (!offOn()) return 'work'; const o = timesCfg().days?.[d]; return o === 'off' || o === 'work' ? o : usualKind(d); }
function dayTimes(d) { const b = mealTimes(); return dayKind(d) === 'off' ? T4({ ...b, ...timesCfg().off }) : b; }
const offDefaults = b => ({ breakfast: Math.min(b.breakfast + 2, 11), lunch: Math.min(b.lunch + 1, 15), dinner: Math.min(b.dinner + 0.5, 21), last: Math.min(b.last + 1, 23.5) });
function setDayKind(d, k) {
  const t = { ...timesCfg() }, days = { ...(t.days || {}) }, keep = shift(todayIso(), -14);
  if (k === usualKind(d)) delete days[d]; else days[d] = k;
  Object.keys(days).forEach(x => { if (x < keep) delete days[x]; });
  if (Object.keys(days).length) t.days = days; else delete t.days;
  S.targets = { ...S.targets, times: t }; touchMeta();
}
const hShort = h => hourText(h).replace(':00', '');
const dayTimesTxt = d => { const t = dayTimes(d); return `Breakfast ${hShort(t.breakfast)}, lunch ${hShort(t.lunch)}, dinner ${hShort(t.dinner)}, latest meal ${hShort(t.last)}.`; };
function slotEnd(s, d) {          // a meal can still be planned for today until this hour (v102: that day's times)
  const t = dayTimes(d || todayIso());
  if (s === 'breakfast') return Math.min(t.breakfast + 3.5, t.lunch, t.last);
  if (s === 'lunch') return Math.min(t.lunch + 3.5, t.dinner, t.last);
  return t.last;
}
const lightFrom = d => { const t = dayTimes(d || todayIso()); return Math.max(t.last - LIGHT_H, t.dinner + 0.5); };
const hmOf = h => `${String(Math.floor(h)).padStart(2, '0')}:${String(Math.round((h % 1) * 60)).padStart(2, '0')}`;
const hOf = s => { const m = /^(\d{1,2}):(\d{2})/.exec(s || ''); return m ? +m[1] + +m[2] / 60 : null; };
/* your usual size of a meal (median of the days you had it in the last 4 weeks), or a share of your targets */
function slotTypical(s) {
  const T = S.targets, mid = (T.calLo + T.calHi) / 2, share = { breakfast: 0.25, lunch: 0.3, dinner: 0.35, snacks: 0.1 }[s];
  const t = todayIso(), since = shift(t, -PLAN_DAYS), ks = [], ps = [];
  Object.keys(S.log).filter(d => d >= since && d < t).forEach(d => { const g = (S.log[d] || []).filter(e => slotOf(e) === s);
    if (g.length) { ks.push(g.reduce((a, e) => a + e.kcal, 0)); ps.push(g.reduce((a, e) => a + e.pro, 0)); } });
  if (ks.length < 3) return { kcal: mid * share, pro: T.protein * share };
  const med = a => { const b = [...a].sort((x, y) => x - y), n = b.length; return n % 2 ? b[(n - 1) / 2] : (b[n / 2 - 1] + b[n / 2]) / 2; };
  return { kcal: Math.min(Math.max(med(ks), mid * 0.1), mid * 0.5), pro: Math.min(med(ps), T.protein * 0.5) };
}
/* everything the planner can use, with your usual amount and meal for each */
function planCandidates() {
  const t = todayIso(), since = shift(t, -PLAN_DAYS), map = new Map(), daysLogged = new Set(), slotDays = { breakfast: new Set(), lunch: new Set(), dinner: new Set(), snacks: new Set() };
  const pairs = new Map(), together = {};     // foods you have in the same meal on the same day go together in a plan too
  Object.keys(S.log).filter(d => d >= since && d < t).forEach(d => (S.log[d] || []).forEach(e => {
    daysLogged.add(d); slotDays[slotOf(e)]?.add(d);
    const f0 = e.food; if (!f0 || !(e.qty > 0) || ['entry', 'chain'].includes(f0.source)) return;
    let f;
    if (f0.source === 'meal') { const m = mealOf(f0); if (!m) return; f = mealFood(m); }
    else if (f0.source === 'idea') f = ideaFoods().find(x => x.id === f0.id) || null;
    else f = freshFood(f0);
    if (!f || !unitsFor(f).some(u => u.key === e.unit)) return;
    const c = map.get(f.id) || { food: f, amounts: new Map(), slots: {}, days: new Set() };
    const ak = `${r1(e.qty)}|${e.unit}|${oilKey(e.oil) || ''}`; c.amounts.set(ak, (c.amounts.get(ak) || 0) + 1);
    c.slots[slotOf(e)] = (c.slots[slotOf(e)] || 0) + 1; c.days.add(d); map.set(f.id, c);
    (together[d + slotOf(e)] ||= new Set()).add(f.id);
  }));
  Object.values(together).forEach(g => { const a = [...g].sort(); a.forEach((x, i) => a.slice(i + 1).forEach(y => pairs.set(x + '|' + y, (pairs.get(x + '|' + y) || 0) + 1))); });
  const out = [];
  map.forEach(c => {
    const [ak] = [...c.amounts.entries()].sort((a, b) => b[1] - a[1])[0], [q, unit, oil] = ak.split('|');
    const n = Object.values(c.slots).reduce((a, b) => a + b, 0), slots = Object.keys(c.slots).filter(s => c.slots[s] >= Math.max(1, n * 0.3));
    const cand = mkCand(c.food, +q, unit, oil || null, slots, c.days.size, c.food.source === 'idea');
    if (cand) out.push(cand);
  });
  S.meals.forEach(m => { const f = mealFood(m); if (map.has(f.id)) return;      // saved meals you haven't logged lately still count
    const cand = mkCand(f, 1, 'serving', null, [S.slotPref?.[f.id] || 'lunch', ...(S.slotPref?.[f.id] ? [] : ['dinner'])], 0, false); if (cand) out.push(cand); });
  ideaFoods().forEach(f => { if (map.has(f.id) || clashes(f)) return;      // v131: no home idea with something you avoid
    const slots = IDEA_SLOTS[f.id.slice(5)] || (f.snack ? ['snacks'] : ['lunch', 'dinner']);
    const cand = mkCand(f, 1, 'serving', null, slots, 0, true); if (cand) out.push(cand); });
  const nd = daysLogged.size, used = SLOTS.map(s => s[0]).filter(s => slotDays[s].size >= Math.max(2, nd * 0.25));
  return { list: out, pairs, no: pnoMap(), days: nd, slots: used.length >= 2 ? used : ['breakfast', 'lunch', 'dinner'] };   // v131: pairs you took out
}
function mkCand(food, qty, unit, oil, slots, freq, idea) {
  const base = calc(food, qty, unit); if (!(base.kcal >= PLAN_MIN_KCAL)) return null;
  const small = (unit === 'serving' || unit === 'piece') && qty <= 1 && base.kcal <= 250 && food.source !== 'meal' && !idea;
  const scales = idea || food.source === 'meal' ? [1] : bigUnit(unit) ? [0.75, 1, 1.25, 1.5] : small ? [1, 2] : HAND.includes(unit) || unit === 'cup' ? [1, 1.5] : [1];
  const at = {}; scales.forEach(s => { const q = planQty(qty * s, unit), v = calc(food, q, unit); at[s] = { q, kcal: v.kcal + (OIL[oil]?.k || 0), pro: v.pro }; });
  return { key: food.id, food, qty, unit, oil, slots, freq, idea, scales, at, role: roleOf(food), bad: !!clashes(food) };   // v131
}
const planQty = (q, unit) => bigUnit(unit) ? Math.max(5, Math.round(q / 5) * 5) : Math.round(q * 4) / 4;
/* a plan: [{c, s, slot}]. Lower score is better. */
function planScore(items, base, T, recent, pairs, no) {
  let k = base.kcal, p = base.pro, ideas = 0, fam = 0; const per = {};
  for (const it of items) { const a = it.c.at[it.s]; k += a.kcal; p += a.pro; if (it.c.idea) ideas++; fam += Math.min(it.c.freq, 8); per[it.slot] = (per[it.slot] || 0) + 1; }
  const mid = (T.calLo + T.calHi) / 2;
  let sc = (Math.round(k) < T.calLo ? 40 + (T.calLo - k) * 8 : 0) + (Math.round(k) > T.calHi ? 40 + (k - T.calHi) * 30 : 0) + Math.abs(k - mid) * 0.15;
  /* v115: going over the top costs more than a gram of protein, so a plan never trades a few kcal over the range for protein it can't reach anyway (BH25 landed at 2,408 of 2,400 now and then) */
  sc += Math.max(0, T.protein - p) * 12 + (proHit(p, T) ? 0 : 60) + Math.max(0, p - T.protein - 30) * 0.5;   // showing 179 of 180 is a miss
  if (ideas > 2) sc += 1e4; if (ideas === 2) sc += 70; if (!ideas && items.length) sc += 25;   // one home idea is the norm, two now and then
  const bySlot = {}; items.forEach(it => (bySlot[it.slot] ||= []).push(it));
  const ids = new Set(items.filter(it => !it.c.idea).map(it => it.c.key));        // an idea repeating a food already in the plan (ground chicken twice)
  items.forEach(it => { if (it.c.idea && it.c.food.items?.some(x => ids.has(x.food.id))) sc += 35; });
  Object.entries(bySlot).forEach(([sl, g]) => {
    if (sl !== 'snacks' && !g.some(it => it.c.at[it.s].pro >= 15)) sc += 60;      // a main meal needs a protein (no plate of plain rice)
    if (pairs) g.forEach((a, i) => g.slice(i + 1).forEach(b => { const pk = [a.c.key, b.c.key].sort().join('|'), n = pairs.get(pk) || 0; if (n >= 3) sc -= 12;
      /* v131: foods you've never had together that don't go together (sweet with savoury, two starches), and pairs you took out */
      const ra = a.c.role, rb = b.c.role;
      if (!n && ra && rb) { if ((ra.sw && !ra.sv && rb.sv && !rb.sw) || (rb.sw && !rb.sv && ra.sv && !ra.sw)) sc += 30; else if (ra.st && rb.st) sc += 18; }
      const x = no?.get(pk); if (x) sc += 30 * Math.min(x, 3); }));
    if (no) g.forEach(a => { const x = no.get(`@${sl}:${a.c.key}`); if (x) sc += 20 * Math.min(x, 3); });
  });
  items.forEach(it => { if (it.c.bad) sc += 90; });   // v131: your own food with something you avoid: only when nothing else fits
  items.forEach(it => { const r = recent.indexOf(it.c.key); if (r >= 0) sc += 45 * (1 - r / Math.max(recent.length, 1)) + 15; });
  if (items.length) sc -= 6 * fam / items.length;
  Object.values(per).forEach(n => { if (n > 2) sc += (n - 2) * 40; });
  return { sc, kcal: k, pro: p };
}
function buildPlan(cands, slots, base, T, recent, avoidSig, minPer = 1) {
  const pools = {}; slots.forEach(s => { pools[s] = cands.list.filter(c => c.slots.includes(s)); if (!pools[s].length) pools[s] = cands.list.filter(c => !c.idea && c.at[1].kcal >= 200); });
  const rnd = a => a[Math.floor(Math.random() * a.length)];
  const pickW = pool => { const w = pool.map(c => 1 + Math.min(c.freq, 8) + 8 * c.at[1].pro / Math.max(c.at[1].kcal, 1) * 10); let x = Math.random() * w.reduce((a, b) => a + b, 0); for (let i = 0; i < pool.length; i++) { x -= w[i]; if (x <= 0) return pool[i]; } return pool[pool.length - 1]; };
  const lo = s => s === 'snacks' ? 0 : minPer;
  const fresh = () => { const it = []; slots.forEach(s => { const pool = pools[s]; if (!pool.length) return; const n = lo(s) + Math.floor(Math.random() * (3 - lo(s)));
    for (let i = 0; i < n; i++) { const c = pickW(pool); if (it.some(x => x.c.key === c.key)) continue; it.push({ c, s: rnd(c.scales), slot: s }); } }); return it; };
  const sig = it => it.map(x => `${x.slot}:${x.c.key}:${x.s}`).sort().join('|');
  /* v74: a breakfast, lunch or dinner left empty is a clear miss (the food picked for it may already be in another meal) */
  const scoreOf = it => planScore(it, base, T, recent, cands.pairs, cands.no).sc + slots.filter(s => lo(s) > 0 && pools[s].length && !it.some(x => x.slot === s)).length * 250;
  const found = new Map();
  for (let trial = 0; trial < 160; trial++) {
    let cur = fresh(), best = scoreOf(cur);
    for (let step = 0; step < 50; step++) {
      const nx = cur.slice(), mv = Math.random(), s = rnd(slots), pool = pools[s]; if (!pool.length) continue;
      const inS = nx.map((x, i) => [x, i]).filter(([x]) => x.slot === s);
      if (mv < 0.4 && inS.length) { const [, i] = rnd(inS), c = rnd(pool); if (nx.some(x => x.c.key === c.key)) continue; nx[i] = { c, s: rnd(c.scales), slot: s }; }
      else if (mv < 0.65 && nx.length) { const i = Math.floor(Math.random() * nx.length); nx[i] = { ...nx[i], s: rnd(nx[i].c.scales) }; }
      else if (mv < 0.85 && inS.length < 2) { const c = rnd(pool); if (nx.some(x => x.c.key === c.key)) continue; nx.push({ c, s: rnd(c.scales), slot: s }); }
      else if (inS.length > lo(s)) { const [, i] = rnd(inS); nx.splice(i, 1); }
      else continue;
      const v = scoreOf(nx); if (v <= best) { best = v; cur = nx; }
    }
    const g = sig(cur); if (!found.has(g)) found.set(g, { items: cur, sc: best });
  }
  let ranked = [...found.entries()].filter(([g]) => g !== avoidSig).sort((a, b) => a[1].sc - b[1].sc);
  if (!ranked.length) return null;
  /* v95: the scores lean this way, but now and then a near-best plan had as many home ideas as own foods (2 and 2), or a main
     meal without a 15 g protein; when any plan keeps the rules, pick among those (else the closest, as before) */
  const keeps = it => { const id = it.filter(y => y.c.idea).length, by = {}; it.forEach(y => (by[y.slot] ||= []).push(y));
    return id <= 2 && it.length - id > id && Object.entries(by).every(([sl, g]) => sl === 'snacks' || g.some(y => y.c.at[y.s].pro >= 15)); };
  const good = ranked.filter(([, x]) => keeps(x.items) && x.sc <= ranked[0][1].sc + 60); if (good.length) ranked = good;   // v98: only among plans close to the best, so calories and protein never pay for it
  const top = ranked.filter(([, x]) => x.sc <= ranked[0][1].sc + 35).slice(0, 4);
  const [g, x] = rnd(top);
  return { sig: g, items: x.items };
}
/* the state of a day's plan: meals already eaten, meals still ahead (avail), and the ones the planner fills by itself (open:
   the meals you usually eat). v74: you can choose and lock any meal still ahead. */
function planCtx(d) {
  const t = todayIso(), T = dayTf(d), isToday = d === t, es = isToday ? entriesFor(d) : [];   // v99: a free day plans the bigger day
  const cands = planCandidates(), h = nowH();
  const done = isToday ? SLOTS.map(s => s[0]).filter(s => es.some(e => slotOf(e) === s)) : [];
  const end = dayTimes(d).last, past = s => isToday && h >= slotEnd(s, d);
  /* v102: a meal you planned and haven't logged stays in today's plan after its time ("late") until the latest meal time */
  const st = isToday ? planStore().plans?.[d] : null;
  const late = isToday && h < end ? SLOTS.map(s => s[0]).filter(s => !done.includes(s) && past(s) && (st?.items || []).some(x => x.slot === s) && !(st?.later || []).includes(s)) : [];
  const avail = SLOTS.map(s => s[0]).filter(s => !done.includes(s) && (!past(s) || late.includes(s)));
  const open = cands.slots.filter(s => avail.includes(s) && !late.includes(s));
  const base = { kcal: es.reduce((a, e) => a + e.kcal, 0), pro: es.reduce((a, e) => a + e.pro, 0) };
  return { d, isToday, T, es, cands, done, avail, open, late, base, closed: isToday && h >= end, light: isToday && h >= lightFrom(d) && h < end };
}
const planTk = T => `${T.calLo}|${T.calHi}|${T.protein}`;     // v74: the targets a plan was built for
/* builds (or rebuilds) a day's plan. Locked meals stay exactly as they are; everything else is planned around them. */
function makePlan(ctx, avoid, auto) {   // v124: auto = built by the app on its own (not something you did)
  const st = planStore(), recent = st.recent || [], old = st.plans?.[ctx.d];
  const later = (old?.later || []).filter(s => ctx.avail.includes(s));     // v90: meals left "not planned yet"
  const lateS = ctx.late || [];   // v102: late meals stay exactly as planned, like locked ones
  const locked = (old?.items || []).filter(x => (x.lock || lateS.includes(x.slot)) && ctx.avail.includes(x.slot) && !later.includes(x.slot)), lockedSlots = new Set(locked.map(x => x.slot));
  let base = locked.reduce((a, x) => { const v = planVal(x); return { kcal: a.kcal + v.kcal, pro: a.pro + v.pro }; }, { ...ctx.base });
  later.forEach(s => { const v = slotTypical(s); base = { kcal: base.kcal + v.kcal, pro: base.pro + v.pro }; });   // room kept for them
  const slots = ctx.open.filter(s => !lockedSlots.has(s) && !later.includes(s));
  let T = ctx.T, cands = ctx.cands, minPer = base.kcal >= ctx.T.calLo - 300 ? 0 : 1;
  if (ctx.light) {    // v90: close to your latest meal: keep what's left light, however much is left
    T = { calLo: Math.min(ctx.T.calLo, base.kcal + 150), calHi: Math.min(ctx.T.calHi, base.kcal + LIGHT_KCAL), protein: Math.min(ctx.T.protein, base.pro + LIGHT_PRO) };
    cands = { ...ctx.cands, list: ctx.cands.list.filter(c => c.at[1] && c.at[1].kcal <= LIGHT_KCAL) }; minPer = 1;
  }
  const r = slots.length ? buildPlan(cands, slots, base, T, recent, avoid, minPer) : null;
  const items = [...locked, ...(r ? r.items.map(x => ({ slot: x.slot, food: x.c.food, qty: x.c.at[x.s].q, unit: x.c.unit, oil: x.c.oil, idea: x.c.idea })) : [])];
  st.plans = Object.fromEntries(Object.entries(st.plans || {}).filter(([k]) => k >= shift(todayIso(), -1)));
  st.plans[ctx.d] = { items, sig: r?.sig || '', at: Date.now(), tk: planTk(ctx.T) };
  if (!auto || old?.u) st.plans[ctx.d].u = true;   // v124: touched by you (wins when two devices disagree)
  if (later.length) st.plans[ctx.d].later = later;
  if (ctx.light) st.plans[ctx.d].light = true;
  st.recent = [...items.filter(x => !x.lock && !lateS.includes(x.slot)).map(x => x.food.id), ...recent.filter(k => !items.some(x => x.food.id === k))].slice(0, 24);
  planSave(st); return st.plans[ctx.d];
}
function planEdit(d, fn) { const st = planStore(), p = st.plans?.[d]; if (!p) return null; fn(p); p.at = Date.now(); p.u = true; planSave(st); return p; }
const planVal = it => { const v = calc(it.food, it.qty, it.unit); return { kcal: v.kcal + (OIL[it.oil]?.k || 0), pro: v.pro, fib: v.fib }; };
function planReady() { const c = planCandidates(); return c.days >= 3 && c.list.filter(x => !x.idea).length >= 4; }
function renderPlanBtn() {
  const b = $('planBtn'); if (!b) return;
  b.hidden = day !== todayIso() || !planReady(); if (b.hidden) return;
  const p = planStore().plans?.[todayIso()], ctx = p ? planCtx(todayIso()) : null;
  const next = ctx && !ctx.closed ? SLOTS.map(s => s[0]).find(s => ctx.avail.includes(s) && p.items.some(x => x.slot === s)) : null;
  if (next) { const its = p.items.filter(x => x.slot === next), v = its.reduce((a, x) => { const y = planVal(x); return { kcal: a.kcal + y.kcal, pro: a.pro + y.pro }; }, { kcal: 0, pro: 0 });
    $('planSub').textContent = `Next: ${slotLabel(next)} · ${kc(v.kcal)} kcal · ${fmtG(v.pro)}g`; }
  else $('planSub').textContent = 'Meals from what you eat, to hit your targets';
}
const PL = { tab: 'today', rebuilt: false, peek: false };
function openPlan(tab) {
  PL.tab = tab || (nowH() >= dayTimes(todayIso()).last ? 'tomorrow' : 'today');
  openSheet('Plan my day', '<div id="plWrap"></div>');
  renderPlan();
  sheetBody.onkeydown = e => { const m = e.target.closest?.('[data-pmp]'); if (m && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.stopPropagation(); m.click(); } };   // v116
  sheetBody.onclick = e => {
    const mu = e.target.closest('[data-pmu]'), mp = e.target.closest('[data-pmp]'), pm = e.target.closest('[data-ppm]');      // v116: what's in a meal
    if (mu || mp || pm) { e.stopPropagation(); haptic(); const tb = PL.tab, past = !!e.target.closest('#plPast'), st = sheetBody.scrollTop;
      const back = () => { openPlan(tb); if (past) sheetBody.scrollTop = st; };   // v147: back to the same spot in today's plan
      if (pm) { const x = planStore().plans?.[todayIso()]?.items?.[+pm.dataset.ppm], pe = x && planMealEntry(x); if (pe) openMealInfo(pe, { planned: x.slot, back }); }   // v147: read-only, no Change ingredients
      else if (mu) openMealInfo(mu.dataset.pmu, { d: todayIso(), back });
      else { const d = planDay(), x = planStore().plans?.[d]?.items?.[+mp.dataset.pmp], pe = x && planMealEntry(x); if (pe) openMealInfo(pe, { planned: x.slot, back, pd: d, pi: +mp.dataset.pmp }); }
      return; }
    const t = e.target.closest('[data-pt]'), lg = e.target.closest('[data-pl]'), it = e.target.closest('[data-pi]');
    const ch = e.target.closest('[data-pc]'), lk = e.target.closest('[data-pk]'), rm = e.target.closest('[data-px]');
    const lt = e.target.closest('[data-plt]'), pa = e.target.closest('[data-pa]'), un = e.target.closest('[data-pu]');
    const dk = e.target.closest('[data-pdk]'), sk = e.target.closest('[data-psk]');
    if (dk) { const d = planDay(), k = dk.dataset.pdk; if (k === dayKind(d)) return; haptic();      // v102: work day / off day for this date
      setDayKind(d, k); if (d === todayIso() && !planCtx(d).closed) makePlan(planCtx(d)); alertsKick();
      renderPlan(); renderPlanBtn(); toast(`${planDayName(d)}: ${k === 'off' ? 'off day' : 'work day'}`); return; }
    if (sk) { haptic(); const s = sk.dataset.psk, d = todayIso(); let was;      // v102: not having that late meal after all
      planEdit(d, p => { was = p.items; p.items = p.items.filter(x => x.slot !== s); });
      makePlan(planCtx(d)); renderPlan(); renderPlanBtn();
      toast(`Skipped ${slotLabel(s).toLowerCase()}`, { label: 'Undo', fn: () => { planEdit(d, p => { p.items = was; }); renderPlanBtn(); if (SH.open && $('sheetTitle').textContent === 'Plan my day') renderPlan(); } }); return; }
    if (un) { haptic(); const d = todayIso(), r = unlogEntry(un.dataset.pu, d); if (!r) return;   // v95: logged by mistake? take it back out
      toast(`Removed from ${slotLabel(slotOf(r.gone)).toLowerCase()}`, { label: 'Undo', fn: () => { (S.log[d] ||= []).splice(r.i, 0, r.gone); touchDay(d); renderTotals(); renderRows(); if (SH.open && $('sheetTitle').textContent === 'Plan my day') renderPlan(); } }); return; }
    if (t && !t.disabled) { PL.tab = t.dataset.pt; haptic(); renderPlan(); return; }
    if (e.target.closest('#plDays')) { haptic(); openPlanDays('mix'); return; }   // v155
    if (e.target.closest('#plCopy')) { haptic(); openPlanDays('copy', planDay()); return; }
    if (e.target.closest('#plShuffle') || e.target.closest('#plRedo')) { haptic(); const d = planDay(); makePlan(planCtx(d), planStore().plans?.[d]?.sig); renderPlan(); replay($('plWrap'), 'fade-in'); return; }
    if (lg) { logPlanSlot(lg.dataset.pl); return; }
    if (lt) { haptic(); const s = lt.dataset.plt, d = planDay();      // v90: leave this meal for later, keep room for it
      if (!planStore().plans?.[d]) makePlan(planCtx(d));
      planEdit(d, p => { p.items = p.items.filter(x => x.slot !== s); p.later = [...new Set([...(p.later || []), s])]; });
      makePlan(planCtx(d)); renderPlan(); toast(`${slotLabel(s)} left open. Room is kept for it.`); return; }
    if (pa) { haptic(); const s = pa.dataset.pa, d = planDay();
      planEdit(d, p => { p.later = (p.later || []).filter(x => x !== s); if (!p.later.length) delete p.later; });
      makePlan(planCtx(d)); renderPlan(); toast(`${slotLabel(s)} planned`); return; }
    if (ch) { haptic(); openPlanPick(ch.dataset.pc); return; }
    if (lk) { haptic(); const s = lk.dataset.pk, d = planDay(); let on;
      planEdit(d, p => { const its = p.items.filter(x => x.slot === s); on = !its.every(x => x.lock); its.forEach(x => { x.lock = on; }); });
      renderPlan(); toast(on ? `${slotLabel(s)} locked. Shuffle won’t change it.` : `${slotLabel(s)} unlocked`); return; }
    if (rm) { haptic(); planRemove(planDay(), +rm.dataset.px); return; }
    if (it) { const d = planDay(), i = +it.dataset.pi, x = planStore().plans?.[d]?.items[i]; if (x) { haptic(); planItemEdit(d, i, x); } }   // v112: change it in the plan (Tomorrow too)
  };
}
/* v155 (Kan, 18-19 Dec 2026: "add the ability to not just plan your next day but a week, like plan your new week or a select set of
   days"): PL.tab is 'today', 'tomorrow' or, for the 5 days after that, the date itself (YYYY-MM-DD). A date that has become today (the app
   left open overnight) or has passed reads as today. Plans were already kept per date, so nothing about saved plans changes. */
const PLAN_AHEAD = 7;
const planDates = () => Array.from({ length: PLAN_AHEAD }, (_, i) => shift(todayIso(), i));
const planTabOf = d => { const n = daysBetween(todayIso(), d); return n <= 0 ? 'today' : n === 1 ? 'tomorrow' : d; };
function planDay() {
  const t = todayIso(), x = PL.tab;
  if (x === 'tomorrow') return shift(t, 1);
  if (!/^\d{4}-\d\d-\d\d$/.test(x || '') || x <= t) return t;
  return x > shift(t, PLAN_AHEAD - 1) ? shift(t, PLAN_AHEAD - 1) : x;
}
const planDayName = d => { const n = daysBetween(todayIso(), d); return n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : shortDate(d); };
/* what a day's plan comes to (today: what's logged plus what's planned for the meals not logged yet). null: no plan for that day */
function planDayTot(d) {
  const p = planStore().plans?.[d]; if (!p) return null;
  let es = [], done = [];
  if (d === todayIso()) { es = entriesFor(d); done = SLOTS.map(s => s[0]).filter(s => es.some(e => slotOf(e) === s)); }
  const its = (p.items || []).filter(x => !done.includes(x.slot));
  if (!its.length && !es.length) return null;
  return [...its.map(planVal), ...es].reduce((a, v) => ({ kcal: a.kcal + v.kcal, pro: a.pro + v.pro }), { kcal: 0, pro: 0 });
}
/* the 7 days as a row of cells: weekday, date, and what the plan comes to. Used for the day picker and in Plan days. */
function planStripHtml(id, cls, pressed, dis) {
  return `<div class="pl-strip${cls ? ' ' + cls : ''}" id="${id}" role="group" aria-label="Which day">` + planDates().map((d, i) => {
    const v = planDayTot(d), T = dayTf(d), ok = v && Math.round(v.kcal) >= T.calLo && Math.round(v.kcal) <= T.calHi;
    const name = planDayName(d), off = dis && dis(d);
    return `<button type="button" data-pt="${planTabOf(d)}" data-pd="${d}" aria-pressed="${pressed(d)}"${off ? ' disabled' : ''} class="${v ? 'has' : ''}${ok ? ' ok' : ''}" aria-label="${esc(i > 1 ? DAY_NAME(d) + ', ' + shortDate(d) : name + ', ' + shortDate(d))}${v ? `, ${kc(v.kcal)} kcal planned` : ', nothing planned yet'}">`
      + `<i>${i ? esc(DAY_SHORT(d)) : 'Today'}</i><b>${parseIso(d).getDate()}</b><em>${v ? kc(v.kcal) : '–'}</em></button>`;
  }).join('') + '</div>';
}
/* under the day picker: which day this is, Plan days, and the week's average once 2 or more days are planned */
function planWeekHtml(d) {
  const ds = planDates().filter(x => planDayTot(x)), tots = ds.map(planDayTot);
  let wk = '';
  if (ds.length >= 2) {
    const n = ds.length, k = tots.reduce((a, v) => a + v.kcal, 0) / n, p = tots.reduce((a, v) => a + v.pro, 0) / n;
    const Ts = ds.map(dayTf), lo = Ts.reduce((a, T) => a + T.calLo, 0) / n, hi = Ts.reduce((a, T) => a + T.calHi, 0) / n, pt = Ts.reduce((a, T) => a + T.protein, 0) / n;
    const good = Math.round(k) >= Math.round(lo) && Math.round(k) <= Math.round(hi) && Math.round(p) >= Math.round(pt);
    wk = `<p class="hint pl-wk" id="plWeek">${n} days planned · average <b>${kc(k)} kcal</b> and <b>${fmtG(p)}g protein</b> a day${good ? ' <span class="pl-wok">in range ✓</span>' : ''}</p>`;
  }
  const sub = daysBetween(todayIso(), d) <= 1 ? shortDate(d) : '';
  return `<div class="pl-dh"><span class="pl-dn" id="plDayH">${esc(planDayName(d))}${sub ? ` <small>${esc(sub)}</small>` : ''}</span><button type="button" class="pl-btn" id="plDays">${icon('i-plan')}Plan days</button></div>${wk}`;
}
/* Plan days: pick days, then Mix it up (a fresh plan for each, varied day to day) or Copy a day (the same meals on each, locked) */
const PD = { how: 'mix', src: null, sel: null };
function openPlanDays(how, src) {
  const t = todayIso(), dates = planDates(), closed = planCtx(t).closed;
  const hasItems = d => !!planStore().plans?.[d]?.items?.length;
  PD.how = how || 'mix'; PD.src = src && hasItems(src) ? src : dates.find(hasItems) || null;
  PD.sel = new Set(PD.how === 'mix' ? dates.filter(d => !(d === t && closed) && !planStore().plans?.[d]) : []);
  if (PD.how === 'mix' && !PD.sel.size) dates.slice(1).forEach(d => PD.sel.add(d));
  const was = PL.tab; openSheet('Plan days', '<div id="pdWrap"></div>');
  const draw = () => {
    const box = $('pdWrap'); if (!box) return;
    const cp = PD.how === 'copy', dis = d => (d === t && closed) || (cp && d === PD.src);
    [...PD.sel].forEach(d => { if (dis(d)) PD.sel.delete(d); });
    const srcs = dates.filter(hasItems), n = PD.sel.size, word = n === 1 ? 'day' : 'days';
    box.innerHTML = `<p class="hint">Pick the days, then how to fill them.</p>`
      + `<div class="ob-label">Days</div>` + planStripHtml('pdDays', 'pd-days', d => PD.sel.has(d), dis)
      + `<div class="pd-quick"><button type="button" class="linkbtn" id="pdAll">All days</button><button type="button" class="linkbtn" id="pdNone">None</button></div>`
      + `<div class="ob-label">How</div><div class="seg2" id="pdHow" role="group" aria-label="How to fill them"><button type="button" data-v="mix" aria-pressed="${!cp}">Mix it up</button><button type="button" data-v="copy" aria-pressed="${cp}">Copy a day</button></div>`
      + `<p class="hint" id="pdHowT">${cp ? 'Puts the same meals on each day you pick, in place of what’s planned there. They’re locked, so Shuffle leaves them alone. Handy for meal prep.'
        : 'Builds a different plan for each day from what you eat, changing things up from one day to the next. Meals you’ve locked stay as they are.'}</p>`
      + (cp ? `<div class="ob-label">Copy from</div>` + (srcs.length ? `<div class="chips wrap" id="pdSrc">${srcs.map(d => `<button type="button" class="chip" data-ps="${d}" aria-pressed="${d === PD.src}">${esc(planDayName(d))}</button>`).join('')}</div>`
        : '<p class="hint" id="pdNoSrc">No day has a plan to copy yet. Plan one first, or use Mix it up.</p>') : '')
      + `<button class="btn" id="pdGo" type="button"${!n || (cp && !PD.src) ? ' disabled' : ''}>${!n ? 'Pick at least one day' : cp ? `Copy to ${n} ${word}` : `Plan ${n} ${word}`}</button>`
      + `<button class="btn ghost" id="pdBack" type="button">Back to Plan my day</button>`;
  };
  draw();
  sheetBody.onclick = e => {
    const c = e.target.closest('#pdDays [data-pd]'), hw = e.target.closest('#pdHow [data-v]'), sc = e.target.closest('[data-ps]');
    if (c && !c.disabled) { const d = c.dataset.pd; haptic(); PD.sel.has(d) ? PD.sel.delete(d) : PD.sel.add(d); draw(); return; }
    if (hw && hw.dataset.v !== PD.how) { haptic(); PD.how = hw.dataset.v; if (PD.how === 'copy') PD.sel.clear(); draw(); return; }
    if (sc) { haptic(); PD.src = sc.dataset.ps; draw(); return; }
    if (e.target.closest('#pdAll')) { haptic(); dates.forEach(d => PD.sel.add(d)); draw(); return; }
    if (e.target.closest('#pdNone')) { haptic(); PD.sel.clear(); draw(); return; }
    if (e.target.closest('#pdBack')) { openPlan(PL.tab); return; }
    const go = e.target.closest('#pdGo'); if (!go || go.disabled) return;
    haptic(); go.disabled = true; go.textContent = 'Planning…';
    setTimeout(() => safe(() => {
      const ds = dates.filter(d => PD.sel.has(d)), r = PD.how === 'copy' ? planDaysCopy(PD.src, ds) : planDaysMix(ds);
      if (!r.n) { openPlan(PL.tab); toast('Nothing to plan on those days'); return; }
      openPlan(planTabOf(r.first)); renderPlanBtn();
      const of = (k => k === 0 ? 'today’s plan' : k === 1 ? 'tomorrow’s plan' : `${DAY_NAME(PD.src)}’s plan`)(daysBetween(todayIso(), PD.src));
      toast(PD.how === 'copy' ? `Copied ${of} to ${r.n} ${r.n === 1 ? 'day' : 'days'}` : `Planned ${r.n} ${r.n === 1 ? 'day' : 'days'}`,
        { label: 'Undo', fn: () => planDaysUndo(r.before, was) });
    }), 30);
  };
}
const planSnap = ds => Object.fromEntries(ds.map(d => [d, planStore().plans?.[d] ? JSON.parse(JSON.stringify(planStore().plans[d])) : null]));
function planDaysUndo(before, tab) {   // back to the day you were on, so the panel doesn't build a new plan for a day that had none
  const st = planStore(); st.plans ||= {};
  Object.entries(before).forEach(([d, p]) => { if (p) st.plans[d] = { ...p, at: Date.now(), u: true }; else delete st.plans[d]; });
  planSave(st); renderPlanBtn(); if (SH.open && $('sheetTitle').textContent === 'Plan my day') { PL.tab = tab; renderPlan(); }
}
/* a fresh plan for each day, in order. Each one goes into the recent list, so the next day leans away from the same foods. */
function planDaysMix(ds) {
  const before = planSnap(ds); let n = 0, first = null;
  ds.forEach(d => { const ctx = planCtx(d); if (ctx.closed) return; makePlan(ctx, planStore().plans?.[d]?.sig); n++; first ||= d; });
  return { n, first, before };
}
/* the same meals on each day (only the meals still ahead today), locked; meals left for later stay left for later */
function planDaysCopy(src, ds) {
  const sp = planStore().plans?.[src]; if (!sp?.items?.length) return { n: 0 };
  const before = planSnap(ds); let n = 0, first = null;
  ds.filter(d => d !== src).forEach(d => {
    const ctx = planCtx(d); if (ctx.closed) return;
    const items = sp.items.filter(x => ctx.avail.includes(x.slot)).map(x => ({ ...JSON.parse(JSON.stringify(x)), lock: true }));
    const later = (sp.later || []).filter(s => ctx.avail.includes(s) && !items.some(x => x.slot === s));
    if (!items.length) return;
    const st = planStore(); st.plans ||= {};
    st.plans[d] = { items, sig: 'copy:' + src, at: Date.now(), tk: planTk(ctx.T), u: true };
    if (later.length) st.plans[d].later = later;
    if (ctx.light) st.plans[d].light = true;
    planSave(st); n++; first ||= d;
  });
  return { n, first, before };
}
/* v74: choose what goes in a meal: your saved meals, your usual foods, home ideas, or any food through search.
   The choice is locked in, and the meals that aren't locked are re-planned around it. */
/* v112 (Kan, 9 Nov: "I'd like to be able to remove or edit items suggested to me ... in plan my day"): every planned food has an ×,
   and tapping a food changes it in the plan (Today and Tomorrow). Taking one out or changing one locks what's left of that meal, so
   Shuffle leaves it alone, and the other meals are re-planned around it. Taking out a meal's last food leaves it to decide later
   (room is kept). Each has Undo, which puts the whole plan back exactly as it was. */
function planUndo(d, prev, prevLater) {
  planEdit(d, p => { p.items = prev; if (prevLater) p.later = prevLater; else delete p.later; });
  renderPlanBtn(); if (SH.open && $('sheetTitle').textContent === 'Plan my day') renderPlan();
}
function planRemove(d, i) {
  const ctx = planCtx(d); let gone = null, prev, prevLater, emptied = false;
  planEdit(d, p => { gone = p.items[i]; if (!gone) return; prev = p.items.map(x => ({ ...x })); prevLater = p.later ? [...p.later] : null;
    p.items.splice(i, 1); const rest = p.items.filter(x => x.slot === gone.slot);
    if (!gone.lock) safe(() => pnoNote(gone, rest, gone.slot));   // v131: a suggestion you took out teaches the planner
    rest.forEach(x => { x.lock = true; });
    if (!rest.length && !ctx.late.includes(gone.slot)) { emptied = true; p.later = [...new Set([...(p.later || []), gone.slot])]; } });   // the last food: decide later
  if (!gone) return;
  makePlan(planCtx(d)); renderPlan(); renderPlanBtn();
  const lab = slotLabel(gone.slot);
  toast(emptied ? `${lab}: decide later` : `Taken out of ${lab.toLowerCase()}`, { label: 'Undo', fn: () => planUndo(d, prev, prevLater) });
}
function planItemEdit(d, i, x) {
  const lab = slotLabel(x.slot), back = () => { if (!SH.open || $('sheetTitle').textContent !== 'Plan my day') openPlan(PL.tab); else renderPlan(); };
  const logNow = d === todayIso() && day === todayIso();
  pick = { label: `Update ${lab.toLowerCase()}`, oil: true, adj: true, onDone: (f, q, u, v, oil) => {
      const same = f.id === x.food.id && q === x.qty && u === x.unit && (oil || null) === (x.oil || null);
      if (same) { back(); return; }   // nothing changed: nothing locked
      let prev, prevLater;
      planEdit(d, p => { prev = p.items.map(y => ({ ...y })); prevLater = p.later ? [...p.later] : null; const y = p.items[i]; if (!y) return;
        p.items[i] = { ...y, food: f, qty: q, unit: u, oil: oil || null, idea: f.source === 'idea' }; p.items.forEach(z => { if (z.slot === x.slot) z.lock = true; }); });
      makePlan(planCtx(d)); back(); renderPlanBtn();
      toast(`${lab} updated, locked`, { label: 'Undo', fn: () => planUndo(d, prev, prevLater) });
    },
    alt: logNow ? { label: 'Log just this now', fn: (f, q, u, v, oil, detail) => {     // logs only this food, as tapping a planned food used to
      const e = addEntry(f.name, v.kcal, v.pro, detail, { food: f, qty: q, unit: u, fib: v.fib, oil }, x.slot), nd = day;
      back(); toast(`Added ${kc(v.kcal)} kcal · ${fmtG(v.pro)}g protein`, { label: 'Undo', fn: () => unlogEntry(e.id, nd) });
    } } : null };
  openAmount(x.food, { qty: x.qty, unit: x.unit, oil: x.oil }, { slot: x.slot, back: { label: 'Back to Plan my day', fn: () => { pick = null; openPlan(PL.tab); } } });
}
/* v127: one-time grouped meals from the last 2 weeks (newest first, one per name, none that's also a saved meal) */
function groupedLately() {
  const t = todayIso(), out = [], names = new Set(S.meals.map(m => m.name.toLowerCase()));
  for (let i = 0; i <= 14 && out.length < 6; i++) [...entriesFor(shift(t, -i))].reverse().forEach(e => { const f = e.food;
    if (out.length < 6 && f?.one && f.grp && !f.adj && !names.has(f.name.toLowerCase())) { names.add(f.name.toLowerCase()); out.push(f); } });
  return out;
}
function openPlanPick(s) {
  const d = planDay(), label = slotLabel(s).toLowerCase(), c = planCandidates();
  const meals = S.meals.map(mealFood), grouped = groupedLately(), own = c.list.filter(x => !x.idea && x.food.source !== 'meal').sort((a, b) => (b.slots.includes(s) - a.slots.includes(s)) || b.freq - a.freq);
  const ideas = c.list.filter(x => x.idea).sort((a, b) => b.slots.includes(s) - a.slots.includes(s));
  const PK = [];
  const row = (f, qty, unit, sub) => { PK.push({ f, qty, unit }); const v = calc(f, qty, unit); return `<button class="item" data-pk2="${PK.length - 1}"><span class="nm">${esc(f.name)}<small>${esc(sub)}</small>${avBadge(f)}</span><span class="meta">${kc(v.kcal)} kcal${pcfHtml(v.pro, entryMac({ food: f, qty, unit, kcal: v.kcal }))}</span></button>`; };
  openSheet(`Add to ${label}`, `<p class="hint">It’s added to your ${label}, and ${label} is locked so Shuffle leaves it alone. The rest of the day is re-planned around it.</p>
    ${meals.length ? `<h3>Your meals</h3><div class="list">${meals.map(f => row(f, 1, 'serving', '1 serving')).join('')}</div>` : ''}
    ${grouped.length ? `<h3>Grouped lately</h3><div class="list" id="plGrouped">${grouped.map(f => row(f, 1, 'serving', `1 serving · ${f.grp} foods`)).join('')}</div>` : ''}
    ${own.length ? `<h3>Your usual foods</h3><div class="list">${own.map(x => row(x.food, x.qty, x.unit, `${fmtQty(x.qty)} ${unitWord(x.food, x.unit, x.qty)}`)).join('')}</div>` : ''}
    ${ideas.length ? `<h3>Home ideas</h3><div class="list">${ideas.map(x => row(x.food, 1, 'serving', ideaWhat(x.food))).join('')}</div>` : ''}
    <button class="btn ghost" id="plSearch">Search all foods</button>
    <button class="btn ghost" id="plBack">Back to the plan</button>`);
  const put = (f, q, u) => {
    const st = planStore(); if (!st.plans?.[d]) makePlan(planCtx(d));
    let prev, prevLater;   // v112: always added (to swap a food, take it out with its ×); the meal is locked
    planEdit(d, p => { prev = p.items.map(x => ({ ...x })); prevLater = p.later ? [...p.later] : null;
      p.items.forEach(x => { if (x.slot === s) x.lock = true; }); p.items.push({ slot: s, food: f, qty: q, unit: u, oil: null, idea: f.source === 'idea', lock: true });
      if (p.later) { p.later = p.later.filter(x => x !== s); if (!p.later.length) delete p.later; } });
    makePlan(planCtx(d)); openPlan(PL.tab); renderPlanBtn();
    toast(`Added to ${label}, locked`, { label: 'Undo', fn: () => planUndo(d, prev, prevLater) });
  };
  const mk = () => ({ label: `Add to ${label}`, title: `Add to ${label}`, adj: true, onDone: (f, q, u) => put(f, q, u) });
  pick = mk();
  sheetBody.onclick = e => {
    const b = e.target.closest('[data-pk2]');
    if (b) { const x = PK[+b.dataset.pk2]; pick = mk(); openAmount(x.f, { qty: x.qty, unit: x.unit }, { back: { label: `Back to Add to ${label}`, fn: () => openPlanPick(s) } }); return; }
    if (e.target.closest('#plSearch')) { pick = mk(); openSearch(); return; }
    if (e.target.closest('#plBack')) { pick = null; openPlan(PL.tab); }
  };
}
/* v132 (Kan, 30 Nov, 8:03 pm: "I need the meal plan to not completely vanish or maybe add an option to view after"): once the day
   closes, today's plan folds into "See today's plan" under the note. Read-only: each meal that was planned (or logged), what was
   planned in it, and whether it was logged, with the plan's total next to what you ate. Open/closed is kept in memory (PL.peek). */
function planPastHtml(d, p) {
  const es = entriesFor(d), its = p?.items || [];
  const slots = SLOTS.filter(([s]) => its.some(x => x.slot === s) || (its.length && es.some(e => slotOf(e) === s)));
  if (!its.length || !slots.length) return '';
  const sumOf = list => list.reduce((a, v) => ({ kcal: a.kcal + v.kcal, pro: a.pro + v.pro }), { kcal: 0, pro: 0 });
  const plan = sumOf(its.map(planVal)), ate = sumOf(es);
  /* v147 (Kan, 13 Dec, 9 pm: "after the kitchen closes I should be able to see the ingredients of the meals too"): a built meal here gets
     the same ⓘ as the live plan: a logged one opens what was logged (data-pmu), a planned one the saved meal at the planned amount (data-ppm) */
  const info = (n, attr) => attr ? `<button class="mi-b" type="button" ${attr} aria-label="What's in ${esc(n)}">${icon('i-info')}</button>` : '';
  const row = (n, sub, k, g, attr) => `<div class="item"><span class="nm">${esc(n)}${info(n, attr)}<small>${esc(sub)}</small></span><span class="meta">${kc(k)} kcal · ${fmtG(g)}g</span></div>`;
  const groups = slots.map(([s, label]) => {
    const g = its.filter(x => x.slot === s), le = es.filter(e => slotOf(e) === s), lv = sumOf(le), pv = sumOf(g.map(planVal));
    const tag = le.length ? `<span class="mg-t pl-ok">Logged ✓ · ${kc(lv.kcal)} kcal · ${fmtG(lv.pro)}g</span>` : `<span class="mg-t">Not logged · ${kc(pv.kcal)} kcal</span>`;
    const rows = g.length ? g.map(x => { const v = planVal(x), pe = planMealEntry(x); return row(x.food.name, `${fmtQty(x.qty)} ${unitWord(x.food, x.unit, x.qty)}${x.oil ? ` · ${OIL[x.oil].d}` : ''}`, v.kcal, v.pro, pe && entryIngs(pe) ? `data-ppm="${its.indexOf(x)}"` : ''); }).join('')
      : le.map(e => row(e.name, e.detail || '', e.kcal, e.pro, hasIngs(e.food) && entryIngs(e) ? `data-pmu="${esc(e.id)}"` : '')).join('');
    return `<div class="pl-pslot" data-slot="${s}"><div class="mg-h"><span>${label}</span>${tag}</div>${g.length || !le.length ? '' : '<p class="hint pl-pnote">Not in the plan; what you logged:</p>'}<div class="list">${rows}</div></div>`;
  }).join('');
  return `<details class="pl-past" id="plPast"${PL.peek ? ' open' : ''}><summary>See today’s plan</summary><div class="pl-pbody"><p class="hint" id="plPastSum">Planned <b>${kc(plan.kcal)} kcal · ${fmtG(plan.pro)}g</b>. You ate <b>${kc(ate.kcal)} kcal · ${fmtG(ate.pro)}g</b>.</p>${groups}</div></details>`;
}
/* =================== v146: PLAN MY DAY RINGS, CARBS AND FAT ===================
   Kan, 12 Dec 2026 (his Plan my day screenshot: two tiles, 1,972 kcal planned and 199g protein planned): "Plan my day should also show
   carbs and or fat but mostly carbs and maybe have them all in ring format?" He agreed to: the two tiles become rings like Today's
   (calories and protein against the day's targets), a slim carbs and fat row under them (against your ranges when You → Carbs and fat
   is on), and each meal's carbs in its header. Carbs and fat only add up when the foods with carb data make up most of the plan
   (MAC_COVER, like More nutrients). Worked out when shown, nothing stored. */
const planItemMac = x => entryMac({ food: x.food, qty: x.qty, unit: x.unit, kcal: planVal(x).kcal, oil: x.oil });
function planRingsHtml(tot, T, pw, later) {
  const k = Math.round(tot.kcal), p = Math.round(tot.pro), hi = T.calHi, lo = T.calLo, tl = 1.2;
  const lt = later.length ? ` for ${later.length > 1 ? 'the rest' : slotLabel(later[0]).toLowerCase()}` : '';   // room kept for a meal left for later, not a shortfall
  const over = k > hi, kSay = k < lo ? (lt ? `${kc(lo - k)}+ left${lt}` : `${kc(lo - k)} under range`) : over ? `${kc(k - hi)} over range` : 'in range ✓';
  const pSay = p >= T.protein ? 'target hit ✓' : lt ? `${T.protein - p}g left${lt}` : `${T.protein - p}g short`;
  const arc = (f, cls, extra = '') => `<circle cx="60" cy="60" r="52" class="${cls}" style="stroke-dasharray:${RING_C};stroke-dashoffset:${(RING_C * (1 - Math.max(0, Math.min(1, f)))).toFixed(1)}"${extra}/>`;
  const ring = (cls, f, tick, num, lab, say, ok, aria) => `<div class="pl-ring ${cls}" role="img" aria-label="${aria}"><span class="pl-rw"><svg viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="52" class="track"/>${arc(f, 'fill')}${tick}</svg>`
    + `<span class="pl-rc"><span class="num">${num}</span><small>${lab}</small></span></span><span class="pl-rs${ok ? ' ok' : ''}">${say}</span></div>`;
  const tick = `<circle cx="60" cy="60" r="52" class="tick" style="stroke-dasharray:${tl} ${RING_C};stroke-dashoffset:${(-(RING_C * lo / hi) + tl / 2).toFixed(1)}"/>`;
  return `<div class="pl-rings" id="plSum">${ring('pl-rk' + (over ? ' over' : ''), k / hi, tick, kc(tot.kcal), 'kcal' + pw, kSay, k >= lo && !over, `${kc(tot.kcal)} kcal${pw}, ${kSay}. Target ${kc(lo)} to ${kc(hi)}`)}`
    + `${ring('pl-rp', p / T.protein, '', fmtG(tot.pro) + 'g', 'protein' + pw, pSay, p >= T.protein, `${fmtG(tot.pro)}g protein${pw}, ${pSay}. Target ${T.protein}g`)}</div>`;
}
/* the plan's carbs and fat: what's logged today plus what's planned (meals left for later aren't known yet) */
function planMacs(ctx, items) {
  let carb = 0, fat = 0, known = 0, total = 0, knownK = 0, totK = 0;
  const add = (m, k) => { total++; totK += k || 0; if (m) { carb += m.carb; fat += m.fat; known++; knownK += k || 0; } };
  if (ctx.isToday) ctx.es.forEach(e => add(entryMac(e), e.kcal));
  items.forEach(x => add(planItemMac(x), planVal(x).kcal));
  return { carb, fat, known, total, enough: known > 0 && knownK >= MAC_COVER * totK };
}
function planMacHtml(ctx, items, later) {
  const m = planMacs(ctx, items); if (!m.total) return '';
  const lt = later.length ? `<span class="pl-ml">Not counting ${later.map(x => slotLabel(x).toLowerCase()).join(' and ')}</span>` : '';
  if (!m.enough) return `<div class="pl-mac" id="plMac"><div class="pl-mr"><span><b class="pcf-c">Carbs</b> –</span><span><b class="pcf-f">Fat</b> –</span></div><span class="pl-ml" id="plMacN">Not enough carb data in this plan to add up.</span></div>`;
  const ge = m.known < m.total ? '≥' : '', mt = mtCfg();
  const bar = (k, v, r) => mtBarHtml(k, v, r, !!ge).replace(`id="mt-${k}"`, `id="plMt-${k}"`);
  return `<div class="pl-mac" id="plMac"><div class="pl-mr"><span><b class="pcf-c">Carbs</b> <span id="plCarb">${ge}${Math.round(m.carb)}g</span></span><span><b class="pcf-f">Fat</b> <span id="plFat">${ge}${Math.round(m.fat)}g</span></span></div>`
    + (mt ? `<div class="pl-mb">${bar('c', m.carb, mt.c)}</div><div class="pl-mb">${bar('f', m.fat, mt.f)}</div>` : '') + lt + '</div>';
}
/* a meal's carbs in its header ("603 kcal · 65g P · 36g C"), when every food in it has carb data and it fits on one line */
function planHdC(g) {
  const ms = g.map(planItemMac); if (!ms.length || ms.some(m => !m)) return '';
  return `<span class="pl-hc"> <b class="pcf-p">P</b> · ${Math.round(ms.reduce((a, m) => a + m.carb, 0))}g <b class="pcf-c">C</b></span>`;
}
function planHdFit() {
  document.querySelectorAll('#plWrap .pl-hc').forEach(c => { const h = c.closest('.mg-h'); c.hidden = true; const h0 = h.getBoundingClientRect().height;
    c.hidden = false; if (h.getBoundingClientRect().height > h0 + 2 || h.scrollWidth > h.clientWidth + 1) c.hidden = true; });
}
addEventListener('resize', () => { if ($('plWrap')) safe(planHdFit); });
function renderPlan() {
  const box = $('plWrap'); if (!box) return;
  const d = planDay(), ctx = planCtx(d), T = ctx.T;
  let p = planStore().plans?.[d], rebuilt = false;
  if (!p && !ctx.closed) p = makePlan(ctx, null, true);
  else if (p && !ctx.closed && p.tk !== planTk(T)) { p = makePlan(ctx, null, true); rebuilt = true; }   // v74: targets changed since it was built
  else if (p && !ctx.closed && !!p.light !== ctx.light && ctx.isToday) { p = makePlan(ctx, null, true); rebuilt = 'light'; }   // v90: it got late (or your meal times changed)
  const later = (p?.later || []).filter(s => ctx.avail.includes(s));
  const items = (p?.items || []).map((x, i) => ({ ...x, i })).filter(x => ctx.avail.includes(x.slot));
  const tot = items.reduce((a, x) => { const v = planVal(x); return { kcal: a.kcal + v.kcal, pro: a.pro + v.pro }; }, { ...ctx.base });
  const tabs = planStripHtml('plTabs', '', x => x === d) + planWeekHtml(d)   // v155: 7 days (was Today / Tomorrow)
    + (offOn() ? (k => `<div class="pl-day" id="plDay"><div class="seg2 st" id="plKind" role="group" aria-label="Work day or off day"><button type="button" data-pdk="work" aria-pressed="${k === 'work'}">Work day</button><button type="button" data-pdk="off" aria-pressed="${k === 'off'}">Off day</button></div><p class="hint" id="plDayT">${esc(dayTimesTxt(d))}</p></div>`)(dayKind(d)) : '');   // v102
  if (ctx.closed) {
    box.innerHTML = tabs + `<p class="hint" id="plClosed">It's after ${esc(hourText(dayTimes(d).last))}, your latest meal time, so today's plan is done. Tomorrow's plan is ready when you are.</p>` + planPastHtml(d, p);
    const pp = $('plPast'); if (pp) pp.addEventListener('toggle', () => { PL.peek = pp.open; });
    return;
  }
  const inR = Math.round(tot.kcal) >= T.calLo && Math.round(tot.kcal) <= T.calHi, proOk = Math.round(tot.pro) >= T.protein;
  const anyLock = items.some(x => x.lock);
  /* v90: room kept for meals left for later, shared by their usual sizes (and kept light when it's late) */
  const room = {}, typ = later.map(s => slotTypical(s)), tk = typ.reduce((a, v) => a + v.kcal, 0) || 1, tp = typ.reduce((a, v) => a + v.pro, 0) || 1;
  later.forEach((s, i) => { let k = Math.max(0, ((T.calLo + T.calHi) / 2 - tot.kcal) * typ[i].kcal / tk), hi = Math.max(0, (T.calHi - tot.kcal) * typ[i].kcal / tk);
    if (ctx.light) { k = Math.min(k, LIGHT_KCAL); hi = Math.min(hi, LIGHT_KCAL); }
    room[s] = { kcal: k, hi, pro: Math.max(0, (T.protein - tot.pro) * typ[i].pro / tp) }; });
  const roomK = Object.values(room).reduce((a, v) => a + v.kcal, 0);
  const names = list => list.map(x => slotLabel(x).toLowerCase()).join(' and ');
  let note;
  if (ctx.isToday && ctx.base.kcal >= T.calHi) note = `<p class="gwarn" id="plNote">You're at the top of your range for today. One day like this is fine; the weekly trend decides.</p>`;
  else if (!items.length && !later.length && ctx.isToday) note = `<p class="hint" id="plNote">${ctx.open.length ? 'You’re set for today: nothing more is needed to hit your targets.' : 'No meals left to plan for today.'}</p>`;
  else if (ctx.light) {
    const left = T.calLo - tot.kcal - roomK, what = items.some(x => x.slot === 'dinner') || later.includes('dinner') ? 'dinner' : 'what’s left';
    note = `<p class="hint" id="plNote"><span id="plLight">It’s close to your latest meal time (${esc(hourText(dayTimes(d).last))}), so ${what} is kept light, up to ${LIGHT_KCAL} kcal with protein first, to help you sleep.</span>${left >= 50 ? ` The other ${kc(left)} kcal ${mode() === 'gain' ? 'are short today; add them earlier tomorrow.' : 'stay in your weekly budget.'}` : ''}</p>`;
  } else if (later.length) {
    note = Math.round(tot.kcal) > T.calHi
      ? `<p class="gwarn" id="plNote">Your planned meals already come to ${kc(tot.kcal)} kcal, so there’s no room left for ${names(later)}. Shuffle, or take something out.</p>`
      : `<p class="hint" id="plNote">${rebuilt === true ? 'Re-planned for your new targets. ' : ''}The rest is planned around ${names(later)}, from what you’ve logged in the last 4 weeks. Log ${later.length > 1 ? 'them' : 'it'} as usual when you know what ${later.length > 1 ? 'they are' : 'it is'}.</p>`;
  } else if (!inR || !proOk) {
    const why = !inR ? `comes to ${kc(tot.kcal)} kcal` : `reaches ${fmtG(tot.pro)}g protein`;
    note = ctx.isToday && ctx.done.length && p?.at < Math.max(...ctx.es.map(e => e.at || 0))
      ? `<p class="gwarn" id="plNote">With what you've logged, this plan now ${why}. Re-plan the rest to get back on target.</p><button class="btn" id="plRedo">Re-plan the rest</button>`
      : `<p class="hint" id="plNote">${proOk ? '' : `The most protein ${anyLock ? 'this plan can reach with your locked meals' : 'your foods reach in this range'} is about ${fmtG(tot.pro)}g. A shake or egg whites would close the gap. `}${inR ? '' : `This is as close to ${kc(T.calLo)}–${kc(T.calHi)} kcal as ${anyLock ? 'your locked meals leave room for' : 'your foods allow'}.`}</p>`;
  } else note = `<p class="hint" id="plNote">${rebuilt === true ? 'Re-planned for your new targets. ' : ''}Built from the meals and foods you've logged in the last 4 weeks, at your usual amounts.</p>`;
  const pw = later.length ? ' planned' : '';
  const sum = planRingsHtml(tot, T, pw, later) + planMacHtml(ctx, items, later);
  const tgt = `<p class="hint pl-target" id="plTarget">${T.pbDay ? `<b id="plPb">Paying back ${kc(T.pbDay.eff)} kcal.</b> ` : ''}${T.fday ? `<b id="plFree">✦ Free day${T.fday.extra > 0 ? '' : ', no limit'}.</b> ` : ''}${T.fday && !(T.fday.extra > 0) ? 'Planned on your usual range; add what you like. Targets' : 'Your targets'}: ${kc(T.calLo)}–${kc(T.calHi)} kcal and ${T.protein}g protein${ctx.isToday && ctx.done.length ? ', counting what you’ve logged' : ''}${later.length ? `, with room kept for ${names(later)}` : ''}.</p>`;
  const groups = SLOTS.map(([s, label]) => {
    if (ctx.done.includes(s)) { const g = ctx.es.filter(e => slotOf(e) === s), k = g.reduce((a, e) => a + e.kcal, 0), pr = g.reduce((a, e) => a + e.pro, 0);
      const lr = g.map(e => `<div class="meal-row"><div class="item"><span class="nm">${esc(e.name)}${hasIngs(e.food) && entryIngs(e) ? `<button class="mi-b" type="button" data-pmu="${esc(e.id)}" aria-label="What's in ${esc(e.name)}">${icon('i-info')}</button>` : ''}<small>${esc(e.detail || '')}</small></span><span class="meta">${kc(e.kcal)} kcal${entryPcf(e)}</span></div><button class="x" data-pu="${esc(e.id)}" aria-label="Take ${esc(e.name)} back out">${icon('i-x')}</button></div>`).join('');   // v95
      return `<div class="pl-slot pl-done" data-slot="${s}"><div class="mg-h"><span>${label}</span><span class="mg-t">Logged ✓ · ${kc(k)} kcal · ${fmtG(pr)}g</span></div><div class="list pl-logged">${lr}</div></div>`; }
    if (!ctx.avail.includes(s)) return '';
    if (later.includes(s)) { const r = room[s], lab = label.toLowerCase();
      const pOk = r.pro >= 5, pg = Math.round(r.pro);
      const txt = r.kcal >= 50 ? `Room for about <b>${kc(r.kcal)} kcal</b>${pOk ? ` and <b>${pg}g protein</b>` : ''}${r.hi - r.kcal >= 50 ? ` (up to ${kc(r.hi)} kcal keeps you in range)` : ''}.${pOk ? '' : ' The rest of the plan already covers your protein.'}${ctx.light ? ' Keep it light, it’s getting late.' : ''} Log whatever you have.` : `Your other meals already fill your range, so keep ${lab} light.`;
      return `<div class="pl-slot pl-later" data-slot="${s}"><div class="mg-h"><span>${label}<i class="pl-tag">Not planned yet</i></span><span class="mg-t">${r.kcal >= 50 ? `~${kc(r.kcal)} kcal${pOk ? ` · ${pg}g` : ''}` : ''}</span></div><p class="hint pl-room" id="plRoom-${s}">${txt}</p>`
        + `<div class="pl-btns"><button type="button" class="pl-btn" data-pc="${s}">${icon('i-plus')}Add food</button><button type="button" class="pl-btn" data-pa="${s}">${icon('i-plan')}Plan it for me</button></div></div>`; }
    const g = items.filter(x => x.slot === s);
    if (!g.length) return `<div class="pl-slot pl-empty" data-slot="${s}"><div class="mg-h"><span>${label}</span><button type="button" class="pl-btn" data-pc="${s}">${icon('i-plus')}Add food</button></div></div>`;
    const isLate = ctx.late.includes(s);   // v102
    const lock = !isLate && g.every(x => x.lock), v = g.reduce((a, x) => { const y = planVal(x); return { kcal: a.kcal + y.kcal, pro: a.pro + y.pro }; }, { kcal: 0, pro: 0 });
    const rows = g.map(x => { const y = planVal(x), amt = `${fmtQty(x.qty)} ${unitWord(x.food, x.unit, x.qty)}${x.oil ? ` · ${OIL[x.oil].d}` : ''}`;
      const btn = `<button class="item" data-pi="${x.i}" aria-label="${esc(x.food.name)}, ${esc(amt)}. Tap to change it"><span class="nm">${esc(x.food.name)}${(pe => pe && entryIngs(pe) ? `<span class="mi-b" role="button" tabindex="0" data-pmp="${x.i}" aria-label="What's in ${esc(x.food.name)}">${icon('i-info')}</span>` : '')(planMealEntry(x))}${x.idea ? '<i class="pl-tag">Idea</i>' : ''}<small>${esc(amt)}</small>${avBadge(x.food)}</span><span class="meta">${kc(y.kcal)} kcal${pcfHtml(y.pro, entryMac({ food: x.food, qty: x.qty, unit: x.unit, kcal: y.kcal, oil: x.oil }))}</span></button>`;
      return `<div class="meal-row">${btn}<button class="x" data-px="${x.i}" aria-label="Take ${esc(x.food.name)} out">${icon('i-x')}</button></div>`; }).join('');   // v112: every food, suggested or chosen
    if (isLate) return `<div class="pl-slot pl-late" data-slot="${s}"><div class="mg-h"><span>${label}<i class="pl-tag">Late</i></span><span class="mg-t">${kc(v.kcal)} kcal · ${fmtG(v.pro)}g${planHdC(g)}</span></div><p class="hint pl-room" id="plLate-${s}">Past your usual ${label.toLowerCase()} time, so it stays as planned. Still having it? Log it when you do. If not, skip it and the rest is re-planned.</p><div class="list">${rows}</div>`
      + `<button class="btn ghost pl-log" data-pl="${s}">Log ${label.toLowerCase()} · ${kc(v.kcal)} kcal</button><div class="pl-acts"><button class="linkbtn" data-psk="${s}">Skip ${label.toLowerCase()}</button></div></div>`;
    const lk = `<button type="button" class="pl-lk" data-pk="${s}" aria-pressed="${lock}" aria-label="${lock ? `${label} is locked: Shuffle leaves it alone. Tap to unlock` : `Lock ${label.toLowerCase()} so Shuffle leaves it alone`}">${icon(lock ? 'i-lock' : 'i-unlock')}${lock ? 'Locked' : 'Lock'}</button>`;   // v112: the lock is a switch in the header
    return `<div class="pl-slot${lock ? ' pl-locked' : ''}" data-slot="${s}"><div class="mg-h"><span class="pl-hl"><span>${label}</span>${lk}</span><span class="mg-t">${kc(v.kcal)} kcal · ${fmtG(v.pro)}g${planHdC(g)}</span></div><div class="list">${rows}</div>`
      + (ctx.isToday ? `<button class="btn ghost pl-log" data-pl="${s}">Log ${label.toLowerCase()} · ${kc(v.kcal)} kcal</button>` : '')
      + `<div class="pl-btns"><button type="button" class="pl-btn" data-pc="${s}">${icon('i-plus')}Add food</button><button type="button" class="pl-btn" data-plt="${s}">${icon('i-clock')}Decide later</button></div></div>`;
  }).join('');
  box.innerHTML = tabs + sum + tgt + note + groups
    + (ctx.open.some(s => !later.includes(s)) && !(ctx.isToday && ctx.base.kcal >= T.calHi) ? `<button class="btn ghost" id="plShuffle">Shuffle${anyLock ? ' the unlocked meals' : ': another plan'}</button>` : '')
    + (items.length ? `<button type="button" class="linkbtn pl-copy" id="plCopy">Copy ${ctx.isToday ? 'today’s' : daysBetween(todayIso(), d) === 1 ? 'tomorrow’s' : 'this'} plan to other days</button>` : '')   // v155
    + `<p class="hint" id="plHint">${ctx.isToday ? '' : daysBetween(todayIso(), d) === 1 ? 'Tomorrow this plan opens on Today, so you can log each meal as you eat it. ' : `On ${DAY_NAME(d)} this plan opens on Today, so you can log each meal as you eat it. `}Tap a food to change it, or its × to take it out. A meal you change is locked, so Shuffle leaves it alone.</p>`;   // v112
  planHdFit();
}
function logPlanSlot(s) {
  const p = planStore().plans?.[todayIso()]; if (!p || day !== todayIso()) return;
  const its = p.items.filter(x => x.slot === s); if (!its.length) return;
  const now = Date.now(), ids = [];
  its.forEach((x, i) => { const f = freshFood(x.food), v = planVal({ ...x, food: f });
    const e = { id: uid(), name: f.name, kcal: r1(v.kcal), pro: r1(v.pro), detail: `${fmtQty(x.qty)} ${unitWord(f, x.unit, x.qty)}${x.oil ? ` · ${OIL[x.oil].d}` : ''}`, at: now + i, slot: s, food: f, qty: x.qty, unit: x.unit };
    setFib(e, v.fib); if (x.oil) e.oil = x.oil; snapMealEntry(e); (S.log[todayIso()] ||= []).push(e); ids.push(e.id); pushRecent(f, x.qty, x.unit); });
  const st = planStore(); if (st.plans?.[todayIso()]) { st.plans[todayIso()].at = now + its.length; st.plans[todayIso()].u = true; planSave(st); }   // logged from the plan: still on plan
  touchDay(todayIso()); touchMeta(); renderTotals(); renderRows(); haptic(); renderPlan();
  const k = its.reduce((a, x) => a + planVal(x).kcal, 0);
  toast(`Logged ${slotLabel(s).toLowerCase()} · ${kc(k)} kcal`, { label: 'Undo', fn: () => {
    S.log[todayIso()] = entriesFor(todayIso()).filter(e => !ids.includes(e.id)); if (!S.log[todayIso()].length) delete S.log[todayIso()];
    touchDay(todayIso()); renderTotals(); renderRows(); if (SH.open && $('sheetTitle').textContent === 'Plan my day') renderPlan(); } });
}
$('planBtn').onclick = () => { haptic(); openPlan(); };

/* Weekly check-in: last full week (Monday to Sunday) */
function lastWeek() {
  const T = S.targets, ws = shift(weekStart(todayIso()), -7), we = shift(ws, 6);
  const days = Array.from({ length: 7 }, (_, i) => { const d = shift(ws, i), tt = dayTotals(d); return tt && { ...tt, d, T: dayT(d) }; }).filter(Boolean);   // v99: each day's own targets
  const fi = freeOfWeek(ws), fd = fi && days.find(x => x.d === fi.d);
  const arr = weightsArr(), wNow = avgBetween(arr, ws, we), wPrev = avgBetween(arr, shift(ws, -7), shift(ws, -1));
  return { ws, we, n: days.length, avgK: days.length ? days.reduce((s, x) => s + x.kcal, 0) / days.length : null,
    avgP: days.length ? days.reduce((s, x) => s + x.pro, 0) / days.length : null,
    inRange: days.filter(x => kcalIn(x.kcal, x.T)).length, proHit: days.filter(x => proHit(x.pro, x.T)).length,
    onTarget: days.filter(x => kcalOnTarget(x.kcal, x.T)).length, low: mode() === 'lose' ? days.filter(x => kcalLow(x.kcal, x.T)).length : 0, lowAt: [...new Set(days.filter(x => kcalLow(x.kcal, x.T)).map(x => x.T.calLo - LOW_GAP))],   // v109: pay-back days have a lower floor   // v76
    free: fi && { ...fi, kcal: fd ? fd.kcal : null, ok: fd ? !kcalOver(fd.kcal, fd.T) : null },   // v99
    wChange: wNow != null && wPrev != null ? wNow - wPrev : null };
}
/* v153 (Kan, 16 Dec): the check-in and Your real burn showed two buttons setting the same range one card apart. When the burn card
   (drawn just before this in renderTrends) already offers that exact range, the check-in points to it instead. */
function dupBurn(sug) { const b = $('useBurn'); return !!(b && !$('burnCard').hidden && b.textContent.trim() === `Use ${kc(sug.lo)}–${kc(sug.hi)} as my target`); }
function renderCheckin() {
  const box = $('ciBody'); if (!box) return;
  const w = lastWeek(), T = S.targets, m = mode();
  $('ciWhen').textContent = rangeTxt(w.ws, w.we);
  try { localStorage.setItem('cutlog.checkin', w.ws); } catch (e) {}      // seen, so the Today banner goes away
  $('ciBanner').hidden = true;
  if (!w.n) { box.innerHTML = '<p class="empty">Log food on a few days this week. Every Monday, your check-in sums up the week before.</p>'; return; }
  const wc = w.wChange, wTxt = wc == null ? '–' : (wc > 0 ? '+' : wc < 0 ? '−' : '') + fW(Math.abs(wc));
  const cut = m === 'lose', good = cut ? w.onTarget : w.inRange, goodTxt = cut ? 'on target' : 'in your calorie range';   // v76
  let verdict;
  if (w.n < 4) verdict = `Only ${w.n} day${w.n > 1 ? 's' : ''} logged, so take this week's numbers with a pinch of salt. Aim for at least 5.`;
  else if (wc == null) verdict = `${good} of ${w.n} logged days ${goodTxt}. Weigh in a few mornings a week to see how your weight responded.`;
  else {
    const moving = m === 'lose' ? wc < -0.2 : m === 'gain' ? wc > 0.1 : Math.abs(wc) <= 0.5;
    const move = m === 'maintain' ? 'your weight held steady' : `${m === 'lose' ? 'down' : 'up'} ${fW(Math.abs(wc))} ${wU()} on the weekly average`;
    verdict = moving ? `Good week: ${move}, with ${good} of ${w.n} days ${goodTxt}.`
      : `Your weekly average ${wc > 0.05 ? 'went up' : wc < -0.05 ? 'went down' : 'held steady'} (${wTxt} ${wU()}). One week can be noise from water and salt. If it repeats next week, adjust.`;
  }
  const sug0 = goalSuggestion(m), sug = sug0 && sug0.src === 'burn' ? { ...sug0, ...burnStep(sug0.lo, sug0.hi, T) } : sug0;   // v79: one step at a time
  let adj;
  if (sug && sug.src === 'burn' && (Math.abs(sug.lo - T.calLo) >= 100 || Math.abs(sug.hi - T.calHi) >= 100))
    adj = `<div class="ci-adj"><p class="hint">Your real burn now suggests <b>${kc(sug0.lo)}–${kc(sug0.hi)} kcal</b> for ${MODES[m]}. You're set to ${kc(T.calLo)}–${kc(T.calHi)}.${sug.capped ? (sug.rest < STEP_NEAR ? ` Going ${sug.lo > T.calLo ? 'up' : 'down'} ${BURN_STEP} kcal gets you within ${sug.rest} kcal of it, which is close enough.` : ` That's a big change, so ${sug.lo > T.calLo ? 'go up' : 'come down'} ${BURN_STEP} kcal first and check again next week.`) : ''}</p>${pbClash(sug.lo > T.calLo) ? `<p class="hint pb-clash" id="ciPb">${esc(pbClash(true).txt)}</p>` : ''}
      ${dupBurn(sug) ? `<p class="hint" id="ciBurnHint">Tap <b>Use ${kc(sug.lo)}–${kc(sug.hi)} as my target</b> in the Your real burn card.</p>` : `<button class="btn ghost" id="ciUse">Update my targets to ${kc(sug.lo)}–${kc(sug.hi)}</button>`}</div>`;
  else if (sug && sug.src === 'burn') adj = '<p class="hint">Your targets still match your real burn. Nothing to change.</p>';
  else adj = '<p class="hint">After about 4 weeks of logging and weighing in, your check-in can suggest target changes from your real burn.</p>';
  box.innerHTML = `<div class="ci-grid">
      <div><span class="v">${kc(w.avgK)}</span><span class="k">avg kcal</span></div>
      <div><span class="v">${Math.round(w.avgP)}g</span><span class="k">avg protein</span></div>
      <div><span class="v">${wTxt}</span><span class="k">avg (${wU()}) vs week before</span></div>
      <div><span class="v">${good}/${w.n}</span><span class="k">${cut ? 'days on target' : 'days in range'}</span></div>
      <div><span class="v">${w.proHit}/${w.n}</span><span class="k">protein days</span></div>
      <div><span class="v">${w.n}/7</span><span class="k">days logged</span></div>
    </div>
    <p class="ci-verdict">${esc(verdict)}</p>${w.n >= RC_MIN ? '<button class="linkbtn" id="ciShare" type="button">Share your week as a recap</button>' : ''}${w.free && w.free.kcal != null ? `<p class="hint" id="ciFree">${esc(DAY_NAME(w.free.d))} was your free day: ${kc(w.free.kcal)} kcal${w.free.ok ? ', counted as on plan' : `, over its ${kc(baseT(w.free.d).calHi + w.free.extra)} limit`}.${pbAbout(w.free.d) ? ` ${esc(pbAbout(w.free.d).ci)}` : w.free.cut ? ` The other days were ${kc(w.free.cut)} kcal less to pay for it.` : ''}</p>` : ''}${w.low ? `<p class="hint" id="ciLow">${w.low === 1 ? '1 day was' : `${w.low} days were`} ${w.lowAt && w.lowAt.length > 1 ? `more than ${LOW_GAP} kcal under their range` : `under ${kc(w.lowAt && w.lowAt.length ? w.lowAt[0] : T.calLo - LOW_GAP)} kcal`}. Now and then is fine; eating that little often can cost muscle and energy.</p>` : ''}${adj}`;
  if ($('ciShare')) $('ciShare').onclick = () => { haptic(); openRecap('week'); };   // v98
  if ($('ciUse')) $('ciUse').onclick = () => {
    const old = { ...S.targets };
    S.targets = noEase({ ...S.targets, calLo: sug.lo, calHi: sug.hi, adjWk: weekStart(todayIso()) }); touchMeta(); renderAll(); renderTrends(); haptic();
    toast('Targets updated', { label: 'Undo', fn: () => { S.targets = old; touchMeta(); renderAll(); if (tab === 'trends') renderTrends(); } });
  };
}
function renderCiBanner() {
  const b = $('ciBanner'), t = todayIso(), w = lastWeek();
  let seen = null; try { seen = localStorage.getItem('cutlog.checkin'); } catch (e) {}
  const show = day === t && w.n >= 3 && seen !== w.ws && daysBetween(weekStart(t), t) <= 2;   // Monday to Wednesday
  b.hidden = !show; if (show) $('ciBannerS').textContent = `${rangeTxt(w.ws, w.we)} · ${w.n} days logged`;
}
$('ciBanner').onclick = () => { haptic(); showTab('trends'); requestAnimationFrame(() => $('ciCard').scrollIntoView({ behavior: REDUCED ? 'auto' : 'smooth', block: 'start' })); };

/* ===================== v120: GOAL REACHED, WHAT'S NEXT ===================== */
/* Kan (16 Nov): "when I get to 198, will the app ask if I want to keep cutting, maintain or bulk, and suggest new targets for the
   weight I choose?" Once the 7-day average reaches the goal (Cutting or Building, started on the other side of it), Today shows a
   "What's next?" banner. Its panel offers the three ways on, with the range each would suggest (from the real burn, the same as
   You → Goal). Picking one opens You → Goal with that mode chosen and the suggestion filled in; nothing changes until Save (and the
   v118 confirm). Not now hides it for that goal on this phone (localStorage cutlog.next). */
function goalAt() {
  const T = S.targets, m = mode(), s = startW(), now = trendNow();
  if (!T.goal || (m !== 'lose' && m !== 'gain') || s == null || now == null) return false;
  const dir = m === 'lose' ? -1 : 1;
  return (T.goal - s) * dir > 0 && (now - T.goal) * dir >= -1e-9;
}
const nextKey = () => `${mode()}-${S.targets.goal}`;
function renderNextBanner() {
  const b = $('nextBanner'); if (!b) return;
  let seen = null; try { seen = localStorage.getItem('cutlog.next'); } catch (e) {}
  const show = day === todayIso() && goalAt() && seen !== nextKey();
  b.hidden = !show; if (show) $('nextBannerT').textContent = `You reached ${fWs(S.targets.goal)} ${wU()}. What’s next?`;
}
function openNext() {
  const T = S.targets, m = mode(), u = wU(), g = `${fWs(T.goal)} ${u}`, now = trendNow(), e = estimateBurn();
  const opt = (k, title, txt) => { const sg = goalSuggestion(k);
    return `<button type="button" class="ob-card nx-opt" data-nx="${k}"><strong>${title}</strong><span>${txt}</span>${sg ? `<span class="nx-r">About <b>${kc(sg.lo)}–${kc(sg.hi)}</b> kcal a day</span>` : ''}</button>`; };
  const cut = opt('lose', m === 'lose' ? 'Keep cutting' : 'Cut', 'Pick a lower goal weight and keep going. You’ll see when you’d get there.');
  const keep = opt('maintain', 'Maintain', `Hold around ${g}. Calories go up to about what you burn.`);
  const build = opt('gain', m === 'gain' ? 'Keep building' : 'Build', 'A slow, lean gain. Pick a higher goal weight.');
  openSheet('What’s next?', `<p class="nx-lead">Your 7-day average is <b>${fW(now)} ${u}</b>, so you’ve reached your goal of ${g}. Well done. What would you like to do now?</p>
    <div class="ob-cards nx-opts" id="nxOpts">${m === 'lose' ? cut + keep + build : build + keep + cut}</div>
    <p class="hint" id="nxSrc">${e.ready ? `Ranges come from your real burn of about ${kc(r50(e.burn))} kcal a day. You can check and change everything before it’s saved.`
      : 'Your real burn isn’t ready yet, so You → Goal can work out an estimate. You can check everything before it’s saved.'}</p>
    <button type="button" class="btn ghost" id="nxLater">Not now</button>`);
  $('nxOpts').onclick = ev => { const b = ev.target.closest('[data-nx]'); if (!b) return; haptic(); nextPick(b.dataset.nx); };
  $('nxLater').onclick = () => { try { localStorage.setItem('cutlog.next', nextKey()); } catch (e2) {} closeSheet(); renderTotals(); toast('It’s in You → Goal any time'); };
}
function nextPick(k) {
  const m = mode(), now = trendNow();
  closeSheet(); showTab('you'); openGoalEdit(true);
  $('pMode').dataset.pending = k;
  [...$('pMode').children].forEach(c => c.setAttribute('aria-pressed', c.dataset.v === k));
  $('pModeHint').textContent = MODE_HINT[k];
  if (k !== 'maintain' && k !== m && now != null) $('tStart').value = fW(now);   // a new direction starts from where you are now
  renderGoalSuggest(); if ($('gsUse')) $('gsUse').click();
  requestAnimationFrame(() => { $('goalForm').scrollIntoView({ block: 'start', behavior: REDUCED ? 'auto' : 'smooth' });
    if (k !== 'maintain') { $('tGoal').focus({ preventScroll: true }); $('tGoal').select(); } });
}
$('nextBanner').onclick = () => { haptic(); openNext(); };

/* ===================== v98: RECAP CARDS ===================== */
/* Kan (6 Nov): a Spotify-style recap of a week, a month or a year to share in Messages, WhatsApp or Instagram. He chose both a
   single image and swipeable slides, a switch between actual weights and change only, three vivid palettes picked when sharing,
   colours that drift slowly in the app and a still frame when shared, tinted (not plain white) text, and no web address on the
   cards. The card's words and numbers are drawn on a canvas (1080 x 1920, an Instagram story), the same drawing for the preview
   and the shared picture; behind the preview the palette's colour blobs drift in CSS, and the shared picture gets the same blobs
   drawn still. Shared through the iPhone share sheet (navigator.share with files); without it the picture is downloaded.
   Only finished days count. Nothing is stored in saved data: the palette picks and the weights switch are kept on this phone
   (localStorage cutlog.recap), and which recap banner was seen in cutlog.recapSeen. */
const RC_W = 1080, RC_H = 1920, RC_MIN = 3;
const RC_PAL = {
  aurora: { name: 'Aurora', base: '#140F3D', blobs: [['#7B4DFF', .18, .18], ['#2F7BFF', .88, .28], ['#15C6A4', .25, .82], ['#FF4FA3', .92, .92]], num: ['#D2C4FF', '#8EEBFF'], ink: '#EFEAFF', soft: '#D6CCFF' },
  lagoon: { name: 'Lagoon', base: '#061F33', blobs: [['#0FB5C9', .2, .15], ['#2C6BFF', .85, .35], ['#19D18B', .25, .85], ['#7A5CFF', .9, .92]], num: ['#A6F7E2', '#A9CBFF'], ink: '#E6FCF7', soft: '#C2F1EA' },
  sunset: { name: 'Sunset', base: '#2A0E2E', blobs: [['#FF6A3D', .15, .2], ['#FF3E8A', .85, .3], ['#8A4DFF', .3, .85], ['#FFB23F', .9, .9]], num: ['#FFD9A0', '#FFB3D4'], ink: '#FFF0E6', soft: '#FFD9C8' },
};
const RC_DEF = { week: 'lagoon', month: 'aurora', year: 'sunset' };
const rcPrefs = () => { try { return JSON.parse(localStorage.getItem('cutlog.recap')) || {}; } catch (e) { return {}; } };
const rcSavePrefs = p => { try { localStorage.setItem('cutlog.recap', JSON.stringify(p)); } catch (e) {} };
const RC = { kind: 'month', m: null, files: null, tok: 0 };
/* the three recaps on offer now: last full week, a month (last month unless one is asked for), and the year (from December this
   year so far, in January last year) */
function recapPeriods(m) {
  const t = todayIso(), ws = shift(weekStart(t), -7), lm = m || addMonth(ym(t), -1), md = monthDays(lm), y = +t.slice(0, 4), mo = +t.slice(5, 7);
  const yr = mo === 12 ? y : mo === 1 ? y - 1 : null;
  return {
    week: { kind: 'week', from: ws, to: shift(ws, 6), tab: 'Week', head: 'My week', sub: rangeTxt(ws, shift(ws, 6)) },
    month: { kind: 'month', m: lm, from: md[0], to: md[md.length - 1], tab: parseIso(lm + '-01').toLocaleDateString(undefined, { month: 'long' }), head: `My ${parseIso(lm + '-01').toLocaleDateString(undefined, { month: 'long' })}`, sub: monthName(lm) },
    year: yr ? { kind: 'year', from: `${yr}-01-01`, to: `${yr}-12-31`, tab: String(yr), head: `My ${yr}`, sub: String(yr) } : { kind: 'year', none: true, tab: 'Year · Dec', head: '', sub: '' },
  };
}
function recapStats(p) {
  if (!p || p.none) return null;
  const t = todayIso(), T = S.targets, first = [firstLogDay(), weightsArr()[0]?.date].filter(Boolean).sort()[0];
  if (!first) return { n: 0 };
  const from = p.from > first ? p.from : first, ds = [];
  for (let d = from; d <= p.to && d < t; d = shift(d, 1)) ds.push(d);
  const logged = ds.filter(d => dayTotals(d)), n = logged.length;
  const tot = logged.map(d => ({ d, ...dayTotals(d) }));
  const avg = k => n ? tot.reduce((a, x) => a + x[k], 0) / n : 0;
  const best = tot.reduce((a, x) => !a || x.pro > a.pro ? x : a, null);
  let run = 0, streak = 0; ds.forEach(d => { run = dayTotals(d) ? run + 1 : 0; streak = Math.max(streak, run); });
  const last = mealTimes().last;
  const early = logged.filter(d => { const es = S.log[d].filter(e => e.at && iso(new Date(e.at)) === d); if (!es.length) return false;
    const x = new Date(Math.max(...es.map(e => e.at))); return x.getHours() + x.getMinutes() / 60 < last; }).length;
  const cnt = new Map();
  logged.forEach(d => S.log[d].forEach(e => { if (e.detail === 'quick add') return; const k = e.food?.id || e.name, c = cnt.get(k) || { name: e.food?.name || e.name, n: 0 }; c.n++; cnt.set(k, c); }));
  const top = [...cnt.values()].sort((a, b) => b.n - a.n).slice(0, 2);
  const arr = weightsArr(), win = arr.filter(w => w.date >= from && w.date <= p.to && w.date < t);
  let w = null;
  if (win.length >= 2 && daysBetween(win[0].date, win[win.length - 1].date) >= 3) {
    const tr = trendPts(win, arr), w0 = tr[0].lb, w1 = tr[tr.length - 1].lb, days = daysBetween(win[0].date, win[win.length - 1].date);
    w = { w0, w1, ch: w1 - w0, days, rate: (w1 - w0) / days * 7, pts: win, trend: tr, d0: win[0].date, d1: win[win.length - 1].date };
  }
  const good = mode() === 'lose' ? tot.filter(x => kcalOnTarget(x.kcal, dayT(x.d))).length : tot.filter(x => kcalIn(x.kcal, dayT(x.d))).length;   // v99
  return { p, n, total: ds.length, kcal: avg('kcal'), pro: avg('pro'), proDays: tot.filter(x => proHit(x.pro, baseT(x.d))).length, best, streak, early, top, w, good,
    days: tot, from, to: ds[ds.length - 1] || from, protein: T.protein, calLo: T.calLo, calHi: T.calHi };
}
/* ---- drawing ---- */
const RCF = { d: '"Barlow Condensed", "Arial Narrow", system-ui, sans-serif', b: 'Barlow, system-ui, -apple-system, sans-serif' };
function rcBg(ctx, pal) {
  ctx.fillStyle = pal.base; ctx.fillRect(0, 0, RC_W, RC_H);
  pal.blobs.forEach(([c, x, y]) => { const g = ctx.createRadialGradient(x * RC_W, y * RC_H, 0, x * RC_W, y * RC_H, RC_W * 0.78);
    g.addColorStop(0, c); g.addColorStop(1, c + '00'); ctx.fillStyle = g; ctx.fillRect(0, 0, RC_W, RC_H); });
  rcScrim(ctx);
}
function rcScrim(ctx) {
  const s = ctx.createLinearGradient(0, 0, 0, RC_H);
  s.addColorStop(0, 'rgba(6,7,24,.22)'); s.addColorStop(.55, 'rgba(6,7,24,.38)'); s.addColorStop(1, 'rgba(6,7,24,.62)');
  ctx.fillStyle = s; ctx.fillRect(0, 0, RC_W, RC_H);
}
/* every piece of text goes through here: it is drawn tinted (never plain white) and listed, so the card can be read aloud */
function rcText(ctx, txt, x, y, o) {
  txt = String(txt); ctx.font = `${o.w || 700} ${o.size}px ${o.f === 'b' ? RCF.b : RCF.d}`; ctx.textAlign = o.align || 'left'; ctx.textBaseline = 'alphabetic';
  if ('letterSpacing' in ctx) ctx.letterSpacing = o.ls ? `${o.ls}px` : '0px';
  let t = txt;
  if (o.max && ctx.measureText(t).width > o.max) {      // shrink to fit first (down to 60%), only then shorten with …
    const sz = Math.max(o.size * 0.6, o.size * o.max / ctx.measureText(t).width); ctx.font = `${o.w || 700} ${sz}px ${o.f === 'b' ? RCF.b : RCF.d}`;
    while (t.length > 1 && ctx.measureText(t).width > o.max) t = t.slice(0, -2) + '…';
  }
  if (o.grad) { const wd = ctx.measureText(t).width, x0 = o.align === 'center' ? x - wd / 2 : o.align === 'right' ? x - wd : x;
    const g = ctx.createLinearGradient(x0, y - o.size, x0 + wd, y); g.addColorStop(0, o.grad[0]); g.addColorStop(1, o.grad[1]); ctx.fillStyle = g; }
  else ctx.fillStyle = o.c;
  ctx.fillText(t, x, y); (ctx._rc ||= []).push({ t, fill: o.grad ? 'grad' : o.c });
  return ctx.measureText(t).width;
}
function rcWrap(ctx, txt, x, y, o, lines = 2) {        // up to two lines, the last one shortened with …
  ctx.font = `${o.w || 700} ${o.size}px ${o.f === 'b' ? RCF.b : RCF.d}`;
  const words = String(txt).split(/\s+/), out = []; let cur = '';
  words.forEach(wd => { const t = cur ? cur + ' ' + wd : wd; if (ctx.measureText(t).width > o.max && cur) { out.push(cur); cur = wd; } else cur = t; });
  if (cur) out.push(cur);
  const keep = out.slice(0, lines); if (out.length > lines) keep[lines - 1] = out.slice(lines - 1).join(' ');
  keep.forEach((l, i) => rcText(ctx, l, x, y + i * o.lh, o)); return keep.length;
}
function rcBox(ctx, x, y, w, h, r = 42) {
  ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x, y, w, h, r) : ctx.rect(x, y, w, h);
  ctx.fillStyle = 'rgba(8,10,32,.34)'; ctx.fill(); ctx.strokeStyle = 'rgba(255,255,255,.16)'; ctx.lineWidth = 3; ctx.stroke();
}
function rcTile(ctx, pal, x, y, w, v, k) { rcBox(ctx, x, y, w, 186); rcText(ctx, v, x + 42, y + 100, { size: 102, w: 800, grad: pal.num, max: w - 70 }); rcText(ctx, k, x + 42, y + 160, { size: 39, w: 500, f: 'b', c: pal.soft, max: w - 70 }); }
function rcLogo(ctx, pal) {
  ctx.lineWidth = 12; ctx.strokeStyle = 'rgba(255,255,255,.25)'; ctx.beginPath(); ctx.arc(105, 105, 27, 0, Math.PI * 2); ctx.stroke();
  ctx.strokeStyle = pal.num[0]; ctx.lineCap = 'round'; ctx.beginPath(); ctx.arc(105, 105, 27, -Math.PI / 2, Math.PI * 1.15); ctx.stroke(); ctx.lineCap = 'butt';
  rcText(ctx, 'Cut Log', 150, 123, { size: 51, c: pal.ink });
}
function rcFoot(ctx, pal) { rcText(ctx, 'Tracked with Cut Log', RC_W / 2, RC_H - 72, { size: 42, c: pal.soft, align: 'center', ls: 3 }); }
function rcDots(ctx, i) { const w = (RC_W - 144 - 24) / 3; for (let k = 0; k < 3; k++) { ctx.fillStyle = k === i ? 'rgba(255,255,255,.95)' : k < i ? 'rgba(255,255,255,.6)' : 'rgba(255,255,255,.25)'; ctx.fillRect(72 + k * (w + 12), 66, w, 9); } }
const rcW = (lb, o) => `${(lb < 0 ? '−' : lb > 0 ? '+' : '') + fW(Math.abs(lb))} ${wU()}`;
function rcWeightLine(st, show) {
  const w = st.w; if (!w) return '';
  return show ? `${fW(w.w0)} → ${fW(w.w1)} ${wU()}` : `over ${w.days} days on my trend`;
}
function rcBig(st) {        // the headline number: the weight change when there is one, else protein days
  if (st.w && Math.abs(st.w.ch) >= 0.05) return { k: 'Weight, on my 7-day trend', v: rcW(st.w.ch) };
  if (st.w) return { k: 'Weight, on my 7-day trend', v: `±0 ${wU()}` };
  return { k: `Protein target hit`, v: `${st.proDays} day${st.proDays === 1 ? '' : 's'}` };
}
function rcDrawOne(ctx, st, pal, o) {
  rcLogo(ctx, pal); rcText(ctx, st.p.head.toUpperCase(), RC_W - 72, 123, { size: 39, c: pal.soft, align: 'right', ls: 5, max: 520 });
  const big = rcBig(st);
  rcText(ctx, big.k.toUpperCase(), 72, 290, { size: 39, c: pal.soft, ls: 5 });
  rcText(ctx, big.v, 66, 540, { size: 276, w: 800, grad: pal.num, max: RC_W - 140 });
  if (st.w) rcText(ctx, rcWeightLine(st, o.weights), 72, 618, { size: 48, w: o.weights ? 600 : 500, f: 'b', c: o.weights ? pal.ink : pal.soft, max: RC_W - 144 });
  const tw = (RC_W - 144 - 30) / 2, y0 = 690;
  rcTile(ctx, pal, 72, y0, tw, st.w ? String(st.proDays) : `${kc(st.pro)} g`, st.w ? `days I hit ${st.protein} g protein` : 'protein a day on average');
  rcTile(ctx, pal, 102 + tw, y0, tw, st.best ? `${Math.round(st.best.pro)} g` : '–', 'best protein day');
  rcTile(ctx, pal, 72, y0 + 216, tw, `${st.n}/${st.total}`, 'days logged');
  rcTile(ctx, pal, 102 + tw, y0 + 216, tw, kc(st.kcal), 'kcal a day on average');
  rcTile(ctx, pal, 72, y0 + 432, tw, String(st.streak), 'days in a row logged');
  rcTile(ctx, pal, 102 + tw, y0 + 432, tw, String(st.early), `nights done by ${hourText(mealTimes().last).replace(':00', '').toLowerCase()}`);
  if (st.top[0]) { const y = 1370; rcBox(ctx, 72, y, RC_W - 144, 340);
    rcText(ctx, 'MY TOP FOOD', 114, y + 78, { size: 39, c: pal.soft, ls: 5 });
    const nl = rcWrap(ctx, st.top[0].name, 114, y + 158, { size: 72, c: pal.ink, max: RC_W - 228, lh: 76 });
    rcText(ctx, `logged ${st.top[0].n} time${st.top[0].n === 1 ? '' : 's'}`, 114, y + 158 + nl * 76 - 8, { size: 39, w: 500, f: 'b', c: pal.soft }); }
  rcFoot(ctx, pal);
}
function rcChart(ctx, pal, st, y, h) {          // daily weigh-ins (thin) and the 7-day trend (thick)
  const w = st.w, d0 = parseIso(st.from), span = Math.max(1, daysBetween(st.from, st.to));
  const all = [...w.pts.map(p => p.lb), ...w.trend.map(p => p.lb)], lo = Math.min(...all), hi = Math.max(...all), r = Math.max(hi - lo, 0.5);
  const X = d => 72 + daysBetween(st.from, d) / span * (RC_W - 144), Y = lb => y + 20 + (hi - lb) / r * (h - 40);
  ctx.strokeStyle = 'rgba(255,255,255,.14)'; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(72, y + h); ctx.lineTo(RC_W - 72, y + h); ctx.stroke();
  const line = (pts, wdt, col) => { ctx.lineWidth = wdt; ctx.strokeStyle = col; ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(X(p.date), Y(p.lb)) : ctx.moveTo(X(p.date), Y(p.lb))); ctx.stroke(); };
  line(w.pts, 6, 'rgba(255,255,255,.32)');
  const g = ctx.createLinearGradient(72, 0, RC_W - 72, 0); g.addColorStop(0, pal.num[0]); g.addColorStop(1, pal.num[1]); line(w.trend, 14, g);
  const lp = w.trend[w.trend.length - 1]; ctx.fillStyle = pal.num[1]; ctx.beginPath(); ctx.arc(X(lp.date), Y(lp.lb), 18, 0, Math.PI * 2); ctx.fill(); ctx.lineCap = 'butt';
  const f = { month: 'short', day: 'numeric' };
  rcText(ctx, parseIso(st.from).toLocaleDateString(undefined, f), 72, y + h + 60, { size: 39, w: 500, f: 'b', c: pal.soft });
  rcText(ctx, parseIso(st.to).toLocaleDateString(undefined, f), RC_W - 72, y + h + 60, { size: 39, w: 500, f: 'b', c: pal.soft, align: 'right' });
}
function rcBars(ctx, pal, vals, line, y, h, okFn) {
  const n = vals.length, gap = n > 60 ? 2 : n > 20 ? 6 : 15, bw = Math.max(2, (RC_W - 144 - gap * (n - 1)) / n), top = Math.max(line * 1.25, ...vals), lo = 0;
  const Y = v => y + h - (v - lo) / (top - lo) * h;
  vals.forEach((v, i) => { ctx.fillStyle = okFn(v) ? 'rgba(255,255,255,.95)' : 'rgba(255,255,255,.38)'; const yy = Y(v); ctx.beginPath(); ctx.roundRect ? ctx.roundRect(72 + i * (bw + gap), yy, bw, y + h - yy, [Math.min(12, bw / 2), Math.min(12, bw / 2), 0, 0]) : ctx.rect(72 + i * (bw + gap), yy, bw, y + h - yy); ctx.fill(); });
  ctx.setLineDash([18, 14]); ctx.strokeStyle = pal.num[0]; ctx.lineWidth = 5; ctx.beginPath(); ctx.moveTo(72, Y(line)); ctx.lineTo(RC_W - 72, Y(line)); ctx.stroke(); ctx.setLineDash([]);
}
/* every day of the stretch as a dot: filled when logged (a brighter ring when the protein target was hit too) */
function rcDays(ctx, pal, st, y) {
  const ds = []; for (let d = st.from; d <= st.to; d = shift(d, 1)) ds.push(d);
  const n = ds.length, cols = n <= 10 ? n : n <= 35 ? 8 : n <= 100 ? 14 : 26, rows = Math.ceil(n / cols), gw = RC_W - 228;
  const boxH = Math.min(560, 210 + rows * Math.min(gw / cols, 120));          // the box fits its dots
  rcBox(ctx, 72, y, RC_W - 144, boxH); rcText(ctx, 'EVERY DAY I LOGGED', 114, y + 78, { size: 39, c: pal.soft, ls: 5 });
  const gh = boxH - 210, cell = Math.min(gw / cols, gh / rows), r = cell * 0.36, x0 = 114 + (gw - cell * cols) / 2, y0 = y + 120;
  const byD = new Map(st.days.map(x => [x.d, x]));
  ds.forEach((d, i) => { const cx = x0 + (i % cols + 0.5) * cell, cy = y0 + (Math.floor(i / cols) + 0.5) * cell, t = byD.get(d);
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
    if (t) { const g = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r); g.addColorStop(0, pal.num[0]); g.addColorStop(1, pal.num[1]); ctx.fillStyle = g; ctx.fill();
      if (proHit(t.pro)) { ctx.lineWidth = Math.max(3, r * 0.22); ctx.strokeStyle = pal.ink; ctx.beginPath(); ctx.arc(cx, cy, r + ctx.lineWidth * 1.4, 0, Math.PI * 2); ctx.stroke(); } }
    else { ctx.lineWidth = Math.max(2, r * 0.16); ctx.strokeStyle = 'rgba(255,255,255,.35)'; ctx.stroke(); } });
  rcText(ctx, `${st.n} of ${n} days logged · ringed: protein target hit`, 114, y + boxH - 34, { size: 36, w: 500, f: 'b', c: pal.soft, max: RC_W - 228 });
}
function rcHead(ctx, st, pal, i, title) {
  rcDots(ctx, i); rcText(ctx, `${st.p.head.toUpperCase()} · ${i + 1} OF 3`, 72, 160, { size: 39, c: pal.soft, ls: 5 });
  rcText(ctx, title, 72, 262, { size: 102, c: pal.ink, max: RC_W - 144 });
}
function rcDrawSlide(ctx, st, pal, i, o) {
  const f = { month: 'short', day: 'numeric' }, gainMode = mode() === 'gain';
  if (i === 0 && st.w) {
    const ch = st.w.ch, title = Math.abs(ch) < 0.3 ? 'Holding steady' : (ch < 0) !== gainMode ? 'The scale moved' : 'The scale went the other way';
    rcHead(ctx, st, pal, 0, title);
    rcText(ctx, Math.abs(ch) < 0.05 ? '±0' : (ch < 0 ? '−' : '+') + fW(Math.abs(ch)), 60, 600, { size: 312, w: 800, grad: pal.num });
    rcText(ctx, `${wU()} on my 7-day trend`, 72, 680, { size: 72, c: pal.ink });
    if (o.weights) rcText(ctx, `${fW(st.w.w0)} → ${fW(st.w.w1)} ${wU()}`, 72, 760, { size: 54, w: 600, f: 'b', c: pal.soft });
    rcChart(ctx, pal, st, 840, 520);
    const rt = Math.abs(st.w.rate);
    rcWrap(ctx, `${rt >= 0.05 ? `About ${fW(rt)} ${wU()} a week${S.targets.goal ? `, heading for ${parseFloat(fW(S.targets.goal))}` : ''}.` : 'Steady through the whole stretch.'} Thin line: weigh-ins. Thick line: the trend.`, 72, 1560, { size: 46, w: 500, f: 'b', c: pal.soft, max: RC_W - 144, lh: 62 }, 3);
  } else if (i === 0) {      // no weigh-ins: calories instead
    rcHead(ctx, st, pal, 0, 'My calories');
    rcText(ctx, kc(st.kcal), 60, 600, { size: 312, w: 800, grad: pal.num });
    rcText(ctx, 'kcal a day on average', 72, 680, { size: 72, c: pal.ink });
    rcBars(ctx, pal, st.days.map(x => x.kcal), st.calHi, 800, 520, v => kcalIn(v) || (mode() === 'lose' && kcalOnTarget(v)));
    rcText(ctx, `${st.good} of ${st.n} days ${mode() === 'lose' ? 'on target' : 'in range'}`, 72, 1440, { size: 54, w: 600, f: 'b', c: pal.ink });
  } else if (i === 1) {
    rcHead(ctx, st, pal, 1, 'Protein, day after day');
    rcText(ctx, String(st.proDays), 60, 600, { size: 312, w: 800, grad: pal.num });
    const bw = ctx.measureText(String(st.proDays)).width;
    rcText(ctx, `of ${st.n} days`, 90 + bw, 520, { size: 72, c: pal.ink }); rcText(ctx, `at ${st.protein} g+`, 90 + bw, 600, { size: 72, c: pal.ink });
    rcBars(ctx, pal, st.days.map(x => x.pro), st.protein, 720, 600, v => proHit(v));
    rcText(ctx, parseIso(st.from).toLocaleDateString(undefined, f), 72, 1380, { size: 39, w: 500, f: 'b', c: pal.soft });
    rcText(ctx, `dashed line: ${st.protein} g`, RC_W / 2, 1380, { size: 39, w: 500, f: 'b', c: pal.soft, align: 'center' });
    rcText(ctx, parseIso(st.to).toLocaleDateString(undefined, f), RC_W - 72, 1380, { size: 39, w: 500, f: 'b', c: pal.soft, align: 'right' });
    const tw = (RC_W - 144 - 30) / 2;
    rcTile(ctx, pal, 72, 1450, tw, st.best ? `${Math.round(st.best.pro)} g` : '–', st.best ? `best day, ${parseIso(st.best.d).toLocaleDateString(undefined, f)}` : 'best day');
    rcTile(ctx, pal, 102 + tw, 1450, tw, `${Math.round(st.pro)} g`, 'a day on average');
  } else {
    rcHead(ctx, st, pal, 2, 'How I did it');
    if (st.top[0]) { rcBox(ctx, 72, 330, RC_W - 144, 360);
      rcText(ctx, 'TOP FOOD', 114, 408, { size: 39, c: pal.soft, ls: 5 });
      const nl = rcWrap(ctx, st.top[0].name, 114, 494, { size: 84, grad: pal.num, max: RC_W - 228, lh: 86 });
      rcText(ctx, `${st.top[0].n} times${st.top[1] ? ` · 2nd: ${st.top[1].name}, ${st.top[1].n}` : ''}`, 114, 494 + nl * 86 - 6, { size: 42, w: 500, f: 'b', c: pal.soft, max: RC_W - 228 }); }
    const tw = (RC_W - 144 - 30) / 2, y = 700;
    rcTile(ctx, pal, 72, y, tw, String(st.streak), 'days in a row logged');
    rcTile(ctx, pal, 102 + tw, y, tw, String(st.early), `nights done by ${hourText(mealTimes().last).replace(':00', '').toLowerCase()}`);
    rcTile(ctx, pal, 72, y + 216, tw, kc(st.kcal), 'kcal a day on average');
    rcTile(ctx, pal, 102 + tw, y + 216, tw, `${st.good}/${st.n}`, mode() === 'lose' ? 'days on target' : 'days in range');
    rcDays(ctx, pal, st, 1150);
  }
  rcFoot(ctx, pal);
}
/* draws one card (0 = the single image, 1-3 = slides) onto a canvas; bg: also paint the still background (for sharing) */
function rcPaint(cv, st, pal, card, o, bg) {
  cv.width = RC_W; cv.height = RC_H; const ctx = cv.getContext('2d'); ctx._rc = [];
  ctx.clearRect(0, 0, RC_W, RC_H);
  if (bg) rcBg(ctx, pal); else rcScrim(ctx);
  if (card === 0) rcDrawOne(ctx, st, pal, o); else rcDrawSlide(ctx, st, pal, card - 1, o);
  const said = ctx._rc.map(x => x.t).join('. ');
  cv.setAttribute('aria-label', said); cv._rc = ctx._rc; return said;
}
let rcFontsP = null;
const rcFonts = () => rcFontsP ||= Promise.race([Promise.all(['800 100px "Barlow Condensed"', '700 100px "Barlow Condensed"', '500 40px Barlow', '600 40px Barlow'].map(f => document.fonts?.load(f).catch(() => null))), new Promise(r => setTimeout(r, 1500))]);
/* ---- the panel ---- */
function openRecap(kind, m) {
  RC.kind = kind || 'month'; RC.m = m || null;
  openSheet('Your recap', '<div id="rcWrap"></div>', wideSheet());
  renderRecap();
  sheetBody.onclick = e => {
    const k = e.target.closest('[data-rk]'), pp = e.target.closest('[data-rp]');
    if (k && !k.disabled) { RC.kind = k.dataset.rk; haptic(); renderRecap(); return; }
    if (pp) { const pr = rcPrefs(); (pr.pal ||= {})[RC.kind] = pp.dataset.rp; rcSavePrefs(pr); haptic(); renderRecap(); return; }
    if (e.target.closest('#rcW')) { const pr = rcPrefs(); pr.weights = !pr.weights; rcSavePrefs(pr); haptic(); renderRecap(); return; }
    if (e.target.closest('#rcOne')) { rcShare([0]); return; }
    if (e.target.closest('#rcSlides')) { rcShare([1, 2, 3]); return; }
  };
}
function renderRecap() {
  const box = $('rcWrap'); if (!box) return;
  const P = recapPeriods(RC.m), stats = { week: recapStats(P.week), month: recapStats(P.month), year: recapStats(P.year) };
  if (!stats[RC.kind] || stats[RC.kind].n < RC_MIN) RC.kind = ['month', 'week', 'year'].find(k => stats[k] && stats[k].n >= RC_MIN) || RC.kind;
  const st = stats[RC.kind], pr = rcPrefs(), palKey = pr.pal?.[RC.kind] || RC_DEF[RC.kind], pal = RC_PAL[palKey] || RC_PAL.aurora, weights = !!pr.weights;
  const tabs = `<div class="seg2 rc-tabs" id="rcTabs" role="group" aria-label="Which recap">${['week', 'month', 'year'].map(k => `<button type="button" data-rk="${k}" aria-pressed="${k === RC.kind}"${!stats[k] || stats[k].n < RC_MIN ? ' disabled' : ''}>${esc(P[k].tab)}</button>`).join('')}</div>`;
  if (!st || st.n < RC_MIN) { box.innerHTML = tabs + `<p class="hint" id="rcEmpty">Log at least ${RC_MIN} days in a week or a month and your recap shows up here, ready to share.</p>`; RC.files = null; return; }
  const sw = `<div class="rc-pals" id="rcPals" role="group" aria-label="Colours">${Object.entries(RC_PAL).map(([k, x]) => `<button type="button" class="rc-pal" data-rp="${k}" aria-pressed="${k === palKey}" style="background:${x.blobs.slice(0, 3).map((b, i) => `radial-gradient(70% 70% at ${[20, 85, 40][i]}% ${[20, 30, 90][i]}%, ${b[0]} 0%, transparent 75%)`).join(', ')}, ${x.base}"><span>${esc(x.name)}</span></button>`).join('')}</div>`;
  const cards = [0, 1, 2, 3].map(c => `<div class="rc-card" data-card="${c}"><div class="rc-bg" aria-hidden="true">${pal.blobs.map(([col, x, y]) => `<i style="--c:${col};left:${15 + x * 70}%;top:${15 + y * 70}%"></i>`).join('')}</div><canvas role="img"></canvas></div>`).join('');
  const wt = st.w ? `<div class="rc-sw"><span><b>Show my actual weights</b><small id="rcWs">${weights ? `${fW(st.w.w0)} → ${fW(st.w.w1)} ${wU()} is shown` : `Off: only the change (${rcW(st.w.ch)}) is shown`}</small></span><button type="button" class="nt-sw" id="rcW" role="switch" aria-checked="${weights}" aria-label="Show my actual weights"></button></div>` : '';
  box.innerHTML = tabs
    + `<p class="hint" id="rcSub">${esc(P[RC.kind].sub)} · ${st.n} day${st.n === 1 ? '' : 's'} logged${st.n < st.total ? ` of ${st.total}` : ''}</p>`
    + `<div class="rc-row" id="rcRow" style="--rc-base:${pal.base}">${cards}</div>`
    + `<p class="hint rc-cap">First the single picture, then the 3 slides. Swipe to see them.</p>`
    + sw + wt
    + `<button class="btn" id="rcOne">Share as one picture</button><button class="btn ghost" id="rcSlides">Share as 3 slides</button>`
    + `<p class="hint">Opens your iPhone's share sheet: Messages, WhatsApp, Instagram Stories, or Save Image. Nothing is uploaded anywhere.</p>`;
  const tok = ++RC.tok; RC.files = null; RC.st = st; RC.pal = pal; RC.palKey = palKey; RC.weights = weights;
  const o = { weights };
  const paintAll = () => { if (tok !== RC.tok) return; box.querySelectorAll('.rc-card').forEach(el => rcPaint(el.querySelector('canvas'), st, pal, +el.dataset.card, o, false)); };
  paintAll(); rcFonts().then(() => { paintAll(); rcPrepare(tok); });
}
/* the pictures to share are made ahead, so a tap can open the share sheet straight away (iPhone needs it right after the tap) */
async function rcPrepare(tok) {
  const st = RC.st, pal = RC.pal, o = { weights: RC.weights }, out = [];
  for (const c of [0, 1, 2, 3]) {
    const cv = document.createElement('canvas'); rcPaint(cv, st, pal, c, o, true);
    const blob = await new Promise(r => cv.toBlob(r, 'image/png')); if (tok !== RC.tok || !blob) return;
    out.push(new File([blob], `cut-log-${RC.kind}-${st.p.kind === 'month' ? st.p.m : st.from}${c ? `-${c}` : ''}.png`, { type: 'image/png' }));
  }
  if (tok === RC.tok) RC.files = out;
}
async function rcShare(which) {
  haptic();
  if (!RC.files) { toast('Getting your pictures ready…'); for (let i = 0; i < 40 && !RC.files; i++) await new Promise(r => setTimeout(r, 100)); }
  const files = (RC.files || []).filter((f, i) => which.includes(i)); if (!files.length) return;
  RC.shared = files;
  if (navigator.canShare && navigator.share && navigator.canShare({ files })) {
    try { await navigator.share({ files }); } catch (e) { if (e && e.name !== 'AbortError') toast('Sharing didn’t work. Try again.'); }
    return;
  }
  files.forEach(f => { const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); });
  toast(files.length > 1 ? `Saved ${files.length} pictures` : 'Saved the picture');
}
/* ---- ways in: a Today banner in the first week of a month (and January for the year), the check-in card, History ---- */
function rcBannerKind() {
  const t = todayIso(), dd = +t.slice(8, 10), mo = +t.slice(5, 7), P = recapPeriods();
  let seen = ''; try { seen = localStorage.getItem('cutlog.recapSeen') || ''; } catch (e) {}
  if (mo === 1 && dd <= 7) { const s = recapStats(P.year); if (s && s.n >= RC_MIN && seen !== 'year:' + P.year.tab) return { kind: 'year', key: 'year:' + P.year.tab, label: P.year.tab }; }
  if (dd <= 7) { const s = recapStats(P.month); if (s && s.n >= RC_MIN && seen !== 'month:' + P.month.m) return { kind: 'month', key: 'month:' + P.month.m, label: P.month.tab }; }
  return null;
}
function renderRcBanner() {
  const b = $('rcBanner'); if (!b) return;
  const k = day === todayIso() ? rcBannerKind() : null; b.hidden = !k;
  if (k) { $('rcBannerT').textContent = `Your ${k.label} recap is ready`; b.dataset.k = k.kind; b.dataset.key = k.key; }
}
$('rcBanner').onclick = () => { const b = $('rcBanner'); try { localStorage.setItem('cutlog.recapSeen', b.dataset.key); } catch (e) {} haptic(); b.hidden = true; openRecap(b.dataset.k); };

/* ===================== v89: CALORIE CHECK-IN POP-UP AND WHAT'S NEW ===================== */
/* Kan (4 Nov): target steps shouldn't be a light nudge. When it's time to move your calories, a box pops up on its own (at most
   once a week) and asks: Yes changes the target (with Undo), Not now changes nothing until next week. Two things can ask:
   1. the real burn (same suggestion and 250 kcal steps as the Trends card and the check-in), or
   2. the trend watch: your weekly rate on the trend line is out of a healthy range for your goal two weeks running (this week's
      14 days and last week's 14 days), counting only after your first 2 weeks of weigh-ins. If too few days are logged, it asks
      you to log a full week instead of changing anything (unlogged snacks look like a big deficit).
   "Asked this week" is kept on this device (localStorage cutlog.adj) and in the targets (targets.adjWk, so it syncs and the
   other device doesn't ask again). Nothing else is stored. */
const ADJ_BAND = { lose: [-1.5, 0.2], maintain: [-0.5, 0.5], gain: [-0.1, 0.8] };   // lb a week on the trend line: [too fast down, too fast up]
const ADJ_LOGGED = 10;                                                             // of the last 14 finished days
let adjPending = false, adjCur = null;
function adjWeekAsked() {
  const wk = weekStart(todayIso()); let d = null; try { d = localStorage.getItem('cutlog.adj'); } catch (e) {}
  return (d && d >= wk) || (S.targets.adjWk && S.targets.adjWk >= wk);
}
const adjStepOf = (T, dir) => { const lo = Math.max(1200, T.calLo + dir * BURN_STEP); return { lo, hi: Math.max(lo + 100, T.calHi + dir * BURN_STEP) }; };
/* what the pop-up would say right now, or null */
function adjOffer() {
  const T = S.targets, m = mode(), t = todayIso();
  if (T.ease) return null;   // v130: easing into a range you chose; the pop-up waits until it's done
  const sug = goalSuggestion(m);
  if (sug && sug.src === 'burn') {
    const st = burnStep(sug.lo, sug.hi, T);
    if ((Math.abs(st.lo - T.calLo) >= 100 || Math.abs(st.hi - T.calHi) >= 100) && !paceHold(burnPace(estimateBurn()), st.lo > T.calLo)) {   // v129: wait while the recent pace says it's premature
      const gap = (sug.lo + sug.hi) / 2 - (T.calLo + T.calHi) / 2;
      return { kind: 'burn', lo: st.lo, hi: st.hi, steps: Math.max(1, Math.ceil(Math.abs(gap) / BURN_STEP - 0.2)),
        why: `Your real burn is about ${kc(r50(sug.burn))} kcal a day, so ${MODES[m].toLowerCase()} is about ${kc(sug.lo)}\u2060–\u2060${kc(sug.hi)}.${st.capped && st.rest >= STEP_NEAR ? ` Going ${st.lo > T.calLo ? 'up' : 'down'} ${BURN_STEP} at a time lets next week's weigh-ins check it.` : ''}${pbClash(st.lo > T.calLo) ? ` ${pbClash(true).txt}` : ''}` };
    }
  }
  // trend watch
  const first = weightsArr()[0]; if (!first || shift(first.date, BURN_SETTLE) > shift(t, -20)) return null;   // both 2-week windows after your first 2 weeks
  const r1 = trendRate(t, RATE_MIN_DAYS), r2 = trendRate(shift(t, -7), RATE_MIN_DAYS); if (r1 == null || r2 == null) return null;
  const [dn, up] = ADJ_BAND[m], side = r => r < dn ? 1 : r > up ? -1 : 0, dir = side(r1);     // 1 = eat more, -1 = eat less
  if (!dir || side(r2) !== dir) return null;
  let logged = 0; for (let i = 1; i <= RATE_MIN_DAYS; i++) if (dayTotals(shift(t, -i))) logged++;
  const moved = r1 < 0 ? `lost ${fW(-r1)} ${wU()}` : `gained ${fW(r1)} ${wU()}`;
  const pace = m === 'lose' ? (dir > 0 ? `faster than about ${fW(-dn)} ${wU()} a week, the pace that protects your muscle` : 'while you\'re cutting')
    : m === 'maintain' ? `more than the ${fW(up)} ${wU()} a week that counts as holding steady` : (dir < 0 ? `faster than about ${fW(up)} ${wU()} a week, so more of it is likely fat` : 'while you\'re building');
  const base = `Your trend line has ${moved} a week over the last 2 weeks, ${pace}.`;
  if (logged < ADJ_LOGGED) return { kind: 'log', why: `${base} But only ${logged} of the last ${RATE_MIN_DAYS} days are logged, so Cut Log can't tell whether your calories need to change. Log everything for a week and it will check again.` };
  const st = adjStepOf(T, dir); if (st.lo === T.calLo && st.hi === T.calHi) return null;
  return { kind: 'trend', lo: st.lo, hi: st.hi, steps: 1, why: base + (pbClash(dir > 0) ? ` ${pbClash(true).txt}` : '') };
}
function adjCheck() {
  adjPending = false;
  if (!S.onboarded || !$('adj').hidden || !$('onboard').hidden || adjWeekAsked()) return;
  if (SH.open || !$('celebrate').hidden) { adjPending = true; return; }      // shown once the panel or celebration closes
  let o = null; try { o = adjOffer(); } catch (e) { console.error('Cut Log adjOffer', e); } if (!o) return;
  adjCur = o; const T = S.targets, b = $('adj');
  if (o.kind === 'log') {
    $('adjTitle').textContent = 'Log a full week first'; $('adjCh').hidden = true; $('adjStep').hidden = true;
    $('adjYes').hidden = true; $('adjNo').textContent = 'Got it'; $('adjNote').textContent = 'Your target stays as it is.';
  } else {
    const d = o.lo - T.calLo;
    $('adjTitle').textContent = d > 0 ? 'Time to eat a bit more' : 'Time to eat a bit less';
    $('adjCh').hidden = false; $('adjOld').textContent = `${kc(T.calLo)}–${kc(T.calHi)}`; $('adjNew').textContent = `${kc(o.lo)}–${kc(o.hi)}`;
    $('adjStep').hidden = false; $('adjStep').className = 'adj-step ' + (d > 0 ? 'up' : 'down');
    $('adjStep').innerHTML = `<span>${d > 0 ? '+' : '−'}${kc(Math.abs(d))} kcal a day</span>${o.steps > 1 ? `<span> · step 1 of about ${o.steps}</span>` : ''}`;
    $('adjYes').hidden = false; $('adjYes').textContent = 'Yes, update my target'; $('adjNo').textContent = 'Not now';
    $('adjNote').textContent = "Not now keeps your target. It asks again at next week's check-in.";
  }
  $('adjWhy').textContent = o.why;
  b.hidden = false; requestAnimationFrame(() => requestAnimationFrame(() => b.classList.add('in')));   // no vibration: it opens without a tap
}
function adjClose(answer) {
  const wk = weekStart(todayIso()), o = adjCur, b = $('adj'); adjCur = null;
  try { localStorage.setItem('cutlog.adj', wk); } catch (e) {}
  b.classList.remove('in'); setTimeout(() => { b.hidden = true; }, 320);
  if (answer && o && o.lo) {
    const old = { ...S.targets, adjWk: wk };
    S.targets = noEase({ ...S.targets, calLo: o.lo, calHi: o.hi, adjWk: wk }); touchMeta(); renderAll(); if (tab === 'trends') renderTrends();
    toast('Target updated', { label: 'Undo', fn: () => { S.targets = old; touchMeta(); renderAll(); if (tab === 'trends') renderTrends(); } });
  } else { S.targets = { ...S.targets, adjWk: wk }; touchMeta(); }
}
$('adjYes').onclick = () => { haptic(); adjClose(true); };
$('adjNo').onclick = () => adjClose(false);

/* What's new: after an update, the changes since the version this device last saw show once on opening (people who just
   set the app up don't get it). Always available in You → Help. Last seen version: localStorage cutlog.seenV (per device).
   Every release adds an entry at the top, in plain words for everyone who uses Cut Log. */
const CHANGELOG = [
  { v: 155, d: '2026-12-19', items: ['Plan my day now plans up to a week ahead. Tap any of the next 7 days at the top to plan or change it; each day shows what its plan comes to.', 'Tap Plan days to plan several days at once: Mix it up builds a different plan for each day, and Copy a day puts the same meals on the days you pick (handy for meal prep). Once 2 or more days are planned, you see their average next to your targets.'] },
  { v: 154, d: '2026-12-18', items: ['Search packaged foods online works again, and now searches by brand. Open Food Facts started blocking the old search, so Cut Log uses their newer one. Type the food, and put the brand in the new Brand box (Classico, Kirkland…) to see only that brand\'s products. Typing the brand first in the search box works too, like "Classico tomato basil", and brand chips over the results narrow it to one brand.'] },
  { v: 153, d: '2026-12-16', items: ['Trends: each weight number now says what it covers. The rate shows its window on every tab, Vs 7 days ago and Change say they compare weekly averages, and the goal date says it uses your 14-day pace.', 'The 7-day tab\'s advice under the rate now reads your last 30 days, so a few days of water weight no longer tell you to cut calories.', 'Today: "Up to" in This week now shows how it adds up (today\'s top plus your share of what you banked), and a pay-back names the date it\'s for.', 'The weekly check-in no longer repeats Your real burn\'s target button right above it.'] },
  { v: 152, d: '2026-12-16', items: ['Body fat card: a waist-only reading now has an Add your neck button that opens the neck box on Today for you, so the Navy method takes one tap to find. The card\'s text, chart and notes have proper space between them, and before the first reading it shows the tiles it will fill in.'] },
  { v: 151, d: '2026-12-15', items: ['Body fat: turn it on from the Body fat card in Trends (it asks for your height once). Measure your neck with your waist every two weeks and Cut Log works out your body fat % with the US Navy tape method, plus your fat and lean weight, so you can see how much of what you lose is fat. No neck measurement? It falls back to a waist-only estimate and says so.'] },
  { v: 150, d: '2026-12-15', items: ['New foods go in the right meal by your own Meal times (off days included), and When you eat counts "done eating" by your latest meal time instead of a fixed 8 pm.', 'When you eat shows how the scale moves after higher-carb days compared with lower-carb ones, once there are about two weeks of daily weigh-ins and carb data. It\'s water, not fat.', 'On very narrow phones, the burn card\'s "kcal" no longer pokes past its tile.'] },
  { v: 149, d: '2026-12-14', items: ['Canned beans, chickpeas and corn: when you add one from its label, turn on Canned, and you drain it and give the can size. The label\'s serving includes the liquid, so Cut Log spreads the whole can\'s calories over the drained beans (a 540 mL can drains to about 313 g). Then log by g drained, g with liquid (straight from the can) or the whole can. Weighed a drained can? Enter it on How much? to make it exact.'] },
  { v: 148, d: '2026-12-13', items: ['Share a food: one of your own foods (a pack you scanned, a label you typed in) can be sent on its own, as a picture, as text or as a Cut Log link. Tap Share this food on its page in Saved foods, or the share button next to it in a meal\'s ⓘ list. Whoever gets it can add it to their Saved foods; if they already have one with that name and different numbers, it\'s added as a second copy, so theirs stays as it is. Got a link that opened in your browser? Paste it in Saved foods → Add a shared food.'] },
  { v: 147, d: '2026-12-13', items: ['Plan my day: after your latest meal time, See today\'s plan shows the ⓘ on built meals too, so you can still check what was in them. Back takes you to the same spot.'] },
  { v: 146, d: '2026-12-13', items: ['Plan my day shows your planned calories and protein as rings, like Today, with whether they land in your range. Under them are the plan\'s carbs and fat (against your ranges, if you set them in You → Carbs and fat), and each meal shows its carbs next to its calories and protein.'] },
  { v: 145, d: '2026-12-12', items: ['Turkey: whole turkey, raw and roasted, with the skin, linked by the Raw weight / Cooked switch, and roasted turkey breast without skin, by the slice or by weight. A turkey you add yourself from its label (a whole bird, legs, wings) gets the switch too.'] },
  { v: 144, d: '2026-12-12', items: ['Wendy\'s is in More ideas → Eating out: 61 items (burgers, chicken sandwiches, wraps, nuggets, salads, chili, sides, breakfast and Frosty) with calories, protein, carbs, fat and fibre from Wendy\'s own Canadian nutrition data. Foods you avoid warns about them from Wendy\'s allergen lists.', 'In Eating out, the restaurant you pick stays in view in the row of names, even on a small screen.'] },
  { v: 143, d: '2026-12-12', items: ['A&W is in More ideas → Eating out: 44 items (burgers, lettuce-wrapped burgers, chicken, wraps, breakfast and sides) with calories, protein, carbs, fat and fibre from A&W\'s own menu pages. Foods you avoid warns about them from A&W\'s allergen lists.'] },
  { v: 142, d: '2026-12-12', items: ['Same as yesterday: a meal you haven\'t logged yet shows a one-tap row on Today to repeat what you had in it yesterday.',
    'Press and hold a food on Today for quick actions: move it to another meal, duplicate it, copy it to tomorrow\'s plan, pin it, see its nutrition label or remove it.',
    'Add several foods at once: in Search, tap Select several, tick the foods, check the amounts, and add them together.',
    'Nutrition label: tap it under a food\'s name in How much? (or in a saved food) to see everything Cut Log knows about it, laid out like the table on a package.',
    'Fill in carbs and fat: You → Saved foods lists every food without them, so you can add them from the labels one after another. More nutrients on Today has a Fill in all button too.',
    'Optional carb and fat targets, off unless you turn them on in You → Carbs and fat. Today shows how your carbs and fat compare to the range you pick. Calories and protein stay your main targets.'] },
  { v: 141, d: '2026-12-11', items: ['How much? has a Back arrow beside its title. It takes you back to where you opened the food: your search (with the words and results still there), the scanner, My meals, More ideas, Plan my day or the meal builder.'] },
  { v: 140, d: '2026-12-10', items: ['Every food on Today, in Plan my day and in My meals now shows its protein, carbs and fat under the calories, like P 32 · C 48 · F 6. A dash means that food has no carb or fat numbers yet.'] },
  { v: 139, d: '2026-12-10', items: ['Snap label has a new Choose from Photos button. No box to hand? Find the product\'s nutrition label online, take a screenshot, and choose it. Cut Log reads the numbers the same way, and you check them before saving.'] },
  { v: 138, d: '2026-12-09', items: ['Ideas Cut Log suggests (like Steak and potatoes in Plan my day) now have the ⓘ too: tap it to see each ingredient with its calories and protein, and change them just for that plan if you like.'] },
  { v: 137, d: '2026-12-03', items: ['Send a Cut Log link now waits until the short link is ready (it says Making a short link… for a moment), so a long link that Messages cuts off isn\'t sent by mistake.'] },
  { v: 136, d: '2026-12-03', items: ['Meal links are now short, so they arrive whole in Messages and any other app. When you\'re signed in, sharing saves the recipe with your Cut Log account and the link just points to it. The person opening it needs to be signed in to Cut Log too. Signed out, you still get the long link as before.'] },
  { v: 135, d: '2026-12-03', items: ['Shared meal links now arrive whole when sent in Messages. Before, Messages cut them off partway, so they opened Cut Log without the meal. A link sent before this update may have been cut off too: ask for it to be shared again.'] },
  { v: 134, d: '2026-12-02', items: ['Stopped a pay-back by mistake? Tap it on Today (it says Pay-back stopped for 3 days) and pick Keep paying it back. What\'s left carries on from today, or from tomorrow if today\'s eating is done, at the same amount a day. Days it was stopped stay at your usual range.'] },
  { v: 133, d: '2026-12-02', items: ['Share a meal: in Edit meal (or a meal\'s ⓘ on Today and in Plan my day), tap Share this meal. Send it as a picture, as the recipe in text, or as a Cut Log link. The link only opens in Cut Log, where the person can add the meal to their own My meals. Got a link that opened in your browser? Copy it, then in Cut Log go to My meals → Add a shared meal.'] },
  { v: 132, d: '2026-11-30', items: ['Plan my day: after your latest meal time, today\'s plan no longer disappears. Tap See today\'s plan to look back at what was planned for each meal, which ones you logged, and the plan\'s total next to what you ate.'] },
  { v: 131, d: '2026-11-30', items: ['Foods you avoid: tell Cut Log about allergies, intolerances or a diet (vegetarian, vegan, halal, kosher and more), or type anything else you don\'t eat. Find it on Today or in You → Foods you avoid. Meal ideas and Plan my day work around them, and a food that has one shows a warning (scanned packs use Open Food Facts\' allergen info). With an allergy, always check the label.',
    'Plan my day puts together meals that go together: it sticks to foods you have together, steers away from odd mixes like yogurt with rice, and learns from the foods you take out with ×.'] },
  { v: 130, d: '2026-11-29', items: ['Changing your calories in You → Goal by more than about 250 kcal now lets you pick Switch today or Ease in. Ease in moves 250 kcal a week until you reach the new range, so hunger and energy can adjust. Today and You → Goal show the next step, and you can switch straight there or stay where you are at any time.'] },
  { v: 129, d: '2026-11-27', items: ['Your real burn is shorter: tap ⓘ for how it\'s worked out and which dates it counts (always the last 4 weeks, on every Trends tab). If your last 2 weeks are noticeably faster or slower than the full 4, it says Medium confidence and suggests waiting a week before changing your target, and the calorie pop-up waits too.'] },
  { v: 128, d: '2026-11-23', items: ['Change ingredients now lets you take a food out or add one: swipe an ingredient left to remove it (Undo puts it back), or tap + Add ingredient to pick another food. It works on a meal in Plan my day (also from its ⓘ), when copying a meal to another day, and on How much?. Only that copy changes; your saved meal stays the same.'] },
  { v: 127, d: '2026-11-23', items: ['Group foods into one meal: on Today, tap Group next to a meal, pick the foods, give it a name, and it becomes one line with its ingredients under the ⓘ. Save it to My meals if you like, or keep it just for that day. Ungroup puts the foods back.',
    'Change a meal just for one time: tap Change ingredients for this time on a meal (also in Plan my day), or Copy to another day / Add to a plan under its ⓘ, and set less chicken or more rice for that copy only. Your saved meal stays the same, and Save as new meal keeps the new version.'] },
  { v: 126, d: '2026-11-23', items: ['Trends: the goal date is now the same on 7, 30 and 90 days. It always comes from your current pace (your last 14 days of weigh-ins), and says so under the date. Switching tabs still changes the weekly rate above it.'] },
  { v: 125, d: '2026-11-22', items: ['The Raw weight / Cooked switch now turns up by itself on many more of your own foods: any fish (whiting, hake, cod, tilapia, trout…), shrimp, turkey, pork, steak, lamb, goat, chicken thighs and drumsticks, plus quinoa, couscous, lentils, chickpeas, dry beans and noodles. Foods you already saved get it too, so you don\'t need to ask for it.'] },
  { v: 124, d: '2026-11-20', items: ['Plan my day now syncs: your phone and laptop show the same plan, with the same locked meals, choices and meals left for later. If both had a different plan, the one you changed yourself is kept.'] },
  { v: 123, d: '2026-11-20', items: ['Editing or building a meal now has a Back to My meals button at the bottom. Changes you haven\'t saved are kept, and you can still save them from the message.'] },
  { v: 122, d: '2026-11-17', items: ['Chicken thigh, cooked now uses USDA\'s numbers for a leaner thigh: 176 kcal and 24.6 g protein per 100 g (was 210 and 26). One thigh now reads about the same raw or cooked. Days you already logged keep their numbers.'] },
  { v: 121, d: '2026-11-17', items: ['Raw chicken thighs (boneless, skinless): weigh them before cooking and log them as they are, like the Costco packs. Chicken thigh, cooked now has the same Raw weight / Cooked switch as chicken breast.'] },
  { v: 120, d: '2026-11-16', items: ['Reaching your goal: the first morning the scale shows your goal weight, you get a cheer. The goal itself counts once your 7-day average gets there, and then Today asks what’s next: keep going with a new goal, maintain or build, with suggested calories for each.', 'After you change your calorie range, the note on Today now shows for 3 days instead of a week.'] },
  { v: 119, d: '2026-11-15', items: ['More potatoes: white, russet, yellow (Yukon Gold) and red potatoes, each raw, boiled and baked; boiled sweet potato; baby potatoes, roasted potatoes, hash browns, oven fries, sweet potato fries and potato chips. Type "potato" to see them all.'] },
  { v: 118, d: '2026-11-13', items: ['Today: on a pay-back day, a line under the status shows your usual range and how much lower today is. After you change your range, it shows what it changed from for a week.', 'You → Goal: changing your calorie range now shows the change first (for example 2,350–2,650 to 2,100–2,400, 250 kcal less a day) and asks you to confirm.', 'Fixed: after a range change, days from before the update could show the new range. They now keep the range you had then.', 'The witty greetings come up more often, and at least once every day.'] },
  { v: 117, d: '2026-11-13', items: ['Stop paying it back now works on today too, as long as your latest meal time hasn\'t passed: today goes straight back to your usual range. After that time, today is done, so it stays and the pay-back ends from tomorrow. The message and Today now say which one happened.'] },
  { v: 116, d: '2026-11-13', items: ['Plan my day: tap the ⓘ beside a built meal to see what\'s in it, with each ingredient\'s calories, protein, carbs and fat. It works for meals you\'ve logged and for meals the plan suggests, at the planned amount.'] },
  { v: 115, d: '2026-11-13', items: ['Changing your calorie or protein target now counts from that day on. Last week\'s check-in, History and a free day\'s pay-back keep the range you had then.', 'Your real burn, the weekly check-in and the calorie pop-up now mention it when you\'re paying back a big day while they suggest eating more, since the two mostly cancel.', 'Trends: the 7-day weight tile now reads Vs 7 days ago, so it isn\'t mixed up with the check-in\'s Monday-to-Sunday weeks.'] },
  { v: 114, d: '2026-11-11', items: ['Today: meals you built now have an ⓘ next to their name. Tap it to see the ingredients, with the calories, protein, carbs and fat of each, scaled to how much you logged.'] },
  { v: 113, d: '2026-11-10', items: ['My meals: tap Organize to drag your meals into the order you want. The new order shows wherever you pick a meal.', 'Trends: on 30 and 90 days, the middle weight number is now the average for that range, not the last 7 days.'] },
  { v: 112, d: '2026-11-10', items: ['Plan my day: every planned food now has an × to take it out, and tapping a food lets you change it (on Tomorrow too). A meal you change is locked, so Shuffle leaves it alone. The lock is now a switch beside each meal\'s name, and the buttons under a meal are Add food and Decide later.'] },
  { v: 111, d: '2026-11-09', items: ['On a laptop, the Trends cards now sit at their natural height and fill the space under each other, so the Weight trend card no longer has a big empty area.'] },
  { v: 110, d: '2026-11-08', items: ['A new How to use Cut Log guide: short, step-by-step and easier to read, with a tip for each topic and the finer details tucked under “Good to know”. Find it in You → Help.'] },
  { v: 109, d: '2026-11-08', items: ['Paying a day back now shows everywhere it matters: Free day settings, This week, the status under your rings, Plan my day, History and your weekly check-in all use the same numbers and say so.'] },
  { v: 108, d: '2026-11-08', items: ['A free day you’re paying back now says so in This week, the Free day panel and your weekly check-in, instead of “not paid back”.'] },
  { v: 107, d: '2026-11-08', items: ['Pay it back: when a day goes over your range (a buffet, a party), tap “Pay it back” on Today and pick over how many days. The next days’ range drops a little (never below 1,800 kcal) until it’s paid, then your usual range comes back by itself.', 'Free day can now be just once, not only every week or every other week.'] },
  { v: 106, d: '2026-11-07', items: ['When there’s a little line for this part of your day, Cut Log now greets you first (“Good evening, Kan”), and the line fades in a couple of seconds later.'] },
  { v: 105, d: '2026-11-07', items: ['Now and then, “Good evening” at the top becomes a little line about this part of your day, from what you usually eat: “Shake for breakfast?”, “Late-night snack? Kitchen closed at 8 PM.” When it names a food, tap it to log that food at your usual amount.'] },
  { v: 104, d: '2026-11-07', items: ['Servings in mL are no longer counted as grams. Ice cream is about half air, so the label form now asks for the weight of a serving in mL (or gives an estimate), and scanned ice cream gets the right numbers per gram. Ice cream you already saved is fixed the next time you open it.'] },
  { v: 103, d: '2026-11-07', items: ['Fixing a food’s numbers no longer loses its Nutri-Score. Foods that already lost it get it back by themselves.'] },
  { v: 102, d: '2026-11-07', items: [
    'Off days: in You → Meal times, turn on “Different times on off days” to keep a second set of meal times (like a later breakfast) and pick your usual off days.',
    'Off on a different day this week? Plan my day has a Work day / Off day switch for today and tomorrow, and plans around that day’s times.',
    'A meal you planned and haven’t logged no longer disappears once its time passes. It stays in Plan my day as “Late” until you log it or skip it.',
  ] },
  { v: 101, d: '2026-11-07', items: [
    'Rows you swipe sideways (What fits, the unit and meal chips, your recap cards) now fade softly at both ends while there’s more to see, instead of cutting off at the left.',
  ] },
  { v: 100, d: '2026-11-07', items: [
    'Your recap: the colours behind the cards now really flow, each colour drifting on its own path (they stay still if your phone has Reduce Motion on). The shared picture is unchanged.',
  ] },
  { v: 99, d: '2026-11-07', items: [
    'Free day: plan a day each week (or every other week) to eat more, in You → Free day. Choose how much extra (+300 to +1,000 kcal, or no limit) and how it’s paid for: budgeted (the other days are a little lower so the week still lands on target) or free (not paid back). Protein stays the same. It counts as on plan in your check-in and History, Plan my day plans the bigger day, and you can skip one from Today. For Cutting and Maintaining.',
  ] },
  { v: 98, d: '2026-11-07', items: [
    'Your recap: a colourful card of your week, month or year (weight change, protein days, best day, top food, streaks) to share in Messages, WhatsApp or Instagram, as one picture or 3 slides. Pick its colours, and choose whether it shows your actual weights or only the change. Find it on Today at the start of a month, in the weekly check-in, and in History.',
  ] },
  { v: 97, d: '2026-11-06', items: [
    'What fits now learns what you like. It notices what you tap and log from it and suggests those more, lets things you keep skipping fade, and mixes in a "New" idea from the built-in foods and home ideas, so it isn\'t the same two picks every time.',
  ] },
  { v: 96, d: '2026-11-06', items: [
    'Drinks can now be logged in ml or fl oz (and a 250 ml cup): milk, juice, almond drinks, soup, and anything whose serving is given in ml. Switching units keeps the amount, so 1 serving of 250 ml becomes 250 ml.',
  ] },
  { v: 95, d: '2026-11-06', items: [
    'Logged something by mistake? The "Added" message after a log now has an Undo.',
    'Plan my day: meals you\'ve logged now list their foods, each with an × to take it back out. That meal\'s plan comes back, ready to log properly.',
    'Plan my day also sticks more closely to its own rules: your own foods always outnumber home ideas, and every main meal has a real protein.',
  ] },
  { v: 94, d: '2026-11-06', items: [
    'Weight history: the change tile now reads "lb change" on one line, a new line under the tiles says which days the change and weekly rate cover, and each month\'s number is labelled as its average.',
  ] },
  { v: 93, d: '2026-11-06', items: [
    'Setting the weigh-in reminder time no longer closes the time picker while you\'re still scrolling it.',
  ] },
  { v: 92, d: '2026-11-06', items: [
    'Time boxes (Meal times, the weigh-in reminder time) now stay inside their card on iPhone instead of spilling over the edge and the box next to them.',
    'Messages that pop up while a panel is open (like "Dinner left open") now sit at the bottom of the panel, and the panel makes room for them, so they never cover its buttons or text.',
  ] },
  { v: 91, d: '2026-11-06', items: [
    'Notifications, in You → Notifications. A lunch or dinner check comes only when that meal isn\'t logged yet, and a last call 30 minutes before your latest meal tells you what\'s left for today.',
    'Weigh-in reminders at the time you pick: every morning if you weigh in daily, or on your chosen day if you weigh in weekly.',
    'Tap an alert to land on the right screen. Each phone has its own switches; they need Cut Log on your Home Screen and Cloud sync.'] },
  { v: 90, d: '2026-11-05', items: [
    'Set your own meal times in You → Meal times (breakfast, lunch, dinner and your latest meal). Plan my day plans around them.',
    'Close to your latest meal, Plan my day keeps what\'s left light, protein first, however many calories are left, so a late meal doesn\'t hurt your sleep. The rest stays in your weekly budget.',
    'Not sure what a meal will be yet? Tap Plan later in Plan my day: room is kept for it and the rest of the day is planned around it.'] },
  { v: 89, d: '2026-11-04', items: [
    'When it\'s time to change your calories, Cut Log now asks you with a pop-up: Yes updates your target, Not now leaves it. At most once a week.',
    'It also watches your weight trend: if you\'re losing or gaining much faster than your goal calls for, two weeks in a row, it suggests a 250 kcal change (or asks you to log a full week first).',
    'This What\'s new page, after each update. You can find it any time in You → Help.'] },
  { v: 88, d: '2026-11-04', items: ['In the protein, carbs and fibre history pages, 3M, 6M and 1Y switch on once you\'ve logged long enough for them to show something new.'] },
  { v: 87, d: '2026-11-04', items: ['Trends: See full protein history, See full carbs and fat history and See full fibre history. Every day with a 7-day average line, drag to read any day, and each month\'s average. Tapping those charts (not a bar) opens them too.'] },
  { v: 86, d: '2026-11-04', items: ['Shorter notes under fibre in More nutrients.'] },
  { v: 85, d: '2026-11-03', items: ['Carb totals only show once most of the day\'s food has carb data, so a few known foods can\'t give a misleading number.', 'Foods missing carbs get a "+ carbs" button to add them from the label, and scanned foods fill theirs in by themselves.'] },
  { v: 84, d: '2026-11-03', items: ['Carbs and fat: in More nutrients on Today, on How much?, and a new Carbs and fat card on Trends.'] }
];
const NEWS_MAX = 5;
function newsHtml(list) {
  return `<div class="news">${list.map(c => `<section class="news-v"><h3>Version ${c.v} · ${esc(parseIso(c.d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</h3><ul>${c.items.map(i => `<li>${esc(i)}</li>`).join('')}</ul></section>`).join('')}</div>`;
}
function openNews(list, auto) {
  openSheet("What's new", newsHtml(list) + (auto ? '<p class="hint" id="newsWhere">Every update is listed in You → Help → What\'s new.</p><button class="btn" id="newsOk">Got it</button>' : ''));
  if ($('newsOk')) $('newsOk').onclick = () => closeSheet();
}
function newsOnLaunch() {
  const cur = +APP_V; let seen = null; try { seen = localStorage.getItem('cutlog.seenV'); } catch (e) {}
  const mark = () => { try { localStorage.setItem('cutlog.seenV', String(cur)); } catch (e) {} };
  if (!S.onboarded) { mark(); return; }                                      // someone setting the app up: nothing has changed for them
  const had = Object.keys(S.log).length || Object.keys(S.weights).length;
  const from = seen ? +seen : had ? cur - 1 : cur;                          // before v89 nothing was remembered: show this update
  if (!(from < cur)) { if (!seen) mark(); return; }
  const list = CHANGELOG.filter(c => c.v > from && c.v <= cur).slice(0, NEWS_MAX);
  if (!list.length) { mark(); return; }
  if (SH.open || !$('celebrate').hidden) return;                             // busy (a meal being picked up): next time
  mark(); openNews(list, true);
}
$('newsBtn').onclick = () => { haptic(); openNews(CHANGELOG); };

/* Move an entry to another day */
function openMoveDay(id) {
  const from = day, e = entriesFor(from).find(x => x.id === id); if (!e) return;
  const t = todayIso(), name = d => d === t ? 'Today' : d === shift(t, -1) ? 'Yesterday' : shortDate(d);
  const quick = [shift(from, -1), ...(from < t ? [shift(from, 1)] : [])];
  let to = quick[0];
  openSheet('Move to another day', `
    <div class="food-head"><strong>${esc(e.name)}</strong><span>${esc([e.detail, `${Math.round(e.kcal)} kcal`].filter(Boolean).join(' · '))} · now on ${esc(name(from))}</span></div>
    <div class="chips" id="mvQuick">${quick.map(d => `<button class="chip" data-d="${d}" aria-pressed="${d === to}">${esc(name(d))}</button>`).join('')}</div>
    <label>Or pick a date<input type="date" id="mvDate" min="${shift(t, -90)}" max="${t}" value="${to}"></label>
    <button class="btn" id="mvGo">Move to ${esc(name(to))}</button>`);
  const pickD = d => { to = d; $('mvDate').value = d; $('mvGo').textContent = `Move to ${name(d)}`;
    [...$('mvQuick').children].forEach(c => c.setAttribute('aria-pressed', c.dataset.d === d)); };
  $('mvQuick').onclick = ev => { const c = ev.target.closest('[data-d]'); if (c) { haptic(); pickD(c.dataset.d); } };
  $('mvDate').onchange = () => { const d = $('mvDate').value; if (d) pickD(d); };
  $('mvGo').onclick = () => {
    if (!to || to > t) { toast("That date hasn't happened yet."); return; }
    if (daysBetween(to, t) > 90) { toast('Pick a date within the last 3 months.'); return; }
    if (to === from) { toast(`It's already on ${name(from)}.`); return; }
    const list = entriesFor(from), i = list.findIndex(x => x.id === id); if (i < 0) return;
    const [moved] = list.splice(i, 1); if (!list.length) delete S.log[from];
    (S.log[to] ||= []).push(moved); touchDay(from); touchDay(to); renderTotals(); renderRows(); closeSheet(); haptic();
    toast(`Moved to ${name(to)}`, { label: 'Undo', fn: () => {
      const l2 = entriesFor(to), j = l2.findIndex(x => x.id === id); if (j < 0) return;
      l2.splice(j, 1); if (!l2.length) delete S.log[to];
      (S.log[from] ||= []).splice(i, 0, moved); touchDay(from); touchDay(to); renderTotals(); renderRows(); } });
  };
}

/* Appearance: Match phone, Light or Dark. A per-device choice, like brightness; it isn't synced. */
const LOOK_BG = { light: '#F2F4F8', dark: '#0B0E14' };
function look() { try { const v = localStorage.getItem('cutlog.appearance'); return v === 'light' || v === 'dark' ? v : 'auto'; } catch (e) { return 'auto'; } }
function applyLook() {
  const v = look(), r = document.documentElement;
  if (v === 'auto') r.removeAttribute('data-theme'); else r.setAttribute('data-theme', v);
  document.querySelectorAll('meta[name="theme-color"]').forEach(mt => {
    mt.dataset.orig ||= mt.content; mt.content = v === 'auto' ? mt.dataset.orig : LOOK_BG[v];
  });
  [...$('pLook').children].forEach(c => c.setAttribute('aria-pressed', c.dataset.v === v));
}
$('pLook').onclick = e => {
  const b = e.target.closest('[data-v]'); if (!b || b.dataset.v === look()) return;
  try { if (b.dataset.v === 'auto') localStorage.removeItem('cutlog.appearance'); else localStorage.setItem('cutlog.appearance', b.dataset.v); } catch (er) {}
  applyLook(); haptic(); if (tab === 'trends') renderTrends();
  toast({ auto: 'Following your phone’s light or dark setting', light: 'Light, on this device', dark: 'Dark, on this device' }[b.dataset.v]);
};
applyLook();

/* ---------- events ---------- */
$('swatches').onclick = e => {
  const b = e.target.closest('[data-c]'); if (!b) return;
  S.theme = b.dataset.c; applyTheme(); touchMeta(); if (tab === 'trends') renderTrends();
};
document.querySelector('.actions').onclick = e => {
  const b = e.target.closest('[data-open]'); if (!b) return;
  ({ scan: openScan, label: () => openLabel(null), search: openSearch, meals: openMeals })[b.dataset.open]();
};
$('syncBtn').onclick = openAccount;
$('acctBtn').onclick = openAccount;
function toggleEdit(view, form, open) {
  $(view).hidden = open; $(form).hidden = !open;
  replay($(open ? form : view), 'fade-in');
}
$('pNameEdit').onclick = () => { $('pName').value = S.name || ''; toggleEdit('pNameView', 'pNameForm', true); $('pName').focus(); };
$('pNameCancel').onclick = () => { toggleEdit('pNameView', 'pNameForm', false); renderSettings(); };
$('pNameSave').onclick = () => {
  S.name = $('pName').value.trim().slice(0, 30); $('pName').blur();
  toggleEdit('pNameView', 'pNameForm', false); touchMeta(); renderSettings(); haptic();
  toast(S.name ? `Nice to meet you, ${S.name}` : 'Name cleared');
};
$('pName').addEventListener('keydown', e => { if (e.key === 'Enter') $('pNameSave').click(); });
function goalChgReset() { const gc = $('gChg'); if (!gc) return; gc.hidden = true; delete gc.dataset.ok; $('goalSave').textContent = 'Save'; $('gEase').hidden = true; }
/* v130: the change, and (when it's more than one 250 kcal step) Switch today / Ease in */
function goalChgShow(lo, hi) {
  const T0 = S.targets, gc = $('gChg'), d = Math.round(((lo + hi) - (T0.calLo + T0.calHi)) / 2), plan = easePlan(T0, lo, hi), canEase = plan.length > 1;
  const ez = canEase && $('gEase').dataset.e === 'ease', dt = d === 0 ? 'the same on average' : `${kc(Math.abs(d))} kcal ${d > 0 ? 'more' : 'less'} a day`;
  const yes = d < 0 ? 'Yes, eat less' : d > 0 ? 'Yes, eat more' : 'Yes, save';
  gc.textContent = `Your calories change from ${kc(T0.calLo)}–${kc(T0.calHi)} to ${kc(lo)}–${kc(hi)}: ${dt}, ${ez ? `in ${plan.length} weekly steps` : 'from today'}. Tap ${yes} to confirm.`;
  $('goalSave').textContent = yes; $('gEase').hidden = !canEase;
  if (canEase) {
    [...$('gEaseSeg').children].forEach(b => b.setAttribute('aria-pressed', b.dataset.e === (ez ? 'ease' : 'now')));
    const end = plan[plan.length - 1];
    $('gEaseHint').textContent = ez ? `${kc(plan[0].lo)}–${kc(plan[0].hi)} from today, then ${EASE_STEP} kcal ${d > 0 ? 'more' : 'less'} each week until ${kc(lo)}–${kc(hi)} on ${pbDate(end.d)}. Easier on hunger and energy.`
      : `The full change starts today. Ease in moves ${EASE_STEP} kcal a week instead (${plan.length} steps).`;
  }
}
$('gEaseSeg').onclick = e => {
  const b = e.target.closest('[data-e]'); if (!b) return;
  $('gEase').dataset.e = b.dataset.e; haptic(); goalChgShow(+$('tLo').value, +$('tHi').value);
};
function openGoalEdit(open) {
  delete $('pMode').dataset.pending; goalChgReset(); $('gEase').dataset.e = 'now';
  toggleEdit('goalView', 'goalForm', open); $('goalEdit').hidden = open;
  renderSettings(); if (open) renderGoalSuggest();
}
$('goalEdit').onclick = () => openGoalEdit(true);
/* v130: finish an ease now, or keep the range you're on */
function easeEnd(now) {
  const old = { ...S.targets }, e = old.ease; if (!e) return;
  S.targets = noEase({ ...S.targets, ...(now ? { calLo: e.lo, calHi: e.hi } : {}) }); touchMeta(); renderAll(); haptic();
  toast(now ? `Now ${kc(e.lo)}–${kc(e.hi)}` : 'Staying at this range', { label: 'Undo', fn: () => { S.targets = old; touchMeta(); renderAll(); } });
}
$('gEaseNow').onclick = () => easeEnd(true);
$('gEaseStop').onclick = () => easeEnd(false);
$('goalCancel').onclick = () => openGoalEdit(false);
$('pUnits').onclick = e => {
  const b = e.target.closest('[data-v]'); if (!b || b.dataset.v === (S.units || 'imperial')) return;
  S.units = b.dataset.v; touchMeta(); renderAll(); if (tab === 'trends') renderTrends(); haptic();
  toast(metric() ? 'Showing kilograms and centimetres' : 'Showing pounds and inches');
};
$('pScale').onclick = e => {
  const b = e.target.closest('[data-v]'); if (!b || b.dataset.v === scale()) return;
  S.scale = b.dataset.v; delete $('wForm').dataset.editing; touchMeta(); renderAll(); haptic();
  toast({ daily: 'Set to daily weigh-ins', weekly: 'Set to weekly weigh-ins', none: 'No scale: track your waist on Today' }[S.scale]);
};
/* v90: meal times */
var TM = null;      // v102: the off-day part of the form while it's open
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0], WD_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const offDaysTxt = ds => { const a = DAY_ORDER.filter(x => ds.includes(x)); return a.length === 7 ? 'Every day' : a.map(x => WD_SHORT[x]).join(', '); };
function renderTimesOff() {
  $('tmOffSw').setAttribute('aria-checked', String(TM.on)); $('tmOffBox').hidden = !TM.on; $('tmWorkL').hidden = !TM.on;
  $('tmDays').querySelectorAll('[data-v]').forEach(b => b.setAttribute('aria-pressed', String(TM.days.includes(+b.dataset.v))));
}
function openTimesEdit(open) {
  if (open) { const mt = mealTimes(), c = timesCfg(), ot = T4({ ...offDefaults(mt), ...(c.off || {}) });
    $('tmB').value = hmOf(mt.breakfast); $('tmL').value = hmOf(mt.lunch); $('tmD').value = hmOf(mt.dinner); $('tmE').value = hmOf(mt.last); $('tmWarn').hidden = true;
    $('tmB2').value = hmOf(ot.breakfast); $('tmL2').value = hmOf(ot.lunch); $('tmD2').value = hmOf(ot.dinner); $('tmE2').value = hmOf(ot.last);
    TM = { on: offOn(), days: [...offDays()] }; renderTimesOff(); }
  toggleEdit('timesView', 'timesForm', open); $('timesEdit').hidden = open; $('timesHint').hidden = open;
}
$('tmOffSw').onclick = () => { TM.on = !TM.on; haptic(); renderTimesOff(); };
$('tmDays').onclick = e => { const b = e.target.closest('[data-v]'); if (!b) return; const v = +b.dataset.v;
  TM.days = TM.days.includes(v) ? TM.days.filter(x => x !== v) : [...TM.days, v]; haptic(); renderTimesOff(); };
function timesProblem(t) {
  if ([t.breakfast, t.lunch, t.dinner, t.last].some(x => x == null)) return 'Fill in all four times.';
  if (t.breakfast < 4) return 'Breakfast needs to be 4 am or later.';
  if (!(t.breakfast < t.lunch && t.lunch < t.dinner)) return 'Breakfast, lunch and dinner need to be in that order.';
  if (t.last < t.dinner) return 'Your latest meal can’t be before dinner.';
  return '';
}
$('timesEdit').onclick = () => openTimesEdit(true);
$('tmCancel').onclick = () => openTimesEdit(false);
$('tmSave').onclick = () => {
  const t = { breakfast: hOf($('tmB').value), lunch: hOf($('tmL').value), dinner: hOf($('tmD').value), last: hOf($('tmE').value) };
  const c = timesCfg(), nt = { ...t };
  let bad = timesProblem(t);
  if (!bad && TM.on) { const o = { breakfast: hOf($('tmB2').value), lunch: hOf($('tmL2').value), dinner: hOf($('tmD2').value), last: hOf($('tmE2').value) };   // v102
    const ob = timesProblem(o); bad = ob ? `Off days: ${ob[0].toLowerCase()}${ob.slice(1)}` : !TM.days.length ? 'Pick at least one off day.' : '';
    Object.assign(nt, { offOn: true, off: o, offDays: DAY_ORDER.filter(x => TM.days.includes(x)) }); }
  else if (c.off) Object.assign(nt, { offOn: false, off: c.off, offDays: c.offDays || OFF_DAYS_DEF });   // kept, so switching back on brings them back
  if (c.days) nt.days = c.days;
  $('tmWarn').hidden = !bad; $('tmWarn').textContent = bad; if (bad) return;
  S.targets = { ...S.targets, times: nt }; touchMeta(); openTimesEdit(false); renderAll(); haptic(); toast('Meal times saved');
};
/* ---------- v99: FREE DAY (You card, Today line, panel) ---------- */
var FD = null;      // the form while it's open
function freeNextDay(from) {      // the next free day on or after `from` (skipped ones included), within 3 weeks
  for (let ws = weekStart(from), i = 0; i < 4; i++, ws = shift(ws, 7)) { const fi = freeOfWeek(ws, true); if (fi && fi.d >= from) return fi; }
  return null;
}
function freePayTxt(f, T) {
  if (f.pay !== 'budget') return 'Not paid back: the rest of the week stays the same, so that week’s loss is a bit slower.';
  if (!(f.extra > 0)) return `Budgeted: what you eat over ${kc(T.calHi)} comes out of that week’s budget, so the days after have less room.`;
  const c = freeCut(f.extra, 6), lo = Math.max(1200, T.calLo - c);
  return `Budgeted: the other 6 days are about ${kc(c)} kcal less (${kc(lo)}–${kc(Math.max(lo + 100, T.calHi - c))}), so the week still lands on target.`;
}
function renderFreeCard() {
  const card = $('freeCard'); if (!card) return;
  const gain = mode() === 'gain', f = freeCfg(), on = !!(f && f.on), T = S.targets;
  card.hidden = gain && !on;
  const editing = !$('fdayForm').hidden;
  $('fdayEdit').hidden = !on || editing || gain; $('fdayView').hidden = !on || editing; $('fdayStart').hidden = on || editing || gain;
  $('fdayHint').hidden = editing;
  $('fdayHint').textContent = gain ? 'Free days are for Cutting and Maintaining, so yours is paused while you’re Building.'
    : on ? 'Protein stays the same. It counts as on plan in your check-in and History. Skip one from Today any time.'
    : 'Plan a day each week to eat more, so it counts as part of the plan instead of a slip. Protein stays the same.';
  if (!on) return;
  const nx = freeNextDay(todayIso());
  const once = f.every === 0 ? shift(weekStart(f.from), (f.dow + 6) % 7) : null;   // v107: just once
  $('fdayvWhen').textContent = once ? `Just once: ${pbDate(once)}` : `${f.every === 2 ? 'Every other ' : 'Every '}${DAYS_LONG[f.dow]}`;
  $('fdayvExtra').textContent = f.extra > 0 ? `+${kc(f.extra)} kcal (up to ${kc(T.calHi + f.extra)})` : 'No limit';
  const npa = (nx || once) && pbAbout(nx ? nx.d : once);   // v109: that free day is being paid back (a just-once day that's passed too)
  $('fdayvPay').textContent = npa ? `Pay it back, ${npa.n} days` : f.pay === 'budget' ? (f.extra > 0 ? `Other days, ${kc(freeCut(f.extra, 6))} less` : 'The week’s budget') : 'Not paid back';
  $('fdayvNext').textContent = nx ? (nx.skipped ? `${freeWhen(nx.d)} (skipped)` : freeWhen(nx.d)).replace(/^./, c => c.toUpperCase()) : '–';
}
function renderFdForm() {
  const T = S.targets, f = FD;
  [...$('fdayDay').children].forEach(b => b.setAttribute('aria-pressed', +b.dataset.v === f.dow));
  [...$('fdayEvery').children].forEach(b => b.setAttribute('aria-pressed', +b.dataset.v === f.every));
  [...$('fdayExtra').children].forEach(b => b.setAttribute('aria-pressed', +b.dataset.v === f.extra));
  [...$('fdayPay').children].forEach(b => b.setAttribute('aria-pressed', b.dataset.v === f.pay));
  const st = freeStart(f, todayIso()), first = (() => { for (let ws = weekStart(st), i = 0; i < 3; i++, ws = shift(ws, 7)) { const d = shift(ws, (f.dow + 6) % 7);
    if (d >= st && !(f.every === 2 && i % 2)) return d; } return null; })();
  const fpa = first && pbAbout(first);   // v109: a free day you're paying back says so here too
  $('fdayPayHint').textContent = fpa ? `${f.pay === 'budget' ? freePayTxt(f, T) : 'The rest of that week stays the same.'} This one is ${fpa.short}, with Pay it back.` : freePayTxt(f, T);
  $('fdayPrev').innerHTML = `${esc(DAYS_LONG[f.dow])}: <b>${f.extra > 0 ? `up to ${kc(T.calHi + f.extra)} kcal` : 'no calorie limit'}</b>, ${T.protein}g protein.${first ? (f.every === 0 ? ` Just ${esc(freeWhen(first))}.` : ` First one: ${esc(freeWhen(first))}.`) : ''}`;
  $('fdayOff').hidden = !(freeCfg() && freeCfg().on);
}
function openFreeEdit(open) {
  if (open) { const f = freeCfg(); FD = { dow: 6, every: 1, pay: 'budget', extra: 500, ...(f && f.on ? { dow: f.dow, every: f.every, pay: f.pay, extra: f.extra } : {}) }; renderFdForm(); }
  else FD = null;
  $('fdayForm').hidden = !open; replay($(open ? 'fdayForm' : 'freeCard'), 'fade-in'); renderFreeCard();
}
$('fdayStart').onclick = () => { haptic(); openFreeEdit(true); };
$('fdayEdit').onclick = () => openFreeEdit(true);
$('fdayCancel').onclick = () => openFreeEdit(false);
$('fdayForm').onclick = e => {
  const b = e.target.closest('[data-v]'); if (!b || !FD) return;
  const g = b.parentElement.id, v = b.dataset.v;
  if (g === 'fdayDay') FD.dow = +v; else if (g === 'fdayEvery') FD.every = +v; else if (g === 'fdayExtra') FD.extra = +v; else if (g === 'fdayPay') FD.pay = v; else return;
  haptic(); renderFdForm();
};
$('fdaySave').onclick = () => {
  const t = todayIso(), old = freeCfg(), kept = freeKeepPast(t) || {};
  const f = { ...kept, on: true, dow: FD.dow, every: FD.every, pay: FD.pay, extra: FD.extra };
  f.from = freeStart(f, t); f.skip = (f.skip || []).filter(x => x < t);
  if (f.every === 0) { let d = shift(weekStart(f.from), (f.dow + 6) % 7); if (d < f.from) d = shift(d, 7);   // v107: just once, the next one
    if (weekStart(d) > f.from) f.from = weekStart(d); }
  S.targets = { ...S.targets, free: f }; touchMeta(); openFreeEdit(false); renderAll(); haptic();
  toast(f.every === 0 ? `Free day set: ${pbDate(shift(weekStart(f.from), (f.dow + 6) % 7))}` : old && old.on ? 'Free day saved' : `Free day set: ${DAYS_LONG[f.dow]}s`);
};
$('fdayOff').onclick = () => {
  const t = todayIso(), before = S.targets.free, f = freeKeepPast(t);
  S.targets = { ...S.targets, free: { ...f, on: false, from: t } }; touchMeta(); openFreeEdit(false); renderAll(); haptic();
  toast('Free days turned off', { label: 'Undo', fn: () => { S.targets = { ...S.targets, free: before }; touchMeta(); renderAll(); } });
};
/* Today: a line in the hero on a free day, and earlier in a week that has one */
function renderFreeLine() {
  const el = $('fdayLine'); if (!el) return;
  const t = todayIso(), T = dayT(day); let fi = null, txt = '';
  if (T.fday) { fi = T.fday; txt = `<b>✦ Free day</b><span>${fi.extra > 0 ? `up to ${kc(T.calHi)} kcal` : 'no limit, protein still counts'}</span>`; }
  else if (day === t && freeOn()) { const w = freeOfWeek(weekStart(t));
    if (w && w.d > t) { fi = w; txt = `<b>Free day ${esc(DAY_SHORT(w.d))}</b><span>${T.pays ? `${kc(w.cut)} kcal less today` : w.extra > 0 ? `+${kc(w.extra)} kcal` : 'no limit'}</span>`; } }
  el.hidden = !fi; if (!fi) return;
  el.dataset.fd = fi.d; $('fdayLineT').innerHTML = txt;
}
$('fdayLine').onclick = () => { haptic(); openFreeDay($('fdayLine').dataset.fd); };
function openFreeDay(d) {
  const t = todayIso(), fi = freeOfWeek(weekStart(d), true), T = S.targets;
  if (!fi || fi.d !== d) return;
  const cutTxt = fi.cut ? `The other days of that week are ${kc(fi.cut)} kcal less (${kc(Math.max(1200, T.calLo - fi.cut))}–${kc(Math.max(Math.max(1200, T.calLo - fi.cut) + 100, T.calHi - fi.cut))}) to pay for it, so the week still lands on target.`
    : fi.pay === 'budget' ? `Paid for by the week’s budget: what you eat over ${kc(T.calHi)} comes out of the room for the days after.`
    : 'Not paid back: the rest of the week stays the same, so that week’s loss is a bit slower.';
  const pba = pbAbout(d), payTxt = pba ? pba.long : esc(cutTxt);   // v108: a pay-back on this free day says so
  const can = !fi.past && d >= t;
  openSheet('Free day', `
    <p class="fd-p" id="fdaypWhat"><b id="fdaypWhen">${esc(freeWhen(d).replace(/^./, c => c.toUpperCase()))}${fi.skipped ? ' (skipped)' : ''}</b><br>${fi.extra > 0 ? `Your calories go up by ${kc(fi.extra)}, to ${kc(T.calLo)}–${kc(T.calHi + fi.extra)}.` : 'No calorie limit.'} Protein stays at ${T.protein}g, so get it in first.</p>
    <p class="hint" id="fdaypPay">${payTxt}</p>
    <p class="hint">It counts as on plan in your check-in and History. If the scale is up the next morning, that's water and salt from the extra food, not fat; it settles in 2–3 days.</p>
    ${can ? (fi.skipped ? '<button class="btn" id="fdayBack" type="button">Bring it back</button>' : '<button class="btn ghost" id="fdaySkip" type="button">Skip this free day</button>') : ''}
    <button class="linkbtn" id="fdaySet" type="button">Change free day settings</button>`);
  const setSkip = on => { const f = freeCfg(); S.targets = { ...S.targets, free: { ...f, skip: on ? [...new Set([...(f.skip || []), d])] : (f.skip || []).filter(x => x !== d) } }; touchMeta(); renderAll(); };
  if ($('fdaySkip')) $('fdaySkip').onclick = () => { setSkip(true); closeSheet(); haptic(); toast('Free day skipped', { label: 'Undo', fn: () => setSkip(false) }); };
  if ($('fdayBack')) $('fdayBack').onclick = () => { setSkip(false); closeSheet(); haptic(); toast('Free day is back'); };
  $('fdaySet').onclick = () => { closeSheet(); showTab('you'); openFreeEdit(true); setTimeout(() => $('freeCard').scrollIntoView({ behavior: REDUCED ? 'auto' : 'smooth', block: 'start' }), 380); };
}
/* ---------- v107: PAY IT BACK (Today line, panel) ---------- */
function pbDate(d) { return parseIso(d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }); }
function pbWhen(d) { return freeWhen(d).replace(/^./, c => c.toUpperCase()); }
function renderPbLine() {
  const el = $('pbLine'); if (!el) return;
  const t = todayIso(), T = dayT(day); let txt = '', d = null;
  if (T.pbDay) { d = T.pbDay.p.d; const lastDay = day === t && T.pbDay.p.stop === shift(t, 1);   // v117: stopped from tomorrow
    txt = `<b>${lastDay ? 'Stopped' : 'Paying back'}</b><span>${lastDay ? `${kc(T.pbDay.eff)} less, last day` : `${kc(T.pbDay.eff)} kcal less ${day === t ? 'today' : 'that day'}`}</span>`; }
  else if (T.pbOver) { const p = T.pbOver, s = pbSched(p); d = p.d;
    if (p.stop && s.left > 0.5) txt = `<b>Pay-back stopped</b><span>${kc(s.over - s.left)} of ${kc(s.over)}</span>`;
    else if (!s.end || s.end < t) txt = `<b>Paid back ✓</b><span>${kc(s.over)} kcal</span>`;
    else txt = `<b>Paying it back</b><span>until ${esc(daysBetween(t, s.end) <= 6 ? DAY_NAME(s.end) : parseIso(s.end).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</span>`; }
  else { const o = pbOffer(day); if (o) { d = o.d; txt = `<b>Pay it back</b><span>${kc(o.over)} kcal over</span>`; }
    else if (day === t) { const p = pbRecentStop(); if (p) { d = p.d; txt = `<b>Pay-back stopped</b><span>Resume?</span>`; } } }   // v134
  el.hidden = !d; if (!d) return;
  el.dataset.pd = d; $('pbLineT').innerHTML = txt;
}
$('pbLine').onclick = () => { haptic(); openPayback($('pbLine').dataset.pd); };
var PB = null;   // the panel's pick while it's open
/* v134: under a stopped pay-back, what starting it again would do, and the button (or why it can't) */
function pbResumeHtml(p) {
  if (!p || !p.stop || mode() === 'gain') return '';
  const s = pbSched(p); if (!(s.left > 0.5)) return '';
  const other = pbActive();
  if (other && other !== p) return `<p class="hint" id="pbResumeHint">You’re paying back ${esc(DAY_NAME(other.d))} now. This one can start again once that’s done.</p>`;
  if (!pbCanResume(p)) return '';
  const r = pbSched(pbResumed(p)), st = pbStartDay(), days = Object.keys(r.days).filter(x => x >= st), first = r.days[days[0]], T = S.targets;
  return `<p class="hint" id="pbResumeHint">Stopped by mistake? ${kc(s.left)} kcal are left. Keep paying it back: about ${kc(r.cut)} kcal less a day (${kc(first.lo)}–${kc(first.hi)}) from ${st === todayIso() ? 'today' : 'tomorrow'}, back to ${kc(T.calLo)}–${kc(T.calHi)} on ${esc(pbDate(shift(r.end, 1)))}.</p><button class="btn" id="pbResume" type="button">Keep paying it back</button>`;
}
function pbOptions(over) {
  const room = pbRoom(); if (room <= 0) return [];
  const min = Math.max(1, Math.ceil(over / room));
  if (min >= PB_MAX) return [PB_MAX];
  return [...new Set([min, 5, 7, 10, 14].filter(n => n >= min))].sort((a, b) => a - b).slice(0, 4);
}
function openPayback(d) {
  const t = todayIso(), T = S.targets, mine = pbList().find(p => p.d === d) || (pbFor(d) || {}).p;
  const range = `${kc(T.calLo)}–${kc(T.calHi)}`, rule = `A day you go over the lower range adds to what’s left; days under don’t count extra. It never goes below ${kc(pbFloor())} kcal, so protein still fits.`;
  if (mine) {   // already set up: how it's going
    const s = pbSched(mine), done = !s.end || s.end < t, first = Object.values(s.days)[0];
    const now = s.days[t], ahead = Object.keys(s.days).filter(x => x >= t).length;
    openSheet('Pay it back', `
      <p class="fd-p" id="pbWhat"><b>${esc(pbWhen(mine.d))}: ${kc(s.over)} kcal over.</b><br>${done ? (mine.stop && s.left > 0.5 ? `Stopped with ${kc(s.over - s.left)} kcal paid back.` : `Paid back. You’re on your usual ${range} again.`)
        : `Being paid back at ${kc(s.cut)} kcal less a day${first ? ` (${kc(first.lo)}–${kc(first.hi)})` : ''}.`}</p>
      ${done ? '' : `<p class="hint" id="pbProg">Paid so far: ${kc(Math.max(0, s.paid))} of ${kc(s.over)} kcal. ${now ? `Today: ${kc(now.lo)}–${kc(now.hi)}. ` : ''}${ahead} day${ahead === 1 ? '' : 's'} to go; back to ${range} on ${esc(pbDate(shift(s.end, 1)))}.</p>`}
      ${done ? '' : mine.stop ? `<p class="hint" id="pbStopped">Stopped. ${esc(pbStopTxt(mine))}</p>` : `<p class="hint">${esc(rule)}</p><button class="btn ghost" id="pbStop" type="button">Stop paying it back</button>`}
      ${pbResumeHtml(mine)}`);
    if ($('pbResume')) $('pbResume').onclick = () => {
      const before = S.targets.payback, upd = pbResumed(mine), st = pbStartDay();
      S.targets = { ...S.targets, payback: pbList().map(p => p === mine ? upd : p) }; touchMeta(); closeSheet(); renderAll(); haptic();
      const r = st === t && pbSched(upd).days[t];
      toast(r ? `Back on. Today: ${kc(r.lo)}–${kc(r.hi)}` : 'Paying it back from tomorrow', { label: 'Undo', fn: () => { S.targets = { ...S.targets, payback: before }; touchMeta(); renderAll(); } });
    };
    if ($('pbStop')) $('pbStop').onclick = () => {
      /* v117 (Kan, 13 Nov, 8 pm: "Nothing happened it still says paying back"): today stops too while there's still eating ahead (before
         your latest meal time, or nothing logged yet). After it, today is done, so it stays and the pay-back ends from tomorrow, and says so. */
      const before = S.targets.payback, todayToo = s.days[t] && (!dayTotals(t) || nowH() < dayTimes(t).last), stop = todayToo ? t : shift(t, s.days[t] ? 1 : 0);
      const upd = { ...mine, stop: mine.from > stop ? mine.from : stop };
      S.targets = { ...S.targets, payback: pbList().map(p => p === mine ? upd : p) }; touchMeta(); closeSheet(); renderAll(); haptic();
      toast(upd.stop <= t ? `Stopped. Today: ${kc(dayT(t).calLo)}–${kc(dayT(t).calHi)}` : upd.stop === shift(t, 1) ? 'Stopped from tomorrow' : 'Stopped paying it back', { label: 'Undo', fn: () => { S.targets = { ...S.targets, payback: before }; touchMeta(); renderAll(); } });
    };
    return;
  }
  const o = pbOffer(d); if (!o) return;
  const opts = pbOptions(o.over), from = d < t ? t : shift(d, 1);
  PB = { n: opts.includes(7) ? 7 : opts[0] };
  openSheet('Pay it back', `
    <p class="fd-p" id="pbWhat"><b>${esc(pbWhen(d))}: ${kc(o.over)} kcal over ${(fd => fd ? (fd.extra > 0 ? `your free day top of ${kc(o.top)}` : `your usual ${kc(o.top)} top`) : `your ${kc(o.top)} top`)(freeT(d).fday)}.</b><br>Spread it over the next few days so your weeks still land on target. Protein stays at ${T.protein}g.</p>
    ${opts.length ? `<div class="ob-label">Over how many days</div><div class="seg2" id="pbDays" role="group" aria-label="Over how many days">${opts.map(n => `<button type="button" data-n="${n}">${n} days</button>`).join('')}</div>
    <p class="fd-prev" id="pbPrev"></p><p class="hint">${esc(rule)}</p><button class="btn" id="pbSave" type="button">Pay it back</button>`
    : `<p class="hint" id="pbPrev">Your range already starts near the lowest it should go (${kc(pbFloor())} kcal), so there’s no room to pay it back. Your weekly budget still counts it.</p>`}`);
  if (!opts.length) return;
  const draw = () => {
    [...$('pbDays').children].forEach(b => b.setAttribute('aria-pressed', +b.dataset.n === PB.n));
    const s = pbSched({ d, n: PB.n, from }), first = Object.values(s.days)[0];
    $('pbPrev').innerHTML = first ? `About <b>${kc(s.cut)} kcal less a day</b> (${kc(first.lo)}–${kc(first.hi)}) for ${Object.keys(s.days).length} days, starting ${esc(freeWhen(from))}. Back to ${range} on ${esc(pbDate(shift(s.end, 1)))}.` : '';
  };
  $('pbDays').onclick = e => { const b = e.target.closest('[data-n]'); if (!b) return; PB.n = +b.dataset.n; haptic(); draw(); };
  draw();
  $('pbSave').onclick = () => {
    const before = S.targets.payback, item = { d, n: PB.n, from, over: o.over };
    S.targets = { ...S.targets, payback: [...pbList().filter(p => p.d !== d), item].slice(-PB_KEEP) }; touchMeta(); closeSheet(); renderAll(); haptic();
    toast(`Paying it back over ${PB.n} days`, { label: 'Undo', fn: () => { S.targets = { ...S.targets, payback: before }; if (before === undefined) { S.targets = { ...S.targets }; delete S.targets.payback; } touchMeta(); renderAll(); } });
  };
}
/* ---------- v91: NOTIFICATIONS ----------
   Alerts come from a small free Supabase function (server/cutlog-alerts in the project), which acts as the alarm clock:
   Firebase's free plan can't run anything on a schedule. Cut Log's data stays in Firebase. Each phone that turns alerts on
   sends that function: where to send pushes, its time zone, meal times, weigh-in setting, which alerts are on, and a short
   note for today (calories, protein, meals logged, weighed in). Settings for alerts are per phone (localStorage
   cutlog.push), never in saved data. Needs Cloud sync sign-in (the function checks the Firebase sign-in). */
var ALERTS_URL = window.CUTLOG_ALERTS_URL ?? 'https://mwgbphjchwmbvsyhkulu.supabase.co/functions/v1/cutlog-alerts';   // Supabase project cutlog-alerts. var: render functions can run before this line on launch           // set to the Supabase function's address once it exists
var PUSH_KEY = 'cutlog.push', PUSH_STALE = 6 * 36e5, PUSH_WAIT = 2500;
const ALERT_DEF = { breakfast: false, lunch: true, dinner: true, last: true, weigh: true, weighT: 7.5, weighDay: 1, checkin: false };
const ALERT_ROWS = [['lunch', 'Lunch check'], ['dinner', 'Dinner check'], ['last', 'Last call'], ['weigh', 'Weigh-in reminder'], ['breakfast', 'Breakfast check'], ['checkin', 'Monday check-in']];
const DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function pushState() { try { return JSON.parse(localStorage.getItem(PUSH_KEY)) || {}; } catch (e) { return {}; } }
function pushSave(o) { try { localStorage.setItem(PUSH_KEY, JSON.stringify({ ...pushState(), ...o })); } catch (e) {} }
const alertPrefs = () => ({ ...ALERT_DEF, ...(pushState().prefs || {}) });
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => navigator.standalone === true || !!window.matchMedia?.('(display-mode: standalone)').matches;
const pushCan = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const keyBytes = s => { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)); return Uint8Array.from(b, c => c.charCodeAt(0)); };
var PUSH_SLOT = null;          // a lunch alert opens search with Lunch picked (cleared when the panel closes)
var alertBusy = false, alertTimer = null;
// When each alert goes, in words, from the meal times (same rules as the alarm clock: 45 min after, 30 min before)
function alertWhen(k) {
  const mt = mealTimes(), lastAt = mt.last - 0.5, p = alertPrefs();
  if (k === 'last') return `${hourText(lastAt)}, with what's left for today`;
  if (k === 'checkin') return 'Monday at 9:00 AM';
  if (k === 'weigh') return scale() === 'weekly' ? `${DAYS_LONG[p.weighDay]} at ${hourText(p.weighT)}, if you haven't weighed in` : `Every morning at ${hourText(p.weighT)}, if you haven't weighed in`;
  const at = mt[k] + 0.75;
  if (k === 'dinner' && p.last && at >= lastAt - 0.5) return `If dinner isn't logged, the ${hourText(lastAt)} last call says so`;
  return `If ${k} isn't logged by ${hourText(at)}`;
}
// Today's note for the alarm clock: only numbers, no food names
function alertStatus() {
  const t = todayIso(), es = entriesFor(t), tot = dayTotals(t) || { kcal: 0, pro: 0 };
  return { d: t, kcal: Math.round(tot.kcal), pro: Math.round(tot.pro), calHi: dayTf(t).calHi, protein: S.targets.protein,   // v99: a free day's own top
    slots: [...new Set(es.map(slotOf))], weighed: S.weights[t] != null };
}
function alertBody() {
  return { tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Toronto', prefs: alertPrefs(), times: dayTimes(todayIso()), scale: scale(), status: alertStatus() };
}
async function alertCall(body, ms = 15000) {
  const tok = await Promise.race([Sync.user.getIdToken(), new Promise((_, no) => setTimeout(() => no(new Error('sign-in timeout')), 8000))]);
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(ALERTS_URL, { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });
    let j = {}; try { j = await r.json(); } catch (e) {}
    return { status: r.status, ...j };
  } finally { clearTimeout(t); }
}
async function swReg() {
  return Promise.race([navigator.serviceWorker.ready, new Promise((_, no) => setTimeout(() => no(new Error('no service worker')), 6000))]);
}
async function alertsOn() {
  if (alertBusy) return; alertBusy = true; renderAlerts();
  try {
    const perm = await Notification.requestPermission();      // must come first, straight from the tap (iPhone)
    if (perm !== 'granted') { pushSave({ on: false }); toast(perm === 'denied' ? 'Notifications are blocked for Cut Log' : 'Notifications not turned on'); return; }
    const reg = await swReg();
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const r = await fetch(ALERTS_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'key' }) });
      const { key } = await r.json(); if (!key) throw new Error('no key');
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
    }
    const body = alertBody(), j = await alertCall({ action: 'save', sub: sub.toJSON(), ...body });
    if (j.status !== 200) throw new Error('save ' + j.status);
    pushSave({ on: true, ep: sub.endpoint, sig: JSON.stringify(body), sentAt: Date.now(), okAt: Date.now(), failAt: 0 });
    haptic(); toast('Notifications on');
  } catch (e) {
    console.warn('Cut Log alerts:', e);
    toast(/sign-in/.test(e?.message) ? 'Couldn’t check your sign-in. Try again.' : 'Couldn’t turn notifications on. Try again.');
  } finally { alertBusy = false; renderAlerts(); }
}
async function alertsOff() {
  const ps = pushState(); pushSave({ on: false, sig: '' }); renderAlerts(); haptic(); toast('Notifications off on this phone');
  try { if (Sync.user && ps.ep) await alertCall({ action: 'remove', endpoint: ps.ep }); } catch (e) {}
  try { const sub = await (await swReg()).pushManager.getSubscription(); if (sub) await sub.unsubscribe(); } catch (e) {}
}
async function alertsTest() {
  const ps = pushState(); if (!ps.on || alertBusy) return;
  toast('Sending in 5 seconds. You can leave the app.'); haptic();
  try {
    const j = await alertCall({ action: 'test', endpoint: ps.ep }, 30000);
    if (j.gone) { pushSave({ on: false }); renderAlerts(); toast('Alerts were reset. Turn them on again.'); }
    else if (!j.ok) toast('The test didn’t go through. Try again later.');
  } catch (e) { toast('Couldn’t reach the alert server.'); }
}
// Keeps the alarm clock's copy current: after changes (a few seconds later), and at least every 6 hours the app is used
function alertsKick() { if (ALERTS_URL && pushState().on) { clearTimeout(alertTimer); alertTimer = setTimeout(() => safe(alertsSync), PUSH_WAIT); } }
async function alertsSync(force) {
  const ps = pushState(); if (!ps.on || !ALERTS_URL || !Sync.user || alertBusy) return;
  const body = alertBody(), sig = JSON.stringify(body);
  if (!force && sig === ps.sig && Date.now() - (ps.sentAt || 0) < PUSH_STALE) return;
  try {
    const j = await alertCall({ action: 'status', endpoint: ps.ep, ...body });
    if (j.status === 200) pushSave({ sig, sentAt: Date.now(), okAt: Date.now(), failAt: 0 });
    else if (j.gone) {                       // the alarm clock lost this phone (Apple reset it, or it was removed): sign up again quietly
      const sub = Notification.permission === 'granted' && await (await swReg()).pushManager.getSubscription();
      const k = sub && await alertCall({ action: 'save', sub: sub.toJSON(), ...body });
      if (k && k.status === 200) pushSave({ ep: sub.endpoint, sig, sentAt: Date.now(), okAt: Date.now(), failAt: 0 });
      else { pushSave({ on: false }); renderAlerts(); }
    } else pushSave({ failAt: Date.now() });
  } catch (e) { pushSave({ failAt: Date.now() }); }
  if ($('notifCard') && tab === 'you') renderAlerts();
}
function renderAlerts() {
  const card = $('notifCard'); card.hidden = !ALERTS_URL; if (!ALERTS_URL) return;
  const ps = pushState(), on = !!ps.on, p = alertPrefs();
  let text = '', btn = false;
  if (!pushCan()) text = isIOS() && !standalone() ? 'To get alerts, add Cut Log to your Home Screen (Share, then Add to Home Screen) and open it from there.' : 'This browser can’t show notifications from Cut Log.';
  else if (!Sync.user) text = 'Sign in under Account and sync first. Alerts use your account to know your meal times and what you’ve logged.';
  else if (!on && Notification.permission === 'denied') text = 'Notifications are blocked for Cut Log. Turn them on in your phone’s Settings, under Notifications, then come back here.';
  else if (!on) { text = 'Get a nudge when you forget to log a meal, before your latest meal, and for weigh-ins. Meal checks only come when that meal isn’t logged yet.'; btn = true; }
  else text = 'On for this phone. Meal checks only come when that meal isn’t logged yet.';
  $('ntText').textContent = text;
  $('ntOn').hidden = !btn; $('ntOn').disabled = alertBusy; $('ntOn').textContent = alertBusy ? 'Turning on…' : 'Turn on notifications';
  $('ntState').textContent = on ? 'On' : '';
  const show = on && pushCan() && !!Sync.user;
  $('ntList').hidden = $('ntFoot').hidden = !show;
  const stale = show && ps.failAt && Date.now() - (ps.okAt || 0) > 2 * 864e5;
  $('ntWarn').hidden = !stale;
  if (stale) $('ntWarn').textContent = `Couldn’t reach the alert server since ${shortDate(isoOf(new Date(ps.okAt || ps.failAt)))}. Alerts may be paused until it’s back.`;
  if (!show) return;
  const rows = ALERT_ROWS.filter(([k]) => k !== 'weigh' || scale() !== 'none');
  /* v93: never rebuild the list under a box that's being changed. On iPhone the time wheel sends a change each time it settles,
     and rebuilding the list replaced the box, which closed the wheel while Kan was still picking a time. Only the texts update. */
  const busy = document.activeElement, editing = busy && /^(INPUT|SELECT)$/.test(busy.tagName) && $('ntList').contains(busy);
  if (editing && rows.every(([k]) => $('ntW-' + k))) { rows.forEach(([k]) => { $('ntW-' + k).textContent = alertWhen(k); }); return; }
  $('ntList').innerHTML = rows.map(([k, name]) => `<div class="nt-row"><span class="nt-t"><b>${name}</b><small id="ntW-${k}">${esc(alertWhen(k))}</small></span><button type="button" class="nt-sw" role="switch" data-nt="${k}" aria-checked="${!!p[k]}" aria-label="${name}"></button></div>`
    + (k === 'weigh' && p.weigh ? `<div class="nt-weigh" id="ntWeigh"><label>Time<input type="time" id="ntWT" step="900" value="${hmOf(p.weighT)}"></label>${scale() === 'weekly' ? `<label>Day<select id="ntWD">${DAYS_LONG.map((d, i) => `<option value="${i}"${i === p.weighDay ? ' selected' : ''}>${d}</option>`).join('')}</select></label>` : ''}</div>` : '')).join('');
}
const isoOf = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function setAlertPref(patch) { pushSave({ prefs: { ...alertPrefs(), ...patch } }); renderAlerts(); alertsKick(); }
$('ntOn').onclick = alertsOn;
$('ntOff').onclick = alertsOff;
$('ntTest').onclick = alertsTest;
$('ntList').onclick = e => {
  const b = e.target.closest('[data-nt]'); if (!b) return;
  const k = b.dataset.nt, v = b.getAttribute('aria-checked') !== 'true';
  setAlertPref({ [k]: v }); haptic();
};
$('ntList').onchange = e => {
  if (e.target.id === 'ntWT') { const h = hOf(e.target.value); if (h != null && h >= 3 && h <= 14) setAlertPref({ weighT: h }); }   // v93: a time out of range is only refused once you're done picking
  if (e.target.id === 'ntWD') setAlertPref({ weighDay: +e.target.value });
};
$('ntList').addEventListener('focusout', e => {
  if (e.target.id !== 'ntWT') return;
  const h = hOf(e.target.value);
  if (!(h != null && h >= 3 && h <= 14)) toast('Pick a time between 3 AM and 2 PM');
  setTimeout(() => safe(renderAlerts), 0);    // the box shows the saved time again
});
// Opening the app from an alert: ./?open=log&slot=lunch | plan | weigh | checkin
function alertOpen(what, slot) {
  if (!S.onboarded || !what) return;
  if (SH.open) closeSheet();
  day = todayIso();
  if (what === 'checkin') { showTab('trends'); setTimeout(() => $('ciCard')?.scrollIntoView({ block: 'start', behavior: REDUCED ? 'auto' : 'smooth' }), 350); return; }
  showTab('today'); renderAll();
  if (what === 'log') { if (['breakfast', 'lunch', 'dinner'].includes(slot)) PUSH_SLOT = { slot, until: Date.now() + 15 * 6e4 }; setTimeout(() => safe(openSearch), 350); }
  else if (what === 'plan') setTimeout(() => safe(() => { if (!$('planBtn').hidden) openPlan(); }), 350);
  else if (what === 'weigh') setTimeout(() => { $('wForm').closest('.card').scrollIntoView({ block: 'center', behavior: REDUCED ? 'auto' : 'smooth' }); if (!$('wForm').hidden) $('wIn').focus({ preventScroll: true }); }, 350);
}
const ALERT_LAUNCH = (() => { const q = new URLSearchParams(location.search), o = q.get('open'); if (!o) return null; try { history.replaceState(null, '', location.pathname); } catch (e) {} return { what: o, slot: q.get('slot') }; })();
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', e => { if (e.data?.cutlog === 'open') safe(() => alertOpen(e.data.open, e.data.slot)); });
$('pMode').onclick = e => {
  const b = e.target.closest('[data-v]'); if (!b) return;
  $('pMode').dataset.pending = b.dataset.v; haptic();
  [...$('pMode').children].forEach(c => c.setAttribute('aria-pressed', c === b));
  $('pModeHint').textContent = MODE_HINT[b.dataset.v];
  renderGoalSuggest();
};
$('copyBtn').onclick = openCopy;
function slideDay(dir) {
  ['.rings', '#status', '#rows', '#dayLabel'].forEach(s => { const el = document.querySelector(s); el.classList.remove('from-left', 'from-right'); replay(el, dir < 0 ? 'from-left' : 'from-right'); });
  haptic();
}
$('prev').onclick = () => { day = shift(day, -1); renderDay(); renderTotals(); renderRows(); slideDay(-1); };
$('next').onclick = () => { if (day < todayIso()) { day = shift(day, 1); renderDay(); renderTotals(); renderRows(); slideDay(1); } };
$('rows').onclick = e => {
  if (LP.fired) { LP.fired = false; return; }   // v142: the tap that ends a press and hold doesn't also open the food
  const sm = e.target.closest('[data-sm]'); if (sm) { haptic(); sameAsLog(sm.dataset.sm); return; }   // v142: Same as yesterday
  const gb = e.target.closest('[data-grp]'); if (gb) { haptic(); openGroup(gb.dataset.grp); return; }   // v127
  const mi = e.target.closest('[data-mi]'); if (mi) { haptic(); openMealInfo(mi.dataset.mi); return; }   // v114: what's in a logged meal
  const r = e.target.closest('.row[data-id]'); if (!r) return;
  const en = entriesFor(day).find(z => z.id === r.dataset.id); if (!en) return;
  openAmount(entryFood(en), en.food ? { qty: en.qty, unit: en.unit, oil: en.oil, adds: en.adds } : { qty: 1, unit: 'serving' }, { editId: en.id });
};
$('wSave').onclick = () => {
  const v = fromW(parseFloat($('wIn').value)), t = todayIso(), f = $('wForm');
  if (!(v >= 80 && v <= 500)) { toast(`Enter your weight in ${metric() ? 'kilograms' : 'pounds'}.`); return; }
  let d = !$('wDateWrap').hidden && $('wDate').value ? $('wDate').value : (f.dataset.editing === '1' && f.dataset.date) || t;
  if (d > t) { toast("That date hasn't happened yet."); return; }
  if (daysBetween(d, t) > 90) { toast('Pick a date within the last 3 months.'); return; }
  S.weights[d] = rW(v); touchDay(d);
  delete f.dataset.editing; $('wDateWrap').hidden = true; $('wDateBtn').hidden = false; $('wIn').blur(); $('wIn').value = '';
  renderWeights();
  replay($('wDone'), 'done-in'); replay($('avg7'), 'pop'); haptic(); toast(d === t ? 'Weigh-in saved' : `Saved for ${shortDate(d)}`);
};
$('wIn').addEventListener('keydown', e => { if (e.key === 'Enter') $('wSave').click(); });
$('wEdit').onclick = () => {
  const f = $('wForm'), d = f.dataset.date || todayIso();
  f.dataset.editing = '1'; renderWeights();
  if (d !== todayIso()) { $('wDateWrap').hidden = false; $('wDateBtn').hidden = true; $('wDate').value = d; }
  replay(f, 'fade-in'); $('wIn').focus(); $('wIn').select();
};
$('wDateBtn').onclick = () => {
  const t = todayIso();
  $('wDate').max = t; $('wDate').min = shift(t, -90); $('wDate').value = shift(t, -1);
  $('wDateWrap').hidden = false; $('wDateBtn').hidden = true; replay($('wDateWrap'), 'fade-in');
};
$('haveScale').onclick = () => { $('wForm').dataset.editing = '1'; $('wForm').dataset.date = todayIso(); renderWeights(); $('wIn').focus(); };
/* ---------- waist ---------- */
function waistArr() { return Object.entries(S.waist || {}).map(([date, v]) => ({ date, v: +v })).sort((a, b) => (a.date < b.date ? -1 : 1)); }
const WAIST_EVERY = 14;
const fmtIn = v => metric() ? `${fL(v)} cm` : `${fL(v)}″`;
function renderWaist() {
  const z = waistArr(), t = todayIso(), f = $('zForm');
  const last = z[z.length - 1], first = z[0], editing = f.dataset.editing === '1', fresh = f.dataset.fresh === '1';
  const logged = !!last && !editing && !fresh && daysBetween(last.date, t) < WAIST_EVERY;
  f.hidden = logged; $('zDone').hidden = !logged;
  const bf = bfSet(); $('zBf').hidden = !bf || logged; $('zHip').hidden = bf?.sex !== 'female';   // v151: body fat
  if (bf && !logged && ![$('zNeck'), $('zHip')].includes(document.activeElement)) {
    const d0 = editing && last ? last.date : null;
    $('zNeck').value = d0 && bf.neck?.[d0] != null ? fL(bf.neck[d0]) : ''; $('zHip').value = d0 && bf.hip?.[d0] != null ? fL(bf.hip[d0]) : '';
    $('zNeck').placeholder = `Neck, below the Adam's apple (${lU()})`; $('zHip').placeholder = `Hips, at the widest part (${lU()})`;
  }
  if (logged) {
    $('zNum').textContent = fL(last.v);
    $('zTag').textContent = last.date === t ? 'Logged today' : `Measured ${shortDate(last.date)}`;
    const prev = z[z.length - 2], dl = $('zDelta'); dl.className = 'wdone-delta';
    if (prev) {
      const x = last.v - prev.v, days = daysBetween(prev.date, last.date);
      dl.textContent = Math.abs(x) < 0.01 ? `Same as ${days} days before` : `${x > 0 ? '+' : '−'}${fmtIn(Math.abs(x))} vs ${days} days before`;
      if (mode() === 'lose' && Math.abs(x) >= 0.01) dl.classList.add(x < 0 ? 'good' : 'bad');
    } else dl.textContent = 'Your first measurement. Check again in two weeks.';
    const nd = shift(last.date, WAIST_EVERY);
    $('zNext').textContent = `Next check: ${shortDate(nd)}`;
    $('zNew').hidden = last.date === t;
  } else if (document.activeElement !== $('zIn')) {
    $('zIn').value = editing && last ? fL(last.v) : '';
  }
  $('zStats').hidden = z.length < 2;
  $('zStart').textContent = first ? fmtIn(first.v) : '–';
  const c = $('zChg'); c.className = 'v';
  if (z.length >= 2) { const x = last.v - first.v; c.textContent = Math.abs(x) < 0.01 ? '0″' : `${x > 0 ? '+' : '−'}${fmtIn(Math.abs(x))}`;
    if (mode() === 'lose' && Math.abs(x) >= 0.01) c.classList.add(x < 0 ? 'good' : 'bad'); }
  else c.textContent = '–';
  $('zCount').textContent = `${z.length}×`;
  const due = last && !logged && !editing && !fresh;
  $('zHint').textContent = due ? `Time for your next measurement. It's been ${daysBetween(last.date, t)} days.`
    : scale() === 'none' ? 'Measure at your belly button, relaxed, every two weeks. A shrinking waist is one of the clearest signs of fat loss.'
    : 'Measure at your belly button, relaxed, every two weeks. Waist going down while your weight holds steady means fat loss, not muscle loss.';
}
$('zSave').onclick = () => {
  const v = parseFloat($('zIn').value), t = todayIso(), f = $('zForm');   // entered in inches or cm
  if (!(fromL(v) >= 15 && fromL(v) <= 80)) { toast(`Enter your waist in ${metric() ? 'centimetres' : 'inches'}.`); return; }
  const z = waistArr(), d = f.dataset.editing === '1' && z.length ? z[z.length - 1].date : t;
  /* v151: the neck (and hips for women) for body fat, optional; checked before anything is saved */
  const bf = bfSet(), nk = $('zNeck').value.trim(), hp = $('zHip').value.trim(), nI = fromL(parseFloat(nk)), hI = fromL(parseFloat(hp));
  if (bf && nk && !(nI >= 8 && nI <= 30)) { toast(`Enter your neck in ${metric() ? 'centimetres' : 'inches'}.`); return; }
  if (bf?.sex === 'female' && hp && !(hI >= 20 && hI <= 80)) { toast(`Enter your hips in ${metric() ? 'centimetres' : 'inches'}.`); return; }
  S.waist[d] = metric() ? Math.round(fromL(v) * 100) / 100 : Math.round(v * 4) / 4; touchDay(d);
  if (bf) { const rd = x => metric() ? Math.round(x * 100) / 100 : Math.round(x * 4) / 4;
    bf.neck ||= {}; bf.hip ||= {};
    if (nk) bf.neck[d] = rd(nI); else delete bf.neck[d];
    if (bf.sex === 'female') { if (hp) bf.hip[d] = rd(hI); else delete bf.hip[d]; }
    $('zNeck').value = ''; $('zHip').value = ''; touchMeta(); }
  delete f.dataset.editing; delete f.dataset.fresh; $('zIn').value = ''; $('zIn').blur();
  renderWaist(); replay($('zDone'), 'done-in'); haptic(); toast('Waist saved');
};
$('zEdit').onclick = () => { $('zForm').dataset.editing = '1'; renderWaist(); replay($('zForm'), 'fade-in'); $('zIn').focus(); $('zIn').select(); };
$('zNew').onclick = () => { $('zForm').dataset.fresh = '1'; renderWaist(); replay($('zForm'), 'fade-in'); $('zIn').focus(); };
$('zIn').addEventListener('keydown', e => { if (e.key === 'Enter') $('zSave').click(); });
['zNeck', 'zHip'].forEach(id => $(id).addEventListener('keydown', e => { if (e.key === 'Enter') $('zSave').click(); }));
/* ---------- v151: BODY FAT (Kan, 15 Dec 2026: "Is there a way to know my body fat percentage from my measurements? And can we
   incorporate that into the app?"). He chose: the US Navy tape formula as the number, the waist-only RFM only as a backup when no neck
   was measured, height saved and synced, and the result on Trends (a neck box in the Waist card, only once body fat is on).
   Stored inside S.targets (syncs with the targets; nothing new at the top level): body = {h (height, inches), sex ('male'|'female'),
   neck: {date: inches}, hip: {date: inches} (women)}. Waist stays where it was (S.waist). Everything else is worked out when shown.
   Navy (inches, log10): men 86.010·log(waist − neck) − 70.041·log(height) + 36.76; women 163.205·log(waist + hips − neck)
   − 97.684·log(height) − 78.387. RFM: men 64 − 20 × height ÷ waist, women 76 − 20 × height ÷ waist. A waist reading uses the latest neck
   (and hips) measured on or before it within BF_NECK_DAYS. Fat and lean weight use the average weigh-in within 3 days of it. */
const BF_NECK_DAYS = 60;
const bfSet = () => { const b = S.targets?.body; return b && b.h >= 48 && b.h <= 90 && (b.sex === 'male' || b.sex === 'female') ? b : null; };
function bfNear(map, d, days) {
  let best = null;
  Object.entries(map || {}).forEach(([k, v]) => { if (k <= d && daysBetween(k, d) <= days && (!best || k > best[0])) best = [k, +v]; });
  return best ? best[1] : null;
}
function bfCalc(sex, h, w, n, hip) {
  const L = Math.log10;
  if (n != null) {
    const x = sex === 'female' ? (hip != null ? w + hip - n : null) : w - n;
    if (x > 0) { const p = sex === 'female' ? 163.205 * L(x) - 97.684 * L(h) - 78.387 : 86.010 * L(x) - 70.041 * L(h) + 36.76;
      if (p >= 2 && p <= 65) return { p, nav: true }; }
  }
  const p = (sex === 'female' ? 76 : 64) - 20 * h / w;
  return p >= 2 && p <= 65 ? { p, nav: false } : null;
}
function bfWeight(d) {
  const a = weightsArr(), v = avgBetween(a, shift(d, -3), shift(d, 3));
  if (v != null) return v;
  let best = null; a.forEach(x => { const g = Math.abs(daysBetween(x.date, d)); if (g <= 10 && (!best || g < best.g)) best = { g, lb: x.lb }; });
  return best ? best.lb : null;
}
function bfPoints() {
  const b = bfSet(); if (!b) return [];
  return waistArr().map(z => {
    const r = bfCalc(b.sex, b.h, z.v, bfNear(b.neck, z.date, BF_NECK_DAYS), bfNear(b.hip, z.date, BF_NECK_DAYS)); if (!r) return null;
    const lb = bfWeight(z.date);
    return { date: z.date, p: r.p, nav: r.nav, lb, fat: lb != null ? lb * r.p / 100 : null, lean: lb != null ? lb * (1 - r.p / 100) : null };
  }).filter(Boolean);
}
const bfDay = d => parseIso(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
function bfChart(pts) {
  const W = 320, H = 120, px = 34, py = 14, t0 = parseIso(pts[0].date), span = Math.max(1, parseIso(pts[pts.length - 1].date) - t0);
  const lo = Math.floor(Math.min(...pts.map(q => q.p)) - 1), hi = Math.ceil(Math.max(...pts.map(q => q.p)) + 1);
  const X = d => px + (parseIso(d) - t0) / span * (W - 2 * px), Y = p => py + (hi - p) / (hi - lo) * (H - 2 * py - 12);
  const line = pts.map((q, i) => `${i ? 'L' : 'M'}${X(q.date).toFixed(1)},${Y(q.p).toFixed(1)}`).join('');
  const dots = pts.map(q => `<circle class="bf-dot" cx="${X(q.date).toFixed(1)}" cy="${Y(q.p).toFixed(1)}" r="4.5"/>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Body fat at each waist measurement, from ${pts[0].p.toFixed(1)}% to ${pts[pts.length - 1].p.toFixed(1)}%">`
    + `<text class="bf-ax" x="0" y="${py + 4}">${hi}%</text><text class="bf-ax" x="0" y="${H - 22}">${lo}%</text>`
    + `<path class="bf-line" d="${line}"/>${dots}`
    + `<text class="bf-ax" x="${px}" y="${H - 2}">${bfDay(pts[0].date)}</text><text class="bf-ax" x="${W - px}" y="${H - 2}" text-anchor="end">${bfDay(pts[pts.length - 1].date)}</text></svg>`;
}
/* v152: before the first reading, the card shows the three tiles it will fill in, empty (Kan: "UI for this isn't great") */
const bfGhost = () => `<div class="wstats bf-tiles bf-ghost" id="bfGhost" aria-hidden="true"><div><span class="k">Body fat</span><span class="v">–<small>%</small></span></div>`
  + `<div><span class="k">Fat</span><span class="v">–<small>${wU()}</small></span></div><div><span class="k">Lean</span><span class="v">–<small>${wU()}</small></span></div></div>`;
function renderBodyFat() {
  const card = $('bfCard'), body = $('bfBody'), b = bfSet(), z = waistArr();
  card.hidden = !b && !z.length;   // shows once you've measured your waist, or once body fat is set up
  if (card.hidden) return;
  if (!b) {
    $('bfWhen').textContent = 'Not set up';
    body.innerHTML = bfGhost() + `<p class="hint">Your body fat %, plus how much of what you lose is fat. It works from your waist and neck, and needs your height once.</p><button class="btn ghost" id="bfStart" type="button">Set up body fat</button>`;
    return;
  }
  const pts = bfPoints(), last = pts[pts.length - 1], set = `<button class="linkbtn more-link" id="bfSetBtn" type="button">Body fat settings</button>`;
  if (!last) {
    $('bfWhen').textContent = 'Waiting for a measurement';
    body.innerHTML = bfGhost() + `<p class="hint">Measure your waist${b.sex === 'female' ? ', hips' : ''} and neck in the Waist card on Today. Your body fat shows here after the first one.</p>${set}`;
    return;
  }
  const first = pts.find(q => q.nav === last.nav), same = pts.filter(q => q.nav === last.nav), sg = x => (x > 0 ? '+' : x < 0 ? '−' : '');
  $('bfWhen').textContent = last.nav ? 'Navy tape method' : 'Waist only';
  const tiles = `<div class="wstats bf-tiles"><div><span class="k">Body fat</span><span class="v" id="bfPct">${last.p.toFixed(1)}<small>%</small></span></div>`
    + `<div><span class="k">Fat</span><span class="v" id="bfFat">${last.fat != null ? fW(last.fat) : '–'}<small>${last.fat != null ? wU() : ''}</small></span></div>`
    + `<div><span class="k">Lean</span><span class="v" id="bfLean">${last.lean != null ? fW(last.lean) : '–'}<small>${last.lean != null ? wU() : ''}</small></span></div></div>`;
  let chg = '';
  if (first !== last) {
    const dp = Math.round((last.p - first.p) * 10) / 10, parts = [`body fat <b>${sg(dp)}${Math.abs(dp).toFixed(1)} points</b>`];
    if (first.fat != null && last.fat != null) {
      const df = last.fat - first.fat, dl = last.lean - first.lean;
      parts.push(`fat <b>${sg(+fW(df) ? df : 0)}${fW(Math.abs(df))} ${wU()}</b>`, `lean <b>${sg(+fW(dl) ? dl : 0)}${fW(Math.abs(dl))} ${wU()}</b>`);
    }
    chg = `<p class="bf-chg" id="bfChg">Since ${bfDay(first.date)}: ${parts.join(', ')}.</p>`;
  }
  let lost = '';
  if (first !== last && first.lb != null && last.lb != null && first.fat != null && daysBetween(first.date, last.date) >= 28 && same.length >= 3) {
    const wl = first.lb - last.lb, fl = first.fat - last.fat;
    if (wl >= 2) lost = `<p class="bf-lost" id="bfLost">${fl >= wl ? `All of the ${fW(wl)} ${wU()} you've lost is fat, by this estimate.`
      : fl > 0 ? `Of the ${fW(wl)} ${wU()} you've lost, about <b>${fW(fl)} ${wU()}</b> (${Math.round(fl / wl * 100)}%) is fat.`
      : `The ${fW(wl)} ${wU()} you've lost isn't showing as fat yet. Give it a few more measurements.`}</p>`;
  }
  let note = last.nav ? 'US Navy tape method: usually within 3–4% of a body scan. Watch the trend, not one reading.'
    : `Waist-only estimate: no neck measurement in the last ${BF_NECK_DAYS} days. It reads high for people with a lot of muscle. Add your neck for the Navy method, which is more accurate.`;
  /* the chart shows only readings made the same way as the latest: a waist-only reading next to a Navy one would look like a big drop */
  const other = pts.length - same.length;
  if (other && last.nav) note += ` ${other} earlier waist-only ${other === 1 ? 'reading isn\'t' : 'readings aren\'t'} compared, since ${other === 1 ? 'it uses' : 'they use'} a different formula.`;
  body.innerHTML = tiles + chg + lost + (same.length >= 2 ? `<div class="bf-chart" id="bfChart">${bfChart(same)}</div>` : '')
    + `<p class="hint" id="bfNote">${note}</p>`
    + (last.nav ? '' : `<button class="btn ghost" id="bfNeckGo" type="button">Add your neck${b.sex === 'female' ? ' and hips' : ''}</button>`) + set;
}
/* v152: Add your neck. Kan couldn't find the neck box (it only shows while the Waist card's box is open), so this opens it on Today:
   a waist already logged is opened for Edit, so the neck is saved with that same measurement */
function bfGoNeck() {
  showTab('today');
  const f = $('zForm');
  if (f.hidden) f.dataset.editing = '1';
  renderWaist();
  requestAnimationFrame(() => { $('waistCard').scrollIntoView({ behavior: 'smooth', block: 'center' }); replay(f, 'fade-in'); try { $('zNeck').focus({ preventScroll: true }); } catch (e) {} });
}
$('bfBody').onclick = e => { if (e.target.closest('#bfStart, #bfSetBtn')) openBodyFat(); else if (e.target.closest('#bfNeckGo')) { haptic(); bfGoNeck(); } };
function openBodyFat() {
  const b = bfSet(), m = metric(), hIn = b?.h, ft = hIn ? Math.floor(Math.round(hIn) / 12) : '', inch = hIn ? Math.round(hIn) % 12 : '';
  let sex = b?.sex || '';
  const hBox = m ? `<label>Height (cm)<input id="bfH" type="number" inputmode="decimal" min="120" max="230" value="${hIn ? Math.round(hIn * 2.54) : ''}"></label>`
    : `<div class="grid2"><label>Height (ft)<input id="bfFt" type="number" inputmode="numeric" min="4" max="7" value="${ft}"></label><label>(in)<input id="bfIn" type="number" inputmode="numeric" min="0" max="11" value="${inch}"></label></div>`;
  openSheet('Body fat', `<div class="bf-set" id="bfSetWrap">
    <p class="hint">Cut Log works out your body fat from your waist and neck${'' /* hips for women, told below */}, using the US Navy tape method. It needs your height and which formula to use, saved with your settings.</p>
    ${hBox}
    <div class="ob-label">Formula</div>
    <div class="seg2" id="bfSex" role="group" aria-label="Formula"><button type="button" data-v="male">Men</button><button type="button" data-v="female">Women</button></div>
    <p class="hint" id="bfHow"></p>
    <button class="btn" id="bfSave" type="button">${b ? 'Save' : 'Turn on body fat'}</button>
    ${b ? '<button class="linkbtn fd-off" id="bfOff" type="button">Turn off body fat</button>' : ''}</div>`);
  const how = () => { $('bfSex').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.v === sex)));
    $('bfHow').innerHTML = `How to measure, every two weeks with your waist: <b>neck</b> just below the Adam's apple, tape level${sex === 'female' ? ', and <b>hips</b> at the widest part' : ''}. Relaxed, not pulled tight. Doing it the same way each time matters more than being exact.`; };
  how();
  $('bfSex').onclick = e => { const x = e.target.closest('button'); if (x) { sex = x.dataset.v; how(); } };
  $('bfSave').onclick = () => {
    const h = m ? +$('bfH').value / 2.54 : (+$('bfFt').value) * 12 + (+$('bfIn').value || 0);
    if (!(h >= 48 && h <= 90)) { toast('Enter your height.'); return; }
    if (!sex) { toast('Pick Men or Women.'); return; }
    const was = S.targets.body;
    S.targets.body = Object.assign({ neck: {}, hip: {} }, was, { h: Math.round(h * 10) / 10, sex });
    touchMeta(); closeSheet(); renderWaist(); if (typeof tab !== 'undefined' && tab === 'trends') safe(renderTrends); haptic();
    toast(was ? 'Body fat settings saved' : 'Body fat is on');
  };
  if ($('bfOff')) $('bfOff').onclick = () => {
    const was = S.targets.body; delete S.targets.body; touchMeta(); closeSheet(); renderWaist(); if (typeof tab !== 'undefined' && tab === 'trends') safe(renderTrends);
    toast('Body fat is off', { label: 'Undo', fn: () => { S.targets.body = was; touchMeta(); renderWaist(); if (typeof tab !== 'undefined' && tab === 'trends') safe(renderTrends); } });
  };
}
$('tForm').onsubmit = e => {
  e.preventDefault();
  const lo = +$('tLo').value, hi = +$('tHi').value, pr = +$('tPro').value, g = rW(fromW(+$('tGoal').value)), sw = $('tStart').value.trim();
  if (!(lo > 0 && hi >= lo && pr > 0 && g > 0)) { toast('Check the targets: the low number must be below the high one.'); return; }
  if (sw && !(fromW(+sw) >= 80 && fromW(+sw) <= 600)) { toast(`Starting weight should be in ${metric() ? 'kilograms' : 'pounds'}.`); return; }
  /* v118: a new calorie range shows the change before it's saved (Kan lowered 2,350–2,650 to 2,100–2,400 thinking he was raising it) */
  const T0 = S.targets, key = `${lo}-${hi}`, gc = $('gChg');
  if ((lo !== T0.calLo || hi !== T0.calHi) && gc.dataset.ok !== key) {
    goalChgShow(lo, hi); gc.hidden = false; gc.dataset.ok = key; haptic(); replay(gc, 'fade-in'); return;
  }
  const newMode = $('pMode').dataset.pending || mode(), changed = newMode !== mode();
  if (changed && freeCfg()) { const t = todayIso(), f = freeKeepPast(t); S.targets = { ...S.targets, free: { ...f, from: freeStart(f, t) } }; }   // v99
  /* v130: Ease in takes the first step today; anything else (or the same range) ends an ease in progress */
  const same = lo === T0.calLo && hi === T0.calHi, plan = !same && $('gEase').dataset.e === 'ease' ? easePlan(T0, lo, hi) : [], ez = plan.length > 1;
  if (!(same && T0.ease)) S.targets = noEase(S.targets);
  S.targets = { ...S.targets, calLo: ez ? plan[0].lo : lo, calHi: ez ? plan[0].hi : hi, protein: pr, goal: g, mode: newMode, ...(ez ? { ease: { lo, hi, next: plan[1].d } } : {}) };
  S.startWeight = sw ? rW(fromW(+sw)) : null;
  document.activeElement?.blur?.(); openGoalEdit(false); touchMeta(); renderAll(); haptic();
  toast(changed ? `Goal set to ${MODES[newMode]}` : ez ? `Easing in: ${kc(plan[0].lo)}–${kc(plan[0].hi)} today` : 'Goal and targets saved');
};
/* Saved foods open in a panel with a search box, instead of filling the You tab */
const foodRow = f => `<button class="food-row" data-food="${esc(f.id)}"><span>${esc(f.name)}<small>${esc([f.brand, perLine(f)].filter(Boolean).join(' · '))}</small></span>${nsBadge(f)}${icon('i-chev-r')}</button>`;
function openSavedFoods(q = '') {
  const gaps = macGaps();   // v142: foods without carbs and fat, filled in one after another
  openSheet('Saved foods', `
    ${gaps.length ? `<button type="button" class="mf-row" id="fMac"><span><b>${gaps.length} food${gaps.length === 1 ? ' has' : 's have'} no carbs or fat yet</b><small>Add them from the labels, one after another</small></span><span class="mf-go">Fill in${icon('i-chev-r')}</span></button>` : ''}
    ${S.foods.length > 5 ? `<input id="fq" type="search" placeholder="Search your ${S.foods.length} foods" aria-label="Search saved foods" autocomplete="off" value="${esc(q)}">` : ''}
    <div class="list mlist" id="fList"></div>
    <p class="hint">Tap a food to log it, share it, fix its numbers or delete it.</p>
    <button class="btn ghost" id="fShared">Add a shared food</button>`);   // v148
  $('fShared').onclick = () => { haptic(); openAddShared(true); };
  const show = () => {
    const words = ($('fq')?.value || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = S.foods.filter(f => words.every(w => (f.name + ' ' + (f.brand || '')).toLowerCase().includes(w)));
    $('fList').innerHTML = list.length ? list.map(foodRow).join('') : '<p class="empty">No saved food matches that.</p>';
  };
  if ($('fq')) $('fq').oninput = () => { holdSheetHeight(); show(); };   // same keyboard fix as Search
  if ($('fMac')) $('fMac').onclick = () => { haptic(); openMacFill(gaps, { label: 'Back to saved foods', fn: () => openSavedFoods(q) }); };
  show();
  $('fList').onclick = e => {
    const b = e.target.closest('[data-food]'); if (!b) return;
    const f = S.foods.find(x => x.id === b.dataset.food); if (f) openFoodDetail(f, $('fq')?.value || '');
  };
}
$('foodsBtn').onclick = () => openSavedFoods();
$('foodsShared').onclick = () => { haptic(); openAddShared(true); };   // v148
function openFoodDetail(f, fromList) {
  const back = fromList !== undefined;
  const per = f.kcalServ != null ? { k: f.kcalServ, p: f.proServ } : f.servingG ? { k: f.kcal100 * f.servingG / 100, p: (f.pro100 || 0) * f.servingG / 100 } : null;
  openSheet('Saved food', `
    <div class="food-head"><strong>${esc(f.name)}</strong><span>${esc([f.brand, f.barcode ? 'barcode ' + f.barcode : ''].filter(Boolean).join(' · '))}</span>${nsOk(f.nutri) ? `<span class="ns-row">${nsBadge(f, true)}</span>` : ''}</div>
    <div class="result">
      <div><span class="num">${Math.round(per ? per.k : f.kcal100)}</span><small>kcal per ${per ? 'serving' : '100 g'}</small></div>
      <div class="pro"><span class="num">${r1(per ? per.p : f.pro100)}g</span><small>protein</small></div>
    </div>
    ${f.servingG || hasFib(f) ? `<p class="hint">${[f.servingG ? `One serving is ${esc(servLabel(f))}.` : '', hasFib(f) ? `${fmtG(fibPerServ(f, per ? f.servingG : null))}g fibre per ${per ? 'serving' : '100 g'}.` : ''].filter(Boolean).join(' ')}</p>` : ''}
    <button class="btn" id="fdLog">Log this food</button>
    <button class="btn ghost" id="fdLbl">Nutrition label</button>
    <button class="btn ghost" id="fdEdit">Edit numbers</button>
    ${shfOk(f) ? '<button class="btn ghost" id="fdShare">Share this food</button>' : ''}
    <button class="btn danger" id="fdDel">Delete food</button>
    ${back ? '<button class="btn ghost" id="fdBack">Back to saved foods</button>' : ''}`);
  if ($('fdBack')) $('fdBack').onclick = () => openSavedFoods(fromList);
  if ($('fdShare')) $('fdShare').onclick = () => { haptic(); openShareFood(f, { label: 'Back to the food', fn: () => openFoodDetail(f, fromList) }); };   // v148
  $('fdLog').onclick = () => openAmount(f, S.recent.find(r => r.food.id === f.id), { back: { label: 'Back to the food', fn: () => openFoodDetail(f, fromList) } });
  $('fdLbl').onclick = () => { haptic(); const sv = unitsFor(f).some(u => u.key === 'serving'); openNutLabel(nlFromFood(f, sv ? 1 : 100, sv ? 'serving' : 'g'), { label: 'Back to the food', fn: () => openFoodDetail(f, fromList) }); };   // v142
  $('fdEdit').onclick = () => {
    openSheet('Edit numbers', '<p class="hint">Enter what the label says for one serving.</p><div id="labelOut"></div>');
    labelForm($('labelOut'), { kcal: per ? Math.round(per.k) : Math.round(f.kcal100), pro: per ? r1(per.p) : r1(f.pro100 || 0), fib: fibPerServ(f, per ? f.servingG : null), ...macPerServ(f, per ? f.servingG : null), servingG: f.servingG || (per ? null : 100) }, '', f.barcode || null, f.name, f.id);
    $('lSave').textContent = 'Save and log it';
  };
  $('fdDel').onclick = () => {
    const i = S.foods.findIndex(x => x.id === f.id); if (i < 0) return;
    const [gone] = S.foods.splice(i, 1), rec = S.recent.slice();
    S.recent = S.recent.filter(r => r.food.id !== f.id); touchMeta(); renderSettings(); haptic();
    if (back && S.foods.length) openSavedFoods(); else closeSheet();
    toast(`Deleted ${gone.name}`, { label: 'Undo', fn: () => { S.foods.splice(i, 0, gone); S.recent = rec; touchMeta(); renderSettings();
      if (SH.open && $('sheetTitle').textContent === 'Saved foods') openSavedFoods($('fq')?.value || ''); } });
  };
}
$('exportBtn').onclick = () => {
  const { dirty, ...data } = S;
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `cutlog-backup-${todayIso()}.json`;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
};
$('importIn').onchange = async () => {
  const file = $('importIn').files[0]; if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data?.v !== 1 || typeof data.log !== 'object') throw new Error('bad');
    if (!confirm('Replace everything in the app with this backup?')) return;
    msSilent = true;
    S = Object.assign(seed(), data); S.onboarded = true; S.slotPref ||= {}; S.milestones ||= {}; S.targets = Object.assign({ mode: 'lose' }, S.targets); S.dirty = []; if (!S.targets.rng) noteTargets(); touchAll();
    setTimeout(() => { msSilent = false; }, 0); hideOnboarding(); renderAll(); toast('Backup restored');
  } catch (e) { toast("That file isn't a Cut Log backup."); }
};
/* =================== v142: SAME AS YESTERDAY, PRESS AND HOLD, NUTRITION LABEL, ADD SEVERAL, FILL IN CARBS AND FAT, CARB AND FAT TARGETS ===================
   Kan, 11-12 Dec 2026 ("Next batch"): from his list of quality-of-life ideas he picked: "Same as yesterday" on each meal, one screen to fill
   in missing carbs and fat from the labels, adding several foods at once, press and hold a food for quick actions (Duplicate, Copy to
   tomorrow, Move to another meal, Pin), a full nutrition label for any food, and optional carb and fat targets (off by default). Nothing
   new at the top level of saved data: the targets live in S.targets.mt (synced with the other targets). */

/* ---- Same as yesterday: a meal with nothing logged yet that the day before had shows a one-tap row in its place on Today ---- */
function sameAsSrc() { const d = shift(day, -1); return entriesFor(d).length ? d : null; }
function sameAsHtml(k, label) {
  const src = sameAsSrc(); if (!src || entriesFor(day).some(e => slotOf(e) === k)) return '';
  const g = entriesFor(src).filter(e => slotOf(e) === k); if (!g.length) return '';
  const tk = g.reduce((a, e) => a + e.kcal, 0), tp = g.reduce((a, e) => a + e.pro, 0), when = day === todayIso() ? 'yesterday' : 'the day before';
  const names = g.map(e => e.name).join(', ');
  return `<div class="ms-g" data-same="${k}"><div class="ms-h"><span><i class="mg-dot s-${k}" aria-hidden="true"></i>${label}</span>`
    + `<button type="button" class="ms-b" data-sm="${k}" aria-label="Log ${label.toLowerCase()} the same as ${when}: ${esc(names)}, ${kc(tk)} kcal">Same as ${when}</button></div>`
    + `<small class="ms-n">${kc(tk)} kcal · ${fmtG(tp)}g · ${esc(names)}</small></div>`;
}
function sameAsLog(k) {
  const src = sameAsSrc(); if (!src) return;
  const g = entriesFor(src).filter(e => slotOf(e) === k); if (!g.length) return;
  copyEntries(g, src, `${slotLabel(k)} logged · ${kc(g.reduce((a, e) => a + e.kcal, 0))} kcal`);
}

/* ---- Press and hold a food on Today: quick actions ---- */
const LP_MS = 480, LP = { t: 0, x: 0, y: 0, fired: false };
function lpCancel() { clearTimeout(LP.t); LP.t = 0; document.querySelectorAll('#rows .row.hold').forEach(x => x.classList.remove('hold')); }
$('rows').addEventListener('pointerdown', ev => {
  const r = ev.target.closest('.row[data-id]'); LP.fired = false;
  if (!r || ev.button > 0 || ev.target.closest('[data-mi]')) return;
  LP.x = ev.clientX; LP.y = ev.clientY; lpCancel(); r.classList.add('hold');
  LP.t = setTimeout(() => { LP.t = 0; LP.fired = true; r.classList.remove('hold'); haptic(); safe(() => openEntryActions(r.dataset.id)); }, LP_MS);
});
$('rows').addEventListener('pointermove', ev => { if (LP.t && Math.hypot(ev.clientX - LP.x, ev.clientY - LP.y) > 10) lpCancel(); });
['pointerup', 'pointercancel', 'pointerleave'].forEach(n => $('rows').addEventListener(n, lpCancel));
$('scroller').addEventListener('scroll', lpCancel, { passive: true });
$('rows').addEventListener('contextmenu', ev => {   // a right click on a laptop (and Android's long press) opens the same actions
  const r = ev.target.closest('.row[data-id]'); if (!r) return;
  ev.preventDefault(); if (LP.fired) return; lpCancel(); LP.fired = true; haptic(); openEntryActions(r.dataset.id);
});
const eaBtn = (id, ic, t, sub, cls = '') => `<button type="button" class="ea-b${cls}" id="${id}">${icon(ic)}<span>${t}${sub ? `<small>${sub}</small>` : ''}</span></button>`;
function openEntryActions(id) {
  const d = day, e = entriesFor(d).find(x => x.id === id); if (!e) return;
  const k = slotOf(e), lab = slotLabel(k).toLowerCase(), f = e.food, real = f && f.source !== 'entry';
  const canPin = real && f.source !== 'meal', pinned = canPin && isPinned(f.cookOf || f.id);
  const canPlan = real && d === todayIso() && planReady();
  openSheet('Quick actions', `
    <div class="food-head"><strong>${esc(e.name)}</strong><span>${esc([e.detail, `${kc(e.kcal)} kcal · ${fmtG(e.pro)}g protein`].filter(Boolean).join(' · '))}</span></div>
    <div class="ea-move"><span class="ea-k">Move to</span><div class="chips slots" id="eaSlot" role="group" aria-label="Move to another meal">${SLOTS.map(([s, l]) => `<button class="chip" data-s="${s}" aria-pressed="${s === k}">${l}</button>`).join('')}</div></div>
    <div class="ea-list" id="eaList">
      ${eaBtn('eaDup', 'i-plus', 'Duplicate', `Log it again in ${lab}`)}
      ${canPlan ? eaBtn('eaPlan', 'i-plan', 'Copy to tomorrow’s plan', `Locked in ${lab}, ready to log tomorrow`) : ''}
      ${canPin ? eaBtn('eaPin', 'i-star', pinned ? 'Unpin' : 'Pin', pinned ? 'Take it off the top of search' : 'Keep it at the top of search') : ''}
      ${eaBtn('eaLabel', 'i-info', 'Nutrition label', 'Everything Cut Log knows about it')}
      ${eaBtn('eaEdit', 'i-adjust', 'Change the amount', '')}
      ${eaBtn('eaDel', 'i-x', 'Remove from log', '', ' danger')}
    </div>`);
  $('eaSlot').onclick = ev => {
    const b = ev.target.closest('[data-s]'); if (!b || b.dataset.s === k) return;
    const to = b.dataset.s; haptic();
    e.slot = to; if (f?.id) { S.slotPref[f.id] = to; touchMeta(); }      // like moving it in Edit: it goes there next time too
    touchDay(d); renderTotals(); renderRows(); closeSheet();
    toast(`Moved to ${slotLabel(to)}`, { label: 'Undo', fn: () => { e.slot = k; touchDay(d); renderTotals(); renderRows(); } });
  };
  $('eaDup').onclick = () => {
    const c = JSON.parse(JSON.stringify(e)); c.id = uid(); c.at = Date.now();
    (S.log[d] ||= []).push(c); touchDay(d); renderTotals(); renderRows(); closeSheet(); haptic();
    toast(`Duplicated · ${kc(c.kcal)} kcal`, { label: 'Undo', fn: () => unlogEntry(c.id, d) });
  };
  if ($('eaPlan')) $('eaPlan').onclick = () => { haptic(); closeSheet(); planCopy(shift(todayIso(), 1), k, freshFood(f), e.qty, e.unit, e.oil || null); };
  if ($('eaPin')) $('eaPin').onclick = () => { const on = togglePin(freshFood(f)); closeSheet(); toast(on ? 'Pinned to the top of search' : 'Unpinned'); };
  $('eaLabel').onclick = () => { haptic(); openNutLabel(nlFromEntry(e), { label: 'Back to quick actions', fn: () => openEntryActions(id) }); };
  $('eaEdit').onclick = () => openAmount(entryFood(e), e.food ? { qty: e.qty, unit: e.unit, oil: e.oil, adds: e.adds } : { qty: 1, unit: 'serving' }, { editId: e.id, back: { label: 'Back to quick actions', fn: () => openEntryActions(id) } });
  $('eaDel').onclick = () => { closeSheet(); removeEntry(id); };
}
/* a food put in a day's plan without leaving Today (addToPlan opens Plan my day; this stays put and says where it went) */
function planCopy(d, s, f, q, u, oil) {
  if (!planStore().plans?.[d]) makePlan(planCtx(d));
  let prev, prevLater;
  const p = planEdit(d, p => { prev = p.items.map(x => ({ ...x })); prevLater = p.later ? [...p.later] : null;
    p.items = p.items.filter(x => x.slot !== s || x.lock);   // what the app suggested for that meal makes way; foods you chose stay
    p.items.forEach(x => { if (x.slot === s) x.lock = true; }); p.items.push({ slot: s, food: f, qty: q, unit: u, oil: oil || null, idea: false, lock: true });
    if (p.later) { p.later = p.later.filter(x => x !== s); if (!p.later.length) delete p.later; } });
  if (!p) { toast('Open Plan my day first.'); return; }
  makePlan(planCtx(d)); renderPlanBtn();
  toast(`In tomorrow’s ${slotLabel(s).toLowerCase()}`, { label: 'Undo', fn: () => planUndo(d, prev, prevLater) });
}

/* ---- The nutrition label: the classic table, with everything Cut Log knows about a food (unknown is a dash, never zero) ---- */
/* o = {name, sub, kcal, pro, fib, fibMin (an "at least" figure), carb, fat, oilFat, food (to switch to per serving / per 100 g), amt (label of
   the amount shown), fix (a saved food's id, to add carbs and fat)} */
function nlFromFood(f, q, unit, oil, adds) {
  const v = calc(f, q, unit), ok = v.kcal > 0;
  const x = adds?.length ? addsVal(f, adds, q) : null, oilK = oil ? OIL[oil].k : 0;
  const pf = v.fib == null && ok ? mealPartFood(mealOf(f)) : null, pv = pf && calc(pf, q, unit), pfib = pv?.fib >= 0.05 ? pv.fib : null;
  const saved = S.foods.find(s => s.id === (f.cookOf || f.id));
  return { name: f.name, sub: [f.brand, nsOk(f.nutri) ? `Nutri-Score ${f.nutri.toUpperCase()}` : ''].filter(Boolean).join(' · '),
    kcal: v.kcal + oilK + (x ? x.kcal : 0), pro: v.pro + (x ? x.pro : 0), fib: v.fib, fibMin: pfib,
    carb: x ? null : v.carb, fat: x || v.fat == null ? null : v.fat + oilK / 9, oil: oil ? OIL[oil].d : '', adds: adds?.length ? addsD(adds).slice(3) : '',
    amt: `${fmtQty(q)} ${unitWord(f, unit, q)}`, food: f, q, unit, oilK, fix: saved && !hasMac(saved) ? saved.id : null };
}
function nlFromEntry(e) {
  const f = e.food, mac = entryMac(e), saved = f && S.foods.find(s => s.id === (f.cookOf || f.id));
  return { name: e.name, sub: [f?.brand, nsOk(f?.nutri) ? `Nutri-Score ${f.nutri.toUpperCase()}` : ''].filter(Boolean).join(' · '),
    kcal: e.kcal, pro: e.pro, fib: entryFib(e), fibMin: entryFib(e) == null && entryFibPart(e) >= 0.05 ? entryFibPart(e) : null, carb: mac ? mac.carb : null, fat: mac ? mac.fat : null,
    oil: e.oil ? OIL[e.oil]?.d || '' : '', adds: e.adds?.length ? addsD(e.adds).slice(3) : '', amt: e.detail || (f ? `${fmtQty(e.qty)} ${unitWord(f, e.unit, e.qty)}` : 'as logged'),
    food: f && f.source !== 'entry' && !e.adds?.length ? freshFood(f) : null, q: e.qty, unit: e.unit, oilK: OIL[e.oil]?.k || 0, logged: true, fix: saved && !hasMac(saved) ? saved.id : null };
}
const nlG = (v, min) => v != null ? `${fmtG(v)} g` : min != null ? `≥ ${fmtG(min)} g` : '–';
const nlPct = (v, of) => v != null && of > 0 && isFinite(of) ? `${Math.round(v / of * 100)}%` : '';
function openNutLabel(o, back, view) {
  const T = dayT(day), mt = mtCfg(), top = isFinite(T.calHi) ? T.calHi : baseT(day).calHi;
  const f = o.food, perS = f && (f.kcalServ != null || f.servingG) && unitsFor(f).some(u => u.key === 'serving'), per100 = f && f.kcal100 != null;
  const views = [['amt', o.logged ? 'As logged' : 'This amount'], ...(perS && !(o.unit === 'serving' && o.q === 1 && !o.oilK) ? [['serv', '1 serving']] : []), ...(per100 && !(o.unit === 'g' && o.q === 100 && !o.oilK) ? [['100', '100 g']] : [])];
  view = views.some(x => x[0] === view) ? view : 'amt';
  const x = view === 'amt' ? o : nlFromFood(f, view === 'serv' ? 1 : 100, view === 'serv' ? 'serving' : 'g');
  const amt = view === 'serv' ? `1 serving${f.servingLabel || f.servingG ? ` (${servLabel(f)})` : ''}` : view === '100' ? '100 g' : o.amt;
  const row = (k, v, pct, cls = '') => `<div class="nl-r${cls}"><span>${k} <b>${v}</b></span><span class="nl-p">${pct}</span></div>`;
  const anyMiss = x.carb == null || x.fat == null || (x.fib == null && x.fibMin == null);
  openSheet('Nutrition label', `
    ${views.length > 1 ? `<div class="seg2" id="nlView" role="group" aria-label="Amount shown">${views.map(([k, l]) => `<button type="button" data-nv="${k}" aria-pressed="${k === view}">${esc(l)}</button>`).join('')}</div>` : ''}
    <div class="nl" id="nlBox" role="table" aria-label="Nutrition label for ${esc(o.name)}">
      <div class="nl-t">Nutrition Facts</div><div class="nl-n">${esc(o.name)}</div>${x.sub || o.sub ? `<div class="nl-s">${esc(x.sub || o.sub)}</div>` : ''}
      <div class="nl-amt">Per ${esc(amt)}${view === 'amt' && (o.oil || o.adds) ? `<small>${esc([o.oil, o.adds && 'with ' + o.adds].filter(Boolean).join(' · '))}</small>` : ''}</div>
      <div class="nl-cal"><span>Calories <b id="nlK">${kc(x.kcal)}</b></span><span class="nl-p nl-ph">% of your day*</span></div>
      ${row('Fat', nlG(x.fat), mt ? nlPct(x.fat, mt.f[1]) : '', ' nl-fat')}
      ${row('Carbohydrate', nlG(x.carb), mt ? nlPct(x.carb, mt.c[1]) : '', ' nl-carb')}
      ${row('Fibre', nlG(x.fib, x.fibMin), nlPct(x.fib ?? x.fibMin, FIB_LO), ' nl-sub')}
      ${row('Protein', nlG(x.pro), nlPct(x.pro, T.protein), ' nl-pro')}
      <div class="nl-f">${esc(`*Calories ${nlPct(x.kcal, top) || '–'} of your ${kc(top)} kcal top. Protein of your ${T.protein} g target, fibre of the ${FIB_LO} g a day to aim for${mt ? `, carbs and fat of the top of your targets (${mt.c[1]} g, ${mt.f[1]} g)` : ''}.`)}</div>
    </div>
    ${anyMiss ? `<p class="hint" id="nlMiss">A dash means Cut Log doesn't know that number for this food yet${x.fat == null && x.carb == null && o.adds ? ' (sauces and cheeses have no carb data yet)' : ''}.</p>` : ''}
    ${o.fix && (x.carb == null || x.fat == null) ? '<button class="btn ghost" id="nlFix">Add carbs and fat from the label</button>' : ''}`);
  sheetBackTo(back || null);
  if ($('nlView')) $('nlView').onclick = ev => { const b = ev.target.closest('[data-nv]'); if (!b) return; haptic(); openNutLabel(o, back, b.dataset.nv); };
  if ($('nlFix')) $('nlFix').onclick = () => { openAddMac(o.fix); sheetBackTo({ label: 'Back to the label', fn: () => openNutLabel(o.logged ? o : nlFromFood(freshFood(o.food), o.q, o.unit, null), back, view) }); };
}

/* ---- Add several foods at once (Search and Recent): tick foods, check the amounts, add them together ---- */
const MSEL = { on: false, list: [] };   // list: [{f, q, unit}] in the order ticked
function selDefault(f, preset) {
  const us = unitsFor(f); if (!us.length) return null;
  if (preset?.unit && us.some(u => u.key === preset.unit) && preset.qty > 0) return { q: preset.qty, unit: preset.unit };
  const u0 = usualAmounts(f)[0]; if (u0) return { q: u0.qty, unit: u0.unit };
  const u = (us.find(x => x.key === 'piece') || us.find(x => x.key === 'serving') || us[0]).key;
  return { q: u === 'g' ? 100 : u === 'ml' ? 250 : 1, unit: u };
}
const selVal = x => { const v = calc(x.f, x.q, x.unit); return v; };
function selSum() { return MSEL.list.reduce((a, x) => { const v = selVal(x); return { k: a.k + v.kcal, p: a.p + v.pro }; }, { k: 0, p: 0 }); }
function selMark() {
  const r = $('results'); if (!r) return;
  r.classList.toggle('sel-on', MSEL.on);
  r.querySelectorAll('.item[data-i]').forEach(b => { const it = (r._items || [])[+b.dataset.i]; const on = MSEL.on && !!it && MSEL.list.some(x => x.f.id === it.f.id);
    b.classList.toggle('picked', on); if (MSEL.on) b.setAttribute('aria-pressed', on); else b.removeAttribute('aria-pressed'); });
  const n = MSEL.list.length, s = selSum(), go = $('qSelGo');
  if ($('qSel')) { $('qSel').setAttribute('aria-pressed', MSEL.on); $('qSel').textContent = MSEL.on ? 'Cancel' : 'Select several'; }
  if ($('qSelN')) $('qSelN').textContent = MSEL.on ? (n ? `${n} picked` : 'Tap foods to tick them') : '';
  if (go) { go.hidden = !MSEL.on || !n; go.textContent = `Review ${n} food${n === 1 ? '' : 's'} · ${kc(s.k)} kcal`; }
}
function selToggle(it) {
  const i = MSEL.list.findIndex(x => x.f.id === it.f.id); haptic();
  if (i >= 0) MSEL.list.splice(i, 1);
  else { const d0 = selDefault(it.f, it.preset); if (!d0) { toast('This food has no calorie data.'); return; } MSEL.list.push({ f: it.f, q: d0.q, unit: d0.unit }); }
  selMark();
}
function openSelReview(backTo) {
  const dn = $('dayLabel').textContent; let slot = defaultSlot(MSEL.list[0]?.f.id);
  const rowH = (x, i) => `<div class="sel-r" data-sr="${i}"><div class="sel-n"><b>${esc(x.f.name)}</b><small id="selV-${i}"></small></div>
    <div class="sel-a"><input type="number" inputmode="decimal" step="any" min="0" value="${fmtQty(x.q)}" data-sq="${i}" aria-label="Amount of ${esc(x.f.name)}">
    <select data-su="${i}" aria-label="Unit for ${esc(x.f.name)}">${unitsFor(x.f).map(u => `<option value="${u.key}"${u.key === x.unit ? ' selected' : ''}>${esc(u.key === 'serving' && x.f.servingLabel ? 'serving · ' + servLabel(x.f) : u.label)}</option>`).join('')}</select>
    <button type="button" class="sel-x" data-sx="${i}" aria-label="Take ${esc(x.f.name)} out">×</button></div></div>`;
  openSheet(`Add ${MSEL.list.length} food${MSEL.list.length === 1 ? '' : 's'}`, `
    <div class="result"><div><span class="num" id="selK">0</span><small>kcal</small></div><div class="pro"><span class="num" id="selP">0g</span><small>protein</small></div></div>
    <div class="sel-list" id="selList">${MSEL.list.map(rowH).join('')}</div>
    <p class="hint">Each starts at the amount you had last time. Change any of them here.</p>
    ${slotChips(slot)}
    <button class="btn" id="selAdd">Add to ${dn === 'Today' ? 'today' : esc(dn)}</button>`);
  sheetBackTo({ label: 'Back to search', fn: backTo });
  const upd = () => { const s = selSum(); animateNum($('selK'), s.k, undefined, 180); animateNum($('selP'), s.p, fmtP, 180);
    MSEL.list.forEach((x, i) => { const v = selVal(x), el = $('selV-' + i); if (el) el.textContent = `${kc(v.kcal)} kcal · ${fmtG(v.pro)}g`; });
    $('selAdd').disabled = !MSEL.list.length; };
  upd();
  $('selList').oninput = ev => { const q = ev.target.closest('[data-sq]'); if (!q) return; MSEL.list[+q.dataset.sq].q = parseFloat(q.value) || 0; upd(); };
  $('selList').onchange = ev => { const u = ev.target.closest('[data-su]'); if (!u) return; const x = MSEL.list[+u.dataset.su], prev = x.unit; x.unit = u.value;
    if (bigUnit(x.unit) !== bigUnit(prev)) { const d0 = selDefault(x.f, { qty: bigUnit(x.unit) ? (x.unit === 'ml' ? 250 : 100) : 1, unit: x.unit }); x.q = d0.q; const qi = $('selList').querySelector(`[data-sq="${u.dataset.su}"]`); if (qi) qi.value = fmtQty(x.q); }
    upd(); };
  $('selList').onclick = ev => { const b = ev.target.closest('[data-sx]'); if (!b) return; haptic(); MSEL.list.splice(+b.dataset.sx, 1);
    if (!MSEL.list.length) { backTo(); return; } openSelReview(backTo); };
  $('aSlot').onclick = ev => { const b = ev.target.closest('[data-s]'); if (!b) return; slot = b.dataset.s; haptic(); [...$('aSlot').children].forEach(c => c.setAttribute('aria-pressed', c.dataset.s === slot)); };
  $('selAdd').onclick = () => {
    const list = MSEL.list.filter(x => x.q > 0);
    if (!list.length) { toast('Enter how much you had.'); return; }
    const undos = []; let k = 0;
    list.forEach(x => { rememberFood(x.f); pushRecent(x.f, x.q, x.unit); const r = logFood(x.f, x.q, x.unit, slot, null, null); undos.push(r.undo); k += r.v.kcal; });
    touchMeta(); renderSettings(); MSEL.on = false; MSEL.list = []; closeSheet(); haptic();
    toast(`Added ${list.length} food${list.length === 1 ? '' : 's'} · ${kc(k)} kcal`, { label: 'Undo', fn: () => undos.reverse().forEach(u => u()) });
  };
}

/* ---- Fill in carbs and fat: every saved food without them, one after another, most logged first ---- */
function macUses(id) {
  const since = shift(todayIso(), -90); let n = 0;
  Object.keys(S.log).forEach(d => { if (d < since) return; S.log[d].forEach(e => { const f = e.food; if (!f) return;
    if ((f.cookOf || f.id) === id) n += 2; else if (mealOf(f)?.items?.some(it => it.food?.id === id)) n += 1; }); });
  return n;
}
function macGaps(first) {
  const fs = S.foods.filter(f => !hasMac(f) && (f.kcal100 != null || f.kcalServ != null)), u = new Map(fs.map(f => [f.id, macUses(f.id)])), lead = first || [];
  return fs.sort((a, b) => (lead.includes(b.id) - lead.includes(a.id)) || u.get(b.id) - u.get(a.id) || a.name.localeCompare(b.name)).map(f => f.id);
}
function openMacFill(ids, back, st) {
  st = st || { i: 0, done: 0, skip: 0 };
  ids = ids.filter(id => S.foods.some(f => f.id === id));
  while (st.i < ids.length && hasMac(S.foods.find(f => f.id === ids[st.i]))) { st.i++; st.done++; }   // filled meanwhile (a scan finding its numbers)
  if (st.i >= ids.length) {
    openSheet('Fill in carbs and fat', `<div class="mf-done" id="mfDone"><b>${st.done ? `Carbs and fat added to ${st.done} food${st.done === 1 ? '' : 's'}.` : 'Nothing added this time.'}</b>
      <span>${st.skip ? `${st.skip} skipped. They stay on the list for next time.` : macGaps().length ? '' : 'Every saved food has carbs and fat now.'}</span></div>
      <button class="btn" id="mfOk">Done</button>`);
    sheetBackTo(back || null); $('mfOk').onclick = () => { if (back) back.fn(); else closeSheet(); }; return;
  }
  const f = S.foods.find(x => x.id === ids[st.i]), perServ = f.kcalServ != null || f.servingG, needFib = !hasFib(f);
  const per = perServ ? `serving${f.servingG ? ` (${servLabel(f)})` : ''}` : '100 g', pk = calc(f, perServ ? 1 : 100, perServ ? 'serving' : 'g');
  openSheet('Fill in carbs and fat', `
    <p class="mf-prog" id="mfProg"><b>${st.i + 1} of ${ids.length}</b> · most logged first</p>
    <div class="prog mf-bar" aria-hidden="true"><i style="width:${Math.round(st.i / ids.length * 100)}%"></i></div>
    <div class="food-head"><strong id="mfName">${esc(f.name)}</strong><span>${esc([f.brand, `${kc(pk.kcal)} kcal · ${fmtG(pk.pro)}g protein per ${per}`].filter(Boolean).join(' · '))}</span></div>
    <p class="hint">From its Nutrition Facts table, per ${esc(per)}, in grams.</p>
    <div class="grid2 mf-in">
      <label>Carbs<input id="mfC" type="number" inputmode="decimal" min="0" step="0.1" placeholder="Carbohydrate"></label>
      <label>Fat<input id="mfF" type="number" inputmode="decimal" min="0" step="0.1" placeholder="Fat / Lipides"></label>
      ${needFib ? '<label class="full">Fibre (optional)<input id="mfB" type="number" inputmode="decimal" min="0" step="0.1" placeholder="Fibre / Fibres"></label>' : ''}
    </div>
    <p class="gwarn" id="mfWarn" hidden></p>
    <button class="btn" id="mfSave">${st.i + 1 < ids.length ? 'Save and next' : 'Save'}</button>
    <button class="btn ghost" id="mfSkip">Skip this one</button>`);
  sheetBackTo(back || null);
  setTimeout(() => $('mfC')?.focus(), 350);
  const chk = () => {   // protein, carbs and fat should roughly add up to the calories (fibre and rounding explain small gaps)
    const c = parseFloat($('mfC').value), ft = parseFloat($('mfF').value), w = $('mfWarn');
    if (!(c >= 0 && ft >= 0)) { w.hidden = true; return; }
    const est = pk.pro * 4 + c * 4 + ft * 9, gap = Math.abs(est - pk.kcal);
    w.hidden = !(gap > Math.max(40, pk.kcal * 0.25));
    if (!w.hidden) w.textContent = `Those add up to about ${kc(est)} kcal, but this food is ${kc(pk.kcal)} kcal per ${per}. Check you're reading the same serving.`;
  };
  $('mfC').oninput = chk; $('mfF').oninput = chk;
  ['mfC', 'mfF', 'mfB'].forEach(id => $(id)?.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); const nx = { mfC: 'mfF', mfF: needFib ? 'mfB' : null, mfB: null }[id]; if (nx) $(nx).focus(); else $('mfSave').click(); } }));
  $('mfSave').onclick = () => {
    const c = parseFloat($('mfC').value), ft = parseFloat($('mfF').value), b = $('mfB') ? parseFloat($('mfB').value) : NaN;
    if (!(c >= 0 && c < 1000 && ft >= 0 && ft < 1000)) { toast('Enter both numbers from the label.'); return; }
    if (perServ) { f.carbServ = c; f.fatServ = ft; if (f.servingG) { f.carb100 = c / f.servingG * 100; f.fat100 = ft / f.servingG * 100; } }
    else { f.carb100 = c; f.fat100 = ft; }
    if (b >= 0 && b < 100) { if (perServ) { f.fibServ = b; if (f.servingG) f.fib100 = b / f.servingG * 100; } else f.fib100 = b; }
    touchMeta(); renderTotals(); haptic();
    openMacFill(ids, back, { ...st, i: st.i + 1, done: st.done + 1 });
  };
  $('mfSkip').onclick = () => { haptic(); openMacFill(ids, back, { ...st, i: st.i + 1, skip: st.skip + 1 }); };
}

/* ---- Optional carb and fat targets (You → Carbs and fat), off by default. Calories and protein stay the main targets ---- */
const mtCfg = () => { const m = S.targets.mt; return m && m.on && Array.isArray(m.c) && Array.isArray(m.f) ? m : null; };
const r5 = n => Math.round(n / 5) * 5;
function mtSuggest(T) {
  T = T || S.targets; const p = T.protein || 0;
  const fl = r5(0.25 * T.calLo / 9), fh = r5(0.35 * T.calHi / 9), ch = Math.max(0, r5((T.calHi - p * 4 - fl * 9) / 4));
  const cl = Math.min(Math.max(0, r5((T.calLo - p * 4 - fh * 9) / 4)), Math.max(0, ch - 50));
  return { c: [cl, ch], f: [fl, fh] };
}
const mtStat = (v, r) => v < r[0] ? 'under' : v > r[1] ? 'over' : 'in';
function mtBarHtml(k, v, r, atLeast) {
  const max = Math.max(r[1] * 1.3, v * 1.05, 1), st = mtStat(v, r), cls = k === 'c' ? 'carb' : 'fat';
  const say = st === 'in' ? 'in range' : st === 'under' ? `${kc(r[0] - v)}g under` : `${kc(v - r[1])}g over`;
  return `<div class="mt-bar" aria-hidden="true"><i class="mt-band" style="left:${(r[0] / max * 100).toFixed(1)}%;width:${((r[1] - r[0]) / max * 100).toFixed(1)}%"></i><i class="mt-fill m-${cls}" style="width:${Math.min(100, v / max * 100).toFixed(1)}%"></i></div>
    <p class="mt-t" id="mt-${k}">Target ${r[0]}–${r[1]}g · <span class="mt-${st}">${atLeast && st !== 'over' ? 'at least ' : ''}${say}</span></p>`;
}
const MT = { on: false };
function renderMtCard() {
  const m = S.targets.mt, on = !!mtCfg();
  $('mtvOn').textContent = on ? 'On' : 'Off'; $('mtvOn').classList.toggle('muted', !on);
  $('mtvCR').hidden = $('mtvFR').hidden = !on;
  if (on) { $('mtvC').textContent = `${m.c[0]}–${m.c[1]}g a day`; $('mtvF').textContent = `${m.f[0]}–${m.f[1]}g a day`; }
  $('mtHint').hidden = !$('mtForm').hidden;
  $('mtHint').textContent = on ? 'Shown under More nutrients on Today and on the Trends carbs card. Calories and protein stay your main targets.'
    : 'Optional. Calories and protein are your main targets; turn this on to see how your carbs and fat compare to a range you pick.';
}
function mtFormFill() {
  const m = S.targets.mt, s = mtSuggest(), v = m && Array.isArray(m.c) ? m : s;
  MT.on = !!mtCfg(); $('mtSw').setAttribute('aria-checked', MT.on); $('mtBox').hidden = !MT.on;
  [['mtCL', v.c[0]], ['mtCH', v.c[1]], ['mtFL', v.f[0]], ['mtFH', v.f[1]]].forEach(([id, x]) => { $(id).value = x; });
  $('mtSugT').textContent = `Suggested for ${kc(S.targets.calLo)}–${kc(S.targets.calHi)} kcal and ${S.targets.protein}g protein: carbs ${s.c[0]}–${s.c[1]}g, fat ${s.f[0]}–${s.f[1]}g.`;
  $('mtWarn').hidden = true;
}
function openMtEdit(open) { toggleEdit('mtView', 'mtForm', open); $('mtEdit').hidden = open; if (open) mtFormFill(); renderMtCard(); }
$('mtEdit').onclick = () => openMtEdit(true);
$('mtCancel').onclick = () => openMtEdit(false);
$('mtSw').onclick = () => { MT.on = !MT.on; haptic(); $('mtSw').setAttribute('aria-checked', MT.on); $('mtBox').hidden = !MT.on; if (MT.on) replay($('mtBox'), 'fade-in'); };
$('mtUse').onclick = () => { const s = mtSuggest(); [['mtCL', s.c[0]], ['mtCH', s.c[1]], ['mtFL', s.f[0]], ['mtFH', s.f[1]]].forEach(([id, x]) => { $(id).value = x; }); haptic(); $('mtWarn').hidden = true; };
$('mtSave').onclick = () => {
  const n = id => Math.round(parseFloat($(id).value)), c = [n('mtCL'), n('mtCH')], f = [n('mtFL'), n('mtFH')], w = $('mtWarn');
  if (MT.on && !(c[0] >= 0 && c[1] > c[0] && c[1] <= 1000 && f[0] >= 0 && f[1] > f[0] && f[1] <= 400)) {
    w.hidden = false; w.textContent = 'Check the numbers: each low must be below its high (carbs up to 1,000 g, fat up to 400 g).'; return; }
  const was = S.targets.mt, prev = S.targets;
  S.targets = { ...S.targets, mt: MT.on ? { on: true, c, f } : was ? { ...was, on: false } : undefined };
  if (!S.targets.mt) delete S.targets.mt;
  touchMeta(); openMtEdit(false); renderTotals(); if (typeof tab !== 'undefined' && tab === 'trends') safe(renderTrends); haptic();
  toast(MT.on ? 'Carb and fat targets on' : was?.on ? 'Carb and fat targets off' : 'Saved', { label: 'Undo', fn: () => { S.targets = prev; touchMeta(); renderAll(); } });
};

/* If the app was left open past midnight, jump from yesterday to the new day */
let lastToday = todayIso();
function checkNewDay() {
  const t = todayIso();
  if (t !== lastToday) { if (day === lastToday) day = t; lastToday = t; if (easeTick()) touchMeta(); renderAll(); }   // v130: this week's step
}
setInterval(checkNewDay, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { checkNewDay(); renderAll(); if (Sync.user) flush(); setTimeout(() => safe(adjCheck), 1200); } });

/* app feel: no pinch zoom (iOS ignores the viewport setting) */
['gesturestart', 'gesturechange'].forEach(t => document.addEventListener(t, e => e.preventDefault(), { passive: false }));

if (S.onboarded && easeTick()) touchMeta();   // v130: steps due since the app was last open
renderAll();
if (S.onboarded) { const md = loadDraft(); if (autoResume(md)) { markDraft('resumed', true); setTimeout(() => safe(() => resumeDraft(md.d, true)), 300); } }
if (!S.msInit && S.onboarded) { S.msInit = true; checkMilestones(true); }
if (!S.onboarded) showOnboarding(1);
else if (!REDUCED) document.body.classList.add('launch');
const SHARE_LAUNCH = shmHash() || (S.onboarded ? shmPendingCode() : '');   // v133: opened from a meal link (or one waiting since setup)
if (SHARE_LAUNCH && S.onboarded) shmClearHash();
if (ALERT_LAUNCH) setTimeout(() => safe(() => alertOpen(ALERT_LAUNCH.what, ALERT_LAUNCH.slot)), 500);   // v91: opened from an alert (What's new waits for the next launch)
else if (SHARE_LAUNCH) setTimeout(() => safe(() => shmInbound(SHARE_LAUNCH)), 600);   // v133 (What's new waits for the next launch)
else { setTimeout(() => safe(newsOnLaunch), 800); setTimeout(() => safe(adjCheck), 1600); }   // v89
/* v101: SIDEWAYS ROWS FADE AT BOTH ENDS. Kan, 7 Nov: What fits swiped to More ideas cut the first tile off hard at the left edge,
   while the right edge faded. Every row that scrolls sideways (.chips: units, meals, ranges; the What fits row; the recap cards) now
   gets .less while there's more to its left and .more while there's more to its right; style.css fades whichever ends apply.
   One scroll listener (capture, since scroll doesn't bubble) and one observer for rows that appear or change. */
var EDGE_SEL = '.chips, .fits-row, .rc-row', edgeRaf = 0;
function edgeFade(el) {
  const room = el.scrollWidth - el.clientWidth;
  el.classList.toggle('less', room > 4 && el.scrollLeft > 4);
  el.classList.toggle('more', room > 4 && el.scrollLeft < room - 4);
}
function edgeFadeAll() { document.querySelectorAll(EDGE_SEL).forEach(edgeFade); }
function edgeSoon() { if (!edgeRaf) edgeRaf = requestAnimationFrame(() => { edgeRaf = 0; edgeFadeAll(); }); }
document.addEventListener('scroll', e => { const t = e.target; if (t && t.matches && t.matches(EDGE_SEL)) edgeFade(t); }, { capture: true, passive: true });
new MutationObserver(edgeSoon).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open'] });
addEventListener('resize', edgeSoon); edgeSoon();
setTimeout(() => safe(regradeAll), 4000); setTimeout(() => safe(dietFillAll), 5000);   // v131: older scans get their allergens once, when you avoid something   // v103: hand-fixed foods that lost their Nutri-Score get it back
initSync();
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
