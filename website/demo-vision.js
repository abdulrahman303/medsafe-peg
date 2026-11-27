// MedSafe PEG — live camera tests for the walkthrough.
// Everything runs in the browser: code reading (BarcodeDetector / ZXing),
// printed-text reading (Tesseract.js, loaded on first use) and residue
// spot detection (plain image processing). No photo leaves the device.

const ZX_URL = 'https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/+esm';
const TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
let zxP, tessP, detector;
// A failed load (flaky venue wifi) is not cached, so the next scan retries.
const loadZX = () => (zxP ||= import(ZX_URL).catch((e) => { zxP = null; throw e; }));
const loadTess = () => (tessP ||= new Promise((res, rej) => {
  const s = document.createElement('script'); s.src = TESS_URL;
  s.onload = () => res(window.Tesseract); s.onerror = () => { tessP = null; rej(new Error('Text reader failed to load')); };
  document.head.appendChild(s);
}));

// ── Demo data ─────────────────────────────────────────────────────────────
const GTIN = { pexapan: '06285128019323', zetex: '06285147005758', prosta: '06285147003501' };
const hhmm = (d) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
// Two prescribed medicines: one due when the page is opened, one due 4 hours later.
const LATER_H = 4;
export const PATIENT = {
  name: 'Patient A', route: 'PEG tube',
  // The medicine due now (used across the walkthrough).
  drug: 'Pexapan 5 mg', generic: 'Apixaban', dose: '1 tablet', gtin: GTIN.pexapan, due: hhmm(new Date()),
  later: { drug: 'Zetex 10 mg', generic: 'Ezetimibe', dose: '1 tablet', gtin: GTIN.zetex, hours: LATER_H, due: hhmm(new Date(Date.now() + LATER_H * 3600e3)) },
};
const PRODUCTS = {
  [GTIN.pexapan]: { name: 'Pexapan 5 mg', generic: 'Apixaban', form: 'Film-coated tablet', maker: 'Jamjoom Pharma', crush: 'ok' },
  [GTIN.zetex]: { name: 'Zetex 10 mg', generic: 'Ezetimibe', form: 'Tablet', maker: 'Tabuk Pharmaceuticals', crush: 'ok' },
  [GTIN.prosta]: { name: 'Prosta-Tab PR 0.4 mg', generic: 'Tamsulosin hydrochloride', form: 'Prolonged-release tablet', maker: 'Tabuk Pharmaceuticals', crush: 'no', why: 'Prolonged-release tablet' },
};

// Do-not-crush rules. Dosage-form categories and named examples drawn from
// the ISMP "Oral Dosage Forms That Should Not Be Crushed" list and the NEWT
// enteral-tube guidelines. Demo subset only, not a clinical database.
const FORM_RULES = [
  [/\b(SR|XR|ER|CR|MR|XL|LA|CD)\b|SUSTAINED|EXTENDED|PROLONGED|MODIFIED[- ]?RELEASE|CONTROLLED[- ]?RELEASE|SLOW[- ]?RELEASE|RETARD|CHRONO|CONTINUS/, 'Modified-release dosage form'],
  [/ENTERIC|GASTRO[- ]?RESISTANT|\bEC\b|DELAYED[- ]?RELEASE/, 'Enteric-coated dosage form'],
  [/SOFT ?GELS?\b|SOFTGEL|LIQUID[- ]?FILLED|SOFT CAPSULE/, 'Softgel or liquid-filled capsule'],
  [/SUBLINGUAL|BUCCAL/, 'Sublingual or buccal dosage form'],
];
const NAMED = [
  ['Tamsulosin', /TAMSULOSIN/, 'Modified-release capsule'],
  ['Omeprazole', /\bOMEPRAZOLE/, 'Enteric-coated pellets'],
  ['Esomeprazole', /ESOMEPRAZOLE/, 'Enteric-coated pellets'],
  ['Lansoprazole', /LANSOPRAZOLE/, 'Enteric-coated granules'],
  ['Pantoprazole', /PANTOPRAZOLE/, 'Gastro-resistant tablet'],
  ['Rabeprazole', /RABEPRAZOLE/, 'Gastro-resistant tablet'],
  ['Mesalazine', /MESALAZINE|MESALAMINE/, 'Modified-release tablet'],
  ['Bisacodyl', /BISACODYL/, 'Enteric-coated tablet'],
  ['Dabigatran', /DABIGATRAN|PRADAXA/, 'Capsule must not be opened'],
  ['OxyContin', /OXYCONTIN/, 'Extended-release opioid'],
  ['MST Continus', /\bMST\b/, 'Modified-release opioid'],
  ['Adalat', /ADALAT/, 'Modified-release nifedipine'],
  ['Concerta', /CONCERTA/, 'Extended-release osmotic tablet'],
  ['Felodipine', /FELODIPINE/, 'Extended-release tablet'],
  ['Finasteride', /FINASTERIDE/, 'Hazardous drug · exposure risk to staff'],
  ['Dutasteride', /DUTASTERIDE/, 'Hazardous drug · exposure risk to staff'],
  ['Methotrexate', /METHOTREXATE/, 'Cytotoxic · exposure risk to staff'],
  ['Tamoxifen', /TAMOXIFEN/, 'Hazardous drug · exposure risk to staff'],
  ['Capecitabine', /CAPECITABINE/, 'Cytotoxic · exposure risk to staff'],
  ['Mycophenolate', /MYCOPHENOLATE/, 'Hazardous drug · exposure risk to staff'],
  ['Tacrolimus', /TACROLIMUS/, 'Hazardous drug · narrow therapeutic index'],
];
function dncFlags(T) {
  const out = [];
  NAMED.forEach(([n, re, why]) => { if (re.test(T)) out.push({ name: n, why }); });
  FORM_RULES.forEach(([re, why]) => { if (re.test(T)) out.push({ name: null, why }); });
  return out;
}

// ── GS1 parsing ───────────────────────────────────────────────────────────
const FIXED = { '00': 18, '01': 14, '02': 14, '11': 6, '13': 6, '15': 6, '17': 6, '20': 2 };
export function parseGS1(raw) {
  const s = raw.replace(/^\](d2|C1|Q3|e0)/, '');
  const out = {}; let i = 0, guard = 0;
  while (i < s.length && guard++ < 24) {
    if (s[i] === '\x1d') { i++; continue; }
    const ai = s.substr(i, 2);
    if (FIXED[ai]) { out[ai] = s.substr(i + 2, FIXED[ai]); i += 2 + FIXED[ai]; }
    else if (['10', '21', '22', '30', '91', '92'].includes(ai)) { let j = s.indexOf('\x1d', i + 2); if (j < 0) j = s.length; out[ai] = s.slice(i + 2, j); i = j; }
    else break;
  }
  // Some readers drop the GS separators: recover "lot 17yymmdd 21serial".
  if (out['10'] && out['10'].length > 20) {
    const m = out['10'].match(/^(.*?)17(\d{6})(?:21(.+))?$/);
    if (m) { out['10'] = m[1]; out['17'] = out['17'] || m[2]; if (m[3]) out['21'] = m[3]; }
    else { const n = out['10'].match(/^(.{1,20}?)21(.{6,20})$/); if (n) { out['10'] = n[1]; out['21'] = n[2]; } }
  }
  return out;
}
function expDate(yymmdd) {
  const y = 2000 + +yymmdd.slice(0, 2), m = +yymmdd.slice(2, 4); let d = +yymmdd.slice(4, 6);
  if (!d) d = new Date(y, m, 0).getDate();
  // Month as a word (25 Feb 2028): avoids day/month order confusion.
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1] || String(m);
  return { date: new Date(y, m - 1, d, 23, 59), label: `${d} ${mon} ${y}` };
}
const FMT = { DATA_MATRIX: 'DataMatrix', QR_CODE: 'QR code', EAN_13: 'Barcode (EAN-13)', EAN_8: 'Barcode (EAN-8)', UPC_A: 'Barcode (UPC-A)', UPC_E: 'Barcode (UPC-E)', CODE_128: 'Barcode (Code 128)' };

// ── Verdicts ──────────────────────────────────────────────────────────────
// Checks use plain wording: the label says the outcome, the detail says why.
// A blocked result shows only the failed checks plus `next` (what to do).
function build({ product, gtin, exp, flags = [], method, named }) {
  const isNow = !!product && product.gtin === PATIENT.gtin;
  const isLater = !!product && product.gtin === PATIENT.later.gtin;
  const isRx = isNow || isLater, L = PATIENT.later;
  const rx = isRx ? { ok: true, label: 'Prescribed', detail: `For ${PATIENT.name}` }
    : { ok: false, label: 'Not prescribed', detail: `Not on ${PATIENT.name}'s prescription list` };
  // Timing: only the medicine that is due now may be prepared.
  const timing = isNow ? { ok: true, label: 'Due now', detail: `Scheduled for ${PATIENT.due}` }
    : isLater ? { ok: false, label: 'Not due yet', detail: `Due at ${L.due}, in ${L.hours} hours` } : null;
  let crush;
  const why = product?.crush === 'no' ? product.why : flags[0]?.why;
  if (why) crush = { ok: false, label: 'Do not crush', detail: why };
  else if (product?.crush === 'ok') crush = { ok: true, label: 'Safe to crush', detail: 'Not on the do-not-crush list' };
  else crush = { ok: null, label: 'Crush check', detail: 'No do-not-crush flags found' };
  let expiry = null;
  if (exp) { const e = expDate(exp), expired = e.date < new Date(); expiry = expired ? { ok: false, label: 'Expired', detail: `Expired on ${e.label}` } : { ok: true, label: 'Not expired', detail: `Expires ${e.label}` }; }
  const checks = [rx, timing, crush, expiry].filter(Boolean);
  const ok = checks.every((c) => c.ok !== false);
  const fail = [crush, expiry, timing, rx].find((c) => c && c.ok === false);
  const title = product?.name || named || 'Unrecognised pack';
  const sub = product ? `${product.generic} · ${product.form}` : gtin ? 'Not in the demo product database' : 'Identified from printed text';
  const short = !fail ? '' : fail === crush ? 'Do not crush' : fail === expiry ? 'Expired pack' : fail === timing ? `Not due · next dose ${L.due}` : 'Not prescribed';
  const next = ok ? '' : isNow && fail === expiry ? `Use a pack of ${PATIENT.drug} that is in date.` : `Scan ${PATIENT.drug}, which is due now.`;
  return {
    ok, title, sub, checks, method, next,
    screen: ok ? ['VERIFIED', title, 'Matches prescription · crush approved'] : ['PREPARATION BLOCKED', title, short + (fail !== rx && !isRx ? ' · not prescribed' : '')],
  };
}

export function evaluateCode(text, format) {
  const clean = String(text).trim();
  const fmt = FMT[format] || 'Code';
  let gtin = null, g = {};
  if (/^\d{8,14}$/.test(clean)) gtin = clean.padStart(14, '0');
  else { g = parseGS1(clean); if (g['01']) gtin = g['01']; }
  if (!gtin) { const t = evaluateText(clean, 'Live test · ' + fmt); if (t) return t; }
  const product = gtin && PRODUCTS[gtin] ? { ...PRODUCTS[gtin], gtin } : null;
  return build({ product, gtin, exp: g['17'], method: 'Live test · ' + fmt });
}

const productFor = (gtin) => ({ ...PRODUCTS[gtin], gtin });
export function evaluateText(text, method = 'Live test · printed text') {
  const T = String(text).toUpperCase().replace(/[^A-Z0-9 \n.\-()/]/g, ' ');
  if (T.replace(/[^A-Z]/g, '').length < 4) return null;
  let product = null;
  const gm = T.match(/GTIN\.?\s*(\d{14})/);
  if (gm && PRODUCTS[gm[1]]) product = productFor(gm[1]);
  else if (/PEXAPAN|APIXABAN/.test(T)) product = productFor(GTIN.pexapan);
  else if (/ZETEX|EZETIMIBE/.test(T)) product = productFor(GTIN.zetex);
  else if (/PROSTA.?TAB/.test(T)) product = productFor(GTIN.prosta);
  const flags = product ? [] : dncFlags(T);
  const named = flags.find((f) => f.name)?.name;
  if (!product && !flags.length) return null;
  const em = T.match(/EXP(?:IRY)?\.?\s*(\d{2})[\s/.\-]*(20\d{2})/);
  return build({ product, gtin: product?.gtin, exp: em ? em[2].slice(2) + em[1] + '00' : null, flags, method, named });
}

export function notIdentified(method) {
  return {
    ok: false, title: 'Medicine not identified', sub: 'No readable code or name on the pack', method,
    checks: [{ ok: false, label: 'Not identified', detail: 'The code and name on the pack could not be read' }],
    next: 'Rescan the pack, or contact the pharmacist.',
    screen: ['PREPARATION BLOCKED', 'Not identified', 'Rescan or contact pharmacist'],
  };
}

export function simulatedVerify() {
  return build({ product: productFor(PATIENT.gtin), gtin: PATIENT.gtin, exp: '280225', method: 'Simulated' });
}

// ── Code reading ──────────────────────────────────────────────────────────
async function decodeCanvas(c, hard) {
  if ('BarcodeDetector' in window) {
    try {
      if (!detector) {
        const want = ['data_matrix', 'qr_code', 'ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'];
        const have = await window.BarcodeDetector.getSupportedFormats();
        detector = new window.BarcodeDetector({ formats: want.filter((f) => have.includes(f)) });
      }
      const r = await detector.detect(c);
      if (r.length) return { text: r[0].rawValue, format: r[0].format.toUpperCase() };
    } catch (e) { /* fall through to ZXing */ }
  }
  const m = await loadZX();
  const g = c.getContext('2d', { willReadFrequently: true });
  const d = g.getImageData(0, 0, c.width, c.height).data;
  const lum = new Uint8ClampedArray(c.width * c.height);
  for (let i = 0; i < lum.length; i++) lum[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;
  const F = m.BarcodeFormat;
  const hints = new Map([[m.DecodeHintType.POSSIBLE_FORMATS, [F.DATA_MATRIX, F.QR_CODE, F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128]]]);
  if (hard) hints.set(m.DecodeHintType.TRY_HARDER, true);
  for (const B of [m.HybridBinarizer, m.GlobalHistogramBinarizer]) {
    try {
      const r = new m.MultiFormatReader().decode(new m.BinaryBitmap(new B(new m.RGBLuminanceSource(lum, c.width, c.height))), hints);
      return { text: r.getText(), format: F[r.getBarcodeFormat()] };
    } catch (e) { /* not found */ }
  }
  return null;
}
// Likely code positions in a photo: dense patches with strong edges in both
// directions. ZXing only finds a DataMatrix when the image centre lies on the
// code, so each spot becomes a crop centred on it. Returns pixel boxes.
function codeSpots(img, W, H, perScale = 4, scales = [0.045, 0.065, 0.09, 0.13, 0.19]) {
  // 640 px keeps a small code's squares sharp enough to stand out from text.
  const sc = Math.min(1, 640 / Math.max(W, H)), w = Math.max(8, Math.round(W * sc)), h = Math.max(8, Math.round(H * sc));
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data, L = new Float32Array(w * h);
  for (let i = 0; i < L.length; i++) L[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  const S = w + 1, IX = new Float64Array(S * (h + 1)), IY = new Float64Array(S * (h + 1));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, ex = x + 1 < w ? Math.abs(L[i + 1] - L[i]) : 0, ey = y + 1 < h ? Math.abs(L[i + w] - L[i]) : 0, k = (y + 1) * S + x + 1;
    IX[k] = ex + IX[k - 1] + IX[k - S] - IX[k - S - 1]; IY[k] = ey + IY[k - 1] + IY[k - S] - IY[k - S - 1];
  }
  const box = (I, x0, y0, n) => I[(y0 + n) * S + x0 + n] - I[y0 * S + x0 + n] - I[(y0 + n) * S + x0] + I[y0 * S + x0];
  const out = [];
  for (const f of scales) {
    const n = Math.round(f * Math.max(w, h)); if (n >= Math.min(w, h)) continue;
    const pts = [];
    const st = Math.max(2, n >> 3);
    for (let y = 0; y + n <= h; y += st) for (let x = 0; x + n <= w; x += st) pts.push([Math.min(box(IX, x, y, n), box(IY, x, y, n)), x + n / 2, y + n / 2]);
    pts.sort((a, b) => b[0] - a[0]);
    const picked = [];
    for (const p of pts) { if (picked.length >= perScale) break; if (picked.every((q) => Math.hypot(q[1] - p[1], q[2] - p[2]) > n)) picked.push(p); }
    picked.forEach(([, cx, cy]) => { const side = (n * 1.8) / sc; out.push([cx / sc - side / 2, cy / sc - side / 2, side, side]); });
  }
  return out;
}
// Small crops are enlarged (up to 3×, to ~360 px): ZXing reads small, low-resolution codes far better that way.
const cropCanvas = (src, x, y, w, h, max, out = document.createElement('canvas')) => {
  const m = Math.max(w, h), s = m < 360 ? Math.min(3, 360 / m) : Math.min(1, max / m);
  out.width = Math.max(1, Math.round(w * s)); out.height = Math.max(1, Math.round(h * s));
  const g = out.getContext('2d'); g.imageSmoothingQuality = 'high'; g.fillStyle = '#fff'; g.fillRect(0, 0, out.width, out.height);
  g.drawImage(src, x, y, w, h, 0, 0, out.width, out.height);
  return out;
};
// Live scan helper: decode crops centred on code-like patches of a frame.
async function decodeSpots(c) {
  const sub = document.createElement('canvas');
  for (const [x, y, w, h] of codeSpots(c, c.width, c.height, 2, [0.08, 0.11, 0.16, 0.22])) {
    const r = await decodeCanvas(cropCanvas(c, x, y, w, h, 600, sub), false); if (r) return r;
  }
  return null;
}
export async function decodeImageHard(img) {
  const W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
  const regions = [[0, 0, W, H]];
  try { regions.push(...codeSpots(img, W, H)); } catch (e) { /* fall back to the fixed grid */ }
  regions.push([W * 0.2, H * 0.2, W * 0.6, H * 0.6]);
  for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) regions.push([W * x * 0.25, H * y * 0.25, W * 0.5, H * 0.5]);
  const c = document.createElement('canvas');
  for (const [x, y, w, h] of regions) {
    const r = await decodeCanvas(cropCanvas(img, x, y, w, h, 1600, c), true); if (r) return r;
  }
  return null;
}
async function readText(src) {
  const T = await loadTess();
  const { data } = await T.recognize(src, 'eng');
  return data.text || '';
}

// ── Residue spot detection ────────────────────────────────────────────────
// Finds the glass container's bottom. Seen from above on black paper, the base
// of the container shows as a ring that is bright inside and dark outside, with
// the scalloped floor, a ring of moulded loops and a dark centre inside it, all
// sharing one centre. Edges vote along their gradient towards the brighter side
// at every radius, so the circle with the most support all the way round wins.
// A photo only counts as the container when that circle is strong, black paper
// shows through the floor, at least two rings share its centre and the centre is
// not brighter than the glass. Levels are judged against the container's own
// glass, so a phone that brightens or darkens the picture gives the same answer.
// L is an M×M luminance image. Returns { ok, x, y, r, ... } in M px (r = the base
// circle); ok is false when the checks fail.
export const FLOOR_CHECK = { score: 0.35, dark: 0.55, rings: 0.45, rings2: 0.3, centre: 1.0, edge: 0.15, rmax: 0.47 }; // set on the container photos and brightened, darkened, blurred and shifted versions of them
export function findFloor(L, M) {
  const gx = new Float32Array(M * M), gy = new Float32Array(M * M), mag = new Float32Array(M * M);
  for (let y = 1; y < M - 1; y++) for (let x = 1; x < M - 1; x++) {
    const i = y * M + x, a = L[i - M - 1], b = L[i - M], c = L[i - M + 1], d = L[i - 1], e = L[i + 1], f = L[i + M - 1], g = L[i + M], h = L[i + M + 1];
    gx[i] = c + 2 * e + h - a - 2 * d - f; gy[i] = f + 2 * g + h - a - 2 * b - c; mag[i] = Math.hypot(gx[i], gy[i]);
  }
  const sorted = Float32Array.from(mag).sort(), et = Math.max(30, sorted[Math.floor(sorted.length * 0.85)]);
  const ex = [], ey = [], eu = [], ev = [];
  for (let y = 1; y < M - 1; y++) for (let x = 1; x < M - 1; x++) { const i = y * M + x; if (mag[i] >= et) { ex.push(x); ey.push(y); eu.push(gx[i] / mag[i]); ev.push(gy[i] / mag[i]); } }
  // 1. Circle votes: one accumulator per radius, each smoothed over 5×5 centres and ±1 radius.
  const r0 = Math.round(M * 0.25), r1 = Math.round(M * FLOOR_CHECK.rmax), NR = r1 - r0 + 1, S = M + 1;
  const box = [];
  for (let k = 0; k < NR; k++) {
    const r = r0 + k, acc = new Float32Array(M * M);
    for (let j = 0; j < ex.length; j++) {
      const X = Math.round(ex[j] + eu[j] * r), Y = Math.round(ey[j] + ev[j] * r);
      if (X >= 0 && Y >= 0 && X < M && Y < M) acc[Y * M + X] += 1;
    }
    const I = new Float32Array(S * S);
    for (let y = 0; y < M; y++) for (let x = 0; x < M; x++) I[(y + 1) * S + x + 1] = acc[y * M + x] + I[y * S + x + 1] + I[(y + 1) * S + x] - I[y * S + x];
    box.push(I);
  }
  const bsum = (I, x, y) => { const x0 = Math.max(0, x - 2), y0 = Math.max(0, y - 2), x1 = Math.min(M, x + 3), y1 = Math.min(M, y + 3); return I[y1 * S + x1] - I[y0 * S + x1] - I[y1 * S + x0] + I[y0 * S + x0]; };
  let best = -1, bx = M / 2, by = M / 2, br = r0; const m0 = Math.round(M * FLOOR_CHECK.edge), m1 = M - m0;
  for (let k = 0; k < NR; k++) for (let y = m0; y < m1; y++) for (let x = m0; x < m1; x++) {
    let s = 0; for (let dk = -1; dk <= 1; dk++) { const kk = k + dk; if (kk >= 0 && kk < NR) s += bsum(box[kk], x, y); }
    s /= 2 * Math.PI * (r0 + k);
    if (s > best) { best = s; bx = x; by = y; br = r0 + k; }
  }
  // 2. Black paper must show through the floor, and the centre must not be bright. Both are measured
  // relative to the container's own glass (the band just inside the base ring), so a phone that
  // brightens or darkens the picture gives the same answer.
  const fl = [], ce = [], wa = [];
  for (let y = 0; y < M; y++) for (let x = 0; x < M; x++) {
    const d = Math.hypot(x - bx, y - by), v = L[y * M + x];
    if (d < 0.68 * br) fl.push(v); if (d < 0.3 * br) ce.push(v); if (d > 0.72 * br && d < 0.97 * br) wa.push(v);
  }
  const srt = (a) => a.sort((p, q) => p - q), pq = (a, f) => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * f))] : 255;
  srt(fl); srt(ce); srt(wa);
  const black = pq(fl, 0.1), wall = pq(wa, 0.75), span = Math.max(25, wall - black);
  const dark = black / Math.max(60, wall), centre = (pq(ce, 0.5) - black) / span;
  // 3. Several rings around the same centre: radial edges covering most of the way round at one radius.
  const NB = Math.ceil(br / 2) + 2, cov = new Uint8Array(NB * 72);
  for (let j = 0; j < ex.length; j++) {
    const dx = ex[j] - bx, dy = ey[j] - by, d = Math.hypot(dx, dy);
    if (d < M * 0.1 || d >= br) continue;
    if (Math.abs((eu[j] * dx + ev[j] * dy) / d) < 0.9) continue;
    const a = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * 72) % 72;
    cov[(d / 2 | 0) * 72 + a] = 1;
  }
  const cv = new Float32Array(NB);
  for (let b = Math.round(M * 0.05); b < NB; b++) { let n = 0; for (let a = 0; a < 72; a++) n += cov[b * 72 + a]; cv[b] = n / 72; }
  let rings = 0, rb = 0; for (let b = 0; b < NB; b++) if (cv[b] > rings) { rings = cv[b]; rb = b; }
  // A second ring at a clearly different radius: a glass container shows several (base, scalloped edge, loops, centre).
  let rings2 = 0; for (let b = 0; b < NB; b++) if (Math.abs(b - rb) >= 4) rings2 = Math.max(rings2, cv[b]);
  const C = FLOOR_CHECK, ok = best >= C.score && dark <= C.dark && rings >= C.rings && rings2 >= C.rings2 && centre <= C.centre;
  return { ok, x: bx, y: by, r: br, score: best, dark, rings, rings2, centre, black, wall };
}

// Residue check for the glass demo container on black paper. Only the inside of
// the floor is analysed (a circle inside the scalloped edge): the walls'
// reflections and the scallops would otherwise read as residue. Through clean
// glass the floor shows the black paper; powder, dry or mixed with water, shows
// as a white film and as many small white grains. Two measures are combined:
// how much of the floor is clearly white, and how many small round white grains
// stand out from their surroundings (counted at half resolution, where a soft
// video frame still shows them). A phone that brightens the picture also raises
// the floor's black level, so the grain bar is scaled by it; a blurred frame
// shows fewer fine grains than coarse ones, so the decision limit is relaxed
// for it. Tuned on photos of the real container under brightened, darkened,
// blurred, compressed and shifted versions: clean ≤ 10.3, with powder ≥ 13.2.
export const RESIDUE_TUNING = { floor: 0.55, white: 150, lift: 70, minBlob: 6, hat: 7, grain: 40, grain2: 30, whiteRef: 0.1, grainRef: 30, sharpRef: 1.6, blurPow: 1.5, limit: 11.4 };
export function analyzeResidue(src, sx, sy, side) {
  const T = RESIDUE_TUNING;
  const lum = (g, n) => { const d = g.getImageData(0, 0, n, n).data, L = new Float32Array(n * n); for (let i = 0; i < L.length; i++) L[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]; return L; };
  // 1. Find the container's base in a small copy of the region.
  const M = 240, c0 = document.createElement('canvas'); c0.width = c0.height = M;
  const g0 = c0.getContext('2d', { willReadFrequently: true }); g0.drawImage(src, sx, sy, side, side, 0, 0, M, M);
  const ff = findFloor(lum(g0, M), M), fl = ff.ok ? ff : null;
  let fx = sx + side / 2, fy = sy + side / 2, fr = side * 0.43 * T.floor;
  if (fl) { const k = side / M; fx = sx + fl.x * k; fy = sy + fl.y * k; fr = fl.r * k * T.floor; }
  // 2. Re-crop so the analysed floor circle sits at 0.43·N (the overlay's ring).
  const N = 384, cs = (2 * fr) / 0.86, c = document.createElement('canvas'); c.width = c.height = N;
  const g = c.getContext('2d', { willReadFrequently: true }); g.fillStyle = '#000'; g.fillRect(0, 0, N, N);
  g.drawImage(src, fx - cs / 2, fy - cs / 2, cs, cs, 0, 0, N, N);
  const L = lum(g, N), C = N / 2, r1 = N * 0.43;
  const mask = new Uint8Array(N * N), lv = [];
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if ((x - C) ** 2 + (y - C) ** 2 < r1 * r1) { const i = y * N + x; mask[i] = 1; lv.push(L[i]); }
  const area = lv.length || 1;
  // 3. White film: pixels clearly brighter than the floor's dark level (black paper through the glass).
  const sl = Float32Array.from(lv).sort(), q = (f) => sl[Math.min(sl.length - 1, Math.floor(sl.length * f))] || 0;
  const Lg = q(0.5), dark = q(0.1), thr = Math.max(T.white, dark + T.lift);
  const white = new Uint8Array(N * N); let wpx = 0;
  for (let i = 0; i < white.length; i++) if (mask[i] && L[i] > thr) { white[i] = 1; wpx++; }
  // 4. Grains: small bright things (brightness minus a grey opening of the image).
  const opening = (A, n, k) => { // separable square min then max filter of size k on an n×n image
    const h = k >> 1, pass = (S, fn) => {
      const B = new Float32Array(n * n), O = new Float32Array(n * n);
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { let v = S[y * n + x]; for (let d = -h; d <= h; d++) v = fn(v, S[y * n + Math.min(n - 1, Math.max(0, x + d))]); B[y * n + x] = v; }
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { let v = B[y * n + x]; for (let d = -h; d <= h; d++) v = fn(v, B[Math.min(n - 1, Math.max(0, y + d)) * n + x]); O[y * n + x] = v; }
      return O;
    };
    return pass(pass(A, Math.min), Math.max);
  };
  const groups = (map, n, fn) => {
    const seen = new Uint8Array(n * n);
    for (let i = 0; i < map.length; i++) {
      if (!map[i] || seen[i]) continue;
      const st = [i], pts = []; seen[i] = 1; let sxm = 0, sym = 0, x0 = n, x1 = 0, y0 = n, y1 = 0;
      while (st.length) {
        const j = st.pop(), x = j % n, y = (j / n) | 0; pts.push(j); sxm += x; sym += y;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx, Y = y + dy, k = Y * n + X; if (X >= 0 && Y >= 0 && X < n && Y < n && map[k] && !seen[k]) { seen[k] = 1; st.push(k); } }
      }
      const m = pts.length, w = x1 - x0 + 1, h = y1 - y0 + 1;
      fn(pts, m, w, h, m / (w * h), Math.max(w, h) / Math.min(w, h), sxm / m, sym / m);
    }
  };
  // Full resolution: fine grains (also what is drawn on the result).
  const open1 = opening(L, N, T.hat), grainPx = new Uint8Array(N * N);
  for (let i = 0; i < grainPx.length; i++) if (mask[i] && L[i] - open1[i] > T.grain) grainPx[i] = 1;
  // Half resolution: coarser grains. The bar rises with the black level (a brightened picture).
  const H = N >> 1, L2 = new Float32Array(H * H), m2 = new Uint8Array(H * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < H; x++) { const i = 2 * y * N + 2 * x; L2[y * H + x] = (L[i] + L[i + 1] + L[i + N] + L[i + N + 1]) / 4; m2[y * H + x] = mask[i]; }
  const expo = Math.min(3, Math.max(0.5, ff.black / 40)), open2 = opening(L2, H, 5), g2map = new Uint8Array(H * H), g2raw = new Uint8Array(H * H);
  for (let i = 0; i < g2map.length; i++) if (m2[i]) { const d = L2[i] - open2[i]; if (d > T.grain2 * expo) g2map[i] = 1; if (d > T.grain2) g2raw[i] = 1; }
  // 5. Group into blobs. White blobs: drop noise and thin streaks (glints, moulded ridges, water lines).
  const keep = new Uint8Array(N * N), blobs = []; let total = 0, edges = 0, grains = 0, grains2 = 0;
  groups(white, N, (pts, n, w, h, fill, aspect, x, y) => {
    if (n < T.minBlob) return;
    if ((aspect >= 3.5 && fill < 0.45) || (Math.max(w, h) >= N * 0.2 && fill < 0.15) || (aspect >= 2.2 && n < 120)) { edges++; return; }
    blobs.push({ x, y, n }); total += n; pts.forEach((j) => { keep[j] = 1; });
  });
  groups(grainPx, N, (pts, n, w, h, fill, aspect) => {
    if (n < 2 || n > 40 || aspect > 2.5 || fill < 0.4) return;
    grains++; pts.forEach((j) => { if (!keep[j]) { keep[j] = 1; total++; } });
  });
  let coarse = 0; // same bar at every exposure: used only to judge sharpness
  groups(g2map, H, (pts, n, w, h, fill, aspect) => { if (n <= 12 && aspect <= 2.5 && fill >= 0.4) grains2++; });
  groups(g2raw, H, (pts, n, w, h, fill, aspect) => { if (n <= 12 && aspect <= 2.5 && fill >= 0.4) coarse++; });
  blobs.sort((a, b) => b.n - a.n);
  // 6. Decide. Sharpness: a blurred frame loses fine grains first, so fine/coarse drops; the limit is relaxed for it.
  const whiteCov = wpx / area, sharp = (grains + 5) / (coarse + 5);
  const blur = Math.pow(Math.min(1, Math.max(0.4, sharp / T.sharpRef)), T.blurPow);
  const score = (whiteCov / T.whiteRef + grains2 / T.grainRef) / blur, residue = !!fl && score >= T.limit;
  if (!residue) { blobs.length = 0; keep.fill(0); total = 0; }
  const coverage = total / area;
  const quality = !fl ? 'Could not find the bottom of the glass container. Hold the phone straight above it with the whole container inside the circle.' : '';
  return { residue, coverage, spots: residue ? blobs.length + grains : 0, edges, blobs: blobs.slice(0, 60), crop: c, spot: keep, N, quality, floor: !!fl, at: fl && { x: fx, y: fy, r: fl.r * side / M }, debug: { thr, dark, Lg, whiteCov, grains, grains2, sharp, expo, score, fl: ff } };
}

export function drawResidue(res, out) {
  const N = res.N, S = out.width, k = S / N, g = out.getContext('2d');
  g.clearRect(0, 0, S, S); g.drawImage(res.crop, 0, 0, S, S);
  const ov = g.getImageData(0, 0, S, S), d = ov.data;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const i = ((y / k) | 0) * N + ((x / k) | 0), o = (y * S + x) * 4;
    if (res.spot[i]) { d[o] = 255; d[o + 1] = 40; d[o + 2] = 30; }
    else if ((x - S / 2) ** 2 + (y - S / 2) ** 2 > (S * 0.43) ** 2) { d[o] *= 0.35; d[o + 1] *= 0.35; d[o + 2] *= 0.35; }
  }
  g.putImageData(ov, 0, 0);
  g.lineWidth = Math.max(2, S / 160); g.strokeStyle = 'rgba(255,255,255,0.85)';
  g.beginPath(); g.arc(S / 2, S / 2, S * 0.43, 0, Math.PI * 2); g.stroke();
  g.strokeStyle = '#FF3B2E';
  res.blobs.forEach((b) => { g.beginPath(); g.arc(b.x * k, b.y * k, (Math.sqrt(b.n / Math.PI) + 6) * k, 0, Math.PI * 2); g.stroke(); });
}

// ── Camera overlay ────────────────────────────────────────────────────────
const loadImg = (file) => new Promise((res, rej) => {
  const u = URL.createObjectURL(file); const i = new Image();
  i.onload = () => { URL.revokeObjectURL(u); res(i); };
  i.onerror = () => { URL.revokeObjectURL(u); rej(new Error('Could not open this image')); };
  i.src = u;
});

export function openCamera(kind) {
  const verify = kind === 'verify';
  return new Promise((resolve) => {
    const el = document.createElement('div'); el.className = 'cam';
    el.innerHTML = `<video playsinline muted autoplay></video>
      <div class="cam-shade"><div class="cam-guide ${verify ? 'rect' : 'circle'}"></div></div><div class="cam-lock"></div>
      <div class="cam-top"><div><div class="mono">${verify ? '02 · Verify' : '07 · Check residue'}</div><div class="cam-title">${verify ? 'Scan the medicine pack' : 'Photograph the empty glass container'}</div></div><button class="btn ghost sm" data-a="close">Close</button></div>
      <div class="cam-bot"><p class="cam-hint"></p><div class="cam-row"></div></div>
      <input type="file" accept="image/*" hidden>`;
    document.body.appendChild(el);
    const video = el.querySelector('video'), guide = el.querySelector('.cam-guide'), hint = el.querySelector('.cam-hint'), row = el.querySelector('.cam-row'), file = el.querySelector('input');
    let stream = null, stopped = false, t0 = performance.now(), busy = false;
    const finish = (v) => { stopped = true; stream?.getTracks().forEach((t) => t.stop()); el.remove(); resolve(v); };
    el.querySelector('[data-a=close]').onclick = () => finish(null);
    const setRow = (btns) => { row.innerHTML = ''; btns.forEach(([label, cls, fn]) => { const b = document.createElement('button'); b.className = 'btn ' + cls; b.innerHTML = label; b.onclick = fn; row.appendChild(b); }); };
    const say = (t) => { hint.textContent = t; };
    const pick = () => {
      if (!verify) { // pause auto-capture while the photo picker is open; resume if it is cancelled
        unwatch();
        file.addEventListener('cancel', () => { if (!stopped && stream && !el.querySelector('.cam-result')) live(); }, { once: true });
      }
      file.click();
    };

    const guideRect = (k = 1) => {
      const vw = video.videoWidth, vh = video.videoHeight, vr = video.getBoundingClientRect();
      const s = Math.max(vr.width / vw, vr.height / vh), dx = (vr.width - vw * s) / 2, dy = (vr.height - vh * s) / 2;
      const gr = guide.getBoundingClientRect();
      let w = gr.width / s * k, h = gr.height / s * k;
      const cx = (gr.left - vr.left - dx) / s + gr.width / s / 2, cy = (gr.top - vr.top - dy) / s + gr.height / s / 2;
      const x = Math.max(0, cx - w / 2), y = Math.max(0, cy - h / 2);
      return { x, y, w: Math.min(vw - x, w), h: Math.min(vh - y, h) };
    };

    // Residue: the guide region is checked several times a second. When the container is found in three
    // frames in a row (in the same place), the sharpest of them is analysed, so there is no shutter to
    // time and no blurred shot. A green ring shows where the container was found.
    const lock = el.querySelector('.cam-lock'), small = document.createElement('canvas'); small.width = small.height = 240;
    const grab = (max = 1000) => {
      const r = guideRect(1.35), side = Math.min(r.w, r.h), x = r.x + (r.w - side) / 2, y = r.y + (r.h - side) / 2;
      const c = document.createElement('canvas'), s = Math.min(1, max / side); c.width = c.height = Math.max(1, Math.round(side * s));
      c.getContext('2d').drawImage(video, x, y, side, side, 0, 0, c.width, c.height);
      return { c, x, y, side };
    };
    const detect = (f) => {
      const g = small.getContext('2d', { willReadFrequently: true }); g.drawImage(f.c, 0, 0, 240, 240);
      const d = g.getImageData(0, 0, 240, 240).data, L = new Float32Array(240 * 240);
      for (let i = 0; i < L.length; i++) L[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
      let sharp = 0; // sum of squared Laplacian: higher = sharper frame
      for (let y = 1; y < 239; y++) for (let x = 1; x < 239; x++) { const i = y * 240 + x, v = 4 * L[i] - L[i - 1] - L[i + 1] - L[i - 240] - L[i + 240]; sharp += v * v; }
      f.ff = findFloor(L, 240); f.sharp = sharp; return f;
    };
    const showLock = (f) => {
      if (!f) { lock.style.display = 'none'; return; }
      const vr = video.getBoundingClientRect(), er = el.getBoundingClientRect(), vw = video.videoWidth, vh = video.videoHeight;
      const s = Math.max(vr.width / vw, vr.height / vh), dx = (vr.width - vw * s) / 2, dy = (vr.height - vh * s) / 2, k = f.side / 240;
      const cx = vr.left - er.left + dx + (f.x + f.ff.x * k) * s, cy = vr.top - er.top + dy + (f.y + f.ff.y * k) * s, rr = f.ff.r * k * s;
      Object.assign(lock.style, { display: 'block', left: `${cx - rr}px`, top: `${cy - rr}px`, width: `${2 * rr}px`, height: `${2 * rr}px` });
    };
    let watchId = 0;
    const unwatch = () => { watchId++; showLock(null); };
    const watch = () => {
      const id = ++watchId; let hits = [], since = performance.now(), told = false;
      const tick = () => {
        if (stopped || id !== watchId) return;
        if (video.readyState >= 2 && video.videoWidth) {
          const f = detect(grab()), prev = hits[hits.length - 1];
          if (!f.ff.ok) hits = [];
          else if (prev && Math.hypot(f.ff.x - prev.ff.x, f.ff.y - prev.ff.y) < 14 && Math.abs(f.ff.r - prev.ff.r) < 12) hits.push(f);
          else hits = [f];
          showLock(f.ff.ok ? f : null);
          if (f.ff.ok) { say('Container found. Hold still…'); told = false; since = performance.now(); }
          else if (!told && performance.now() - since > 2500) { told = true; say('Looking for the glass container. Hold the phone straight above it, with the whole container inside the circle.'); }
          if (hits.length >= 3) {
            const best = hits.reduce((a, b) => (b.sharp > a.sharp ? b : a));
            unwatch(); navigator.vibrate?.(60);
            return showResidue(best.c, 0, 0, best.c.width);
          }
        }
        setTimeout(tick, 220);
      };
      tick();
    };

    const showResidue = (src, sx, sy, side) => {
      // If the inner bottom isn't found in this crop, try a slightly tighter and a slightly looser crop
      // around the same centre. The floor search can miss at one framing and succeed at another, so a retry
      // only counts when both other crops find the floor (one lucky match on another photo is not enough).
      const W = src.videoWidth || src.naturalWidth || src.width, H = src.videoHeight || src.naturalHeight || src.height;
      const cx = sx + side / 2, cy = sy + side / 2;
      const at = (f) => {
        const s = Math.min(side * f, W, H);
        const x = Math.min(Math.max(0, cx - s / 2), W - s), y = Math.min(Math.max(0, cy - s / 2), H - s);
        return analyzeResidue(src, x, y, s);
      };
      unwatch();
      let res = at(1);
      if (!res.floor) {
        const tight = at(0.89), loose = at(1.11);
        if (tight.floor && loose.floor) res = tight;
      }
      const retake = () => { el.querySelector('.cam-result')?.remove(); live(); };
      if (!res.floor) {
        // Without the inner bottom there is nothing reliable to judge: ask for another photo instead of guessing.
        const box = document.createElement('div'); box.className = 'cam-result';
        box.innerHTML = `<div class="cam-verdict">Glass container not found</div><p class="cam-hint">${res.quality}</p>`;
        el.appendChild(box); say('Try again with the whole glass container inside the circle.');
        return setRow([['Retake', '', retake], ['Upload photo', 'ghost', pick]]);
      }
      const out = document.createElement('canvas'); out.width = out.height = 640; drawResidue(res, out);
      const ok = !res.residue;
      const box = document.createElement('div'); box.className = 'cam-result';
      box.innerHTML = `<div class="cam-verdict ${ok ? 'ok' : 'bad'}"><i></i>${ok ? 'No visible residue' : 'Residue detected'}</div>
        <div class="mono">${(res.coverage * 100).toFixed(2)}% of floor · ${res.spots} spot${res.spots === 1 ? '' : 's'}</div>${res.quality ? `<p class="cam-hint">${res.quality}</p>` : ''}`;
      box.prepend(out);
      el.appendChild(box);
      say(ok ? 'No powder stands out on the glass.' : 'Red marks show powder left on the glass.');
      const use = () => finish({ type: 'residue', ok, coverage: res.coverage, spots: res.spots, img: out.toDataURL('image/jpeg', 0.8) });
      // Residue found: no Retake, so the walkthrough always goes on to "Flush and re-check".
      setRow(ok ? [['Use this result', '', use], ['Retake', 'ghost', retake]]
        : [['Continue', '', use]]);
    };

    const ocrFrom = async (src) => {
      busy = true; say('Reading printed text… (first use downloads the text reader)'); setRow([]);
      try {
        const r = evaluateText(await readText(src));
        if (r) return finish({ type: 'code', result: r });
        say('Could not identify the pack. Scan again with the code in view, or record it as not identified.');
        busy = false; live(); return setRow([['Scan again', '', () => live()], ['Not identified', 'ghost', () => finish({ type: 'code', result: notIdentified('Live test · camera') })]]);
      } catch (e) { say('Text reader unavailable. Check the connection and try again.'); }
      busy = false; live();
    };

    file.onchange = async () => {
      const f = file.files[0]; file.value = ''; if (!f) return;
      let img;
      try { img = await loadImg(f); } catch (e) { say('Could not open that photo. Try a JPEG or PNG image.'); return; }
      const W = img.naturalWidth, H = img.naturalHeight;
      if (!verify) { const side = Math.min(W, H) * 0.9; el.querySelector('.cam-result')?.remove(); return showResidue(img, (W - side) / 2, (H - side) / 2, side); }
      busy = true; say('Looking for a code in the photo…'); setRow([]);
      let hit = null;
      try { hit = await decodeImageHard(img); } catch (e) { /* code reader unavailable: fall back to text */ }
      if (stopped) return;
      if (hit) return finish({ type: 'code', result: evaluateCode(hit.text, hit.format) });
      const c = document.createElement('canvas'), s = Math.min(1, 2000 / Math.max(W, H)); c.width = W * s; c.height = H * s;
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      ocrFrom(c);
    };

    const live = () => {
      if (!stream) {
        say('Camera not available here. It needs the secure (https) link and camera permission. You can still upload a photo.');
        setRow([['Upload photo', '', pick]]); return;
      }
      if (verify) {
        say('Hold the code inside the frame, about 10–15 cm from the camera.');
        setRow([['Upload photo', 'ghost', pick]]);
        t0 = performance.now(); busy = false;
      } else {
        say('Place the glass container on black paper and hold the phone straight above it, with the whole container inside the circle. It checks automatically.');
        setRow([['<span class="shutter"></span>Take photo', '', async () => {
          if (!video.videoWidth) return say('The camera is still starting. Try again in a moment.');
          // Manual shot: try a short burst of frames (a margin around the guide keeps the base fully in view).
          unwatch(); setRow([]); say('Checking…');
          let f;
          for (let i = 0; i < 5 && !stopped; i++) { f = detect(grab()); if (f.ff.ok) break; await new Promise((r) => setTimeout(r, 150)); }
          if (!stopped) showResidue(f.c, 0, 0, f.c.width);
        }], ['Upload photo', 'ghost', pick]]);
        watch();
      }
    };

    const work = document.createElement('canvas');
    let textOffered = false, frame = 0;
    const scan = async () => {
      if (stopped) return;
      if (!busy && video.readyState >= 2 && video.videoWidth) {
        // Even frames decode the whole guide region (1.3× and 0.95× in turn). Odd frames decode
        // crops centred on code-like patches inside it: the iPhone decoder (ZXing) only finds a
        // DataMatrix under the crop centre, and this lets the code sit anywhere in the frame.
        const f = frame++, spots = f % 2 === 1, k = spots || f % 4 === 0 ? 1.3 : 0.95;
        const r = guideRect(k), s = Math.min(1, (k > 1 ? 900 : 1200) / r.w);
        work.width = Math.round(r.w * s); work.height = Math.round(r.h * s);
        work.getContext('2d', { willReadFrequently: true }).drawImage(video, r.x, r.y, r.w, r.h, 0, 0, work.width, work.height);
        let hit = null; try { hit = spots ? await decodeSpots(work) : await decodeCanvas(work, false); } catch (e) { /* keep scanning */ }
        if (hit && !stopped) { navigator.vibrate?.(60); return finish({ type: 'code', result: evaluateCode(hit.text, hit.format) }); }
        if (!textOffered && performance.now() - t0 > 6000) {
          textOffered = true;
          setRow([['Read printed text instead', '', () => {
            const c = document.createElement('canvas'), s2 = Math.min(1, 1600 / video.videoWidth);
            c.width = video.videoWidth * s2; c.height = video.videoHeight * s2; c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
            textOffered = false; ocrFrom(c);
          }], ['Upload photo', 'ghost', pick]]);
          say('No code found yet. Move closer, or read the printed name instead.');
        }
      }
      setTimeout(scan, 140);
    };

    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
        if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
        video.srcObject = stream; await video.play().catch(() => {});
        const tr = stream.getVideoTracks()[0];
        tr.applyConstraints?.({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
      } catch (e) { stream = null; el.classList.add('nocam'); }
      live();
      if (verify && stream) { loadZX(); scan(); }
    })();
  });
}
