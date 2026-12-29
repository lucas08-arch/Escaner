// Lee los renglones de una factura (código, cantidad, descripción) desde una foto o PDF, en el mismo celular.
// Hace varias lecturas, vota cada renglón y controla las cantidades con precio, descuento y subtotal.
(function (root) {
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
  const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

  const canon = s => norm(s).replace(/[OQ]/g, '0').replace(/[IL]/g, '1').replace(/S/g, '5').replace(/B/g, '8').replace(/Z/g, '2');

  // evens out shadows and folds, keeping soft greys (binarising loses thin strokes)
  function prepare(src, max, rot, local) {
    const w0 = src.width, h0 = src.height, s = Math.min(1.6, max / Math.max(w0, h0));
    const w = Math.round(w0 * s), h = Math.round(h0 * s), side = rot === 90 || rot === 270;
    const c = document.createElement('canvas'); c.width = side ? h : w; c.height = side ? w : h;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.translate(c.width / 2, c.height / 2); x.rotate(rot * Math.PI / 180); x.drawImage(src, -w / 2, -h / 2, w, h); x.setTransform(1, 0, 0, 1, 0, 0);
    if (!local) return c;
    const W = c.width, H = c.height, d = x.getImageData(0, 0, W, H), p = d.data, g = new Uint8Array(W * H);
    for (let i = 0; i < g.length; i++) g[i] = (p[i * 4] * 299 + p[i * 4 + 1] * 587 + p[i * 4 + 2] * 114) / 1000;
    const I = new Float64Array((W + 1) * (H + 1)), R = Math.max(12, Math.round(W / 60));
    for (let y = 0; y < H; y++) { let r = 0; for (let k = 0; k < W; k++) { r += g[y * W + k]; I[(y + 1) * (W + 1) + k + 1] = I[y * (W + 1) + k + 1] + r; } }
    for (let y = 0; y < H; y++) {
      const y0 = Math.max(0, y - R), y1 = Math.min(H, y + R + 1);
      for (let k = 0; k < W; k++) {
        const x0 = Math.max(0, k - R), x1 = Math.min(W, k + R + 1);
        const sm = I[y1 * (W + 1) + x1] - I[y0 * (W + 1) + x1] - I[y1 * (W + 1) + x0] + I[y0 * (W + 1) + x0];
        const q = g[y * W + k] * (x1 - x0) * (y1 - y0) / (sm || 1), v = Math.max(0, Math.min(255, (q - .55) / .37 * 255)), i = (y * W + k) * 4;
        p[i] = p[i + 1] = p[i + 2] = v;
      }
    }
    x.putImageData(d, 0, 0); return c;
  }

  const HEAD = [['qty', /^cant|^unid|^qty/i], ['code', /^c.?d(igo|\b|\.)|^c[oóé6ée]d|^art[ií\.]|^sku|^ref/i], ['desc', /^desc|^detalle|^producto|^concepto/i], ['price', /^prec|^unitario|^p\.?\s?unit/i], ['pct', /^dto|^desc?to|^bonif/i], ['sub', /^sub\s?-?total|^importe|^total/i]];
  const isMoney = t => /\$|§/.test(t) && /\d/.test(t) || /^\d{1,3}([.,]\d{3})*[.,]\d{2}$/.test(t) || /^\d+[.,]\d{2,4}$/.test(t);
  // "$4609030" lost its comma, so both readings (with and without cents) are kept
  const amounts = t => { const d = t.replace(/\D/g, ''); if (!d) return []; const m = t.match(/[.,](\d{1,2})$/); return m ? [+d / 10 ** m[1].length] : [+d / 100, +d]; };

  function parsePage(data, W, H) {
    const lines = [];
    (data.blocks || []).forEach(b => b.paragraphs.forEach(p => p.lines.forEach(l => {
      const ws = l.words.map(w => ({ t: w.text, x0: w.bbox.x0 / W, x1: w.bbox.x1 / W, conf: w.confidence })).filter(w => /[A-Z0-9$%]/i.test(w.t));
      if (ws.length) lines.push({ ws, y: (l.bbox.y0 + l.bbox.y1) / 2 / H, y0: l.bbox.y0 / H, y1: l.bbox.y1 / H, x0: l.bbox.x0 / W, x1: l.bbox.x1 / W });
    })));
    lines.sort((a, b) => a.y - b.y);
    let head = null, hy = -1;
    for (const l of lines) {
      const f = {};
      l.ws.forEach(w => { for (const [k, re] of HEAD) if (!(k in f) && re.test(w.t.replace(/^[^A-Za-z]+/, ''))) { f[k] = w.x0; break; } });
      if (('code' in f || 'desc' in f) && Object.keys(f).length >= 2) { head = f; hy = l.y; break; }
    }
    const rows = [], other = [];
    let ended = false;
    for (const l of lines) {
      const txt = l.ws.map(w => w.t).join(' ');
      const monies = l.ws.filter(w => isMoney(w.t) || (/^\$?\d{5,}$/.test(w.t.replace(/[^\d$]/g, '')) && w.x0 > .55));
      if (l.y <= hy) continue;
      if (/sub\s?-?total|\b[il1]\.?v\.?a\b|^\W*total\b|\btotal\s*:/i.test(txt) && !/^\s*\W*\d+\s+[A-Z0-9-]{4,}/i.test(txt)) { if (rows.length) ended = true; }
      if (ended) { other.push(...monies.flatMap(m => amounts(m.t))); continue; }
      const row = parseRow(l, head, monies);
      if (row) rows.push(row); else other.push(...monies.flatMap(m => amounts(m.t)));
    }
    return { rows, other, head: !!head };
  }

  const tidy = t => t.replace(/[—–_]/g, '-').replace(/(\w):(\w)/g, '$1-$2').replace(/^[^A-Z0-9]+|[^A-Z0-9]+$/gi, '').toUpperCase();
  function parseRow(l, head, monies) {
    const firstMoney = monies.length ? Math.min(...monies.map(m => m.x0)) : 1;
    const ws = l.ws, cand = w => { const t = tidy(w.t); return /\d/.test(t) && t.length >= 3 && /^[A-Z0-9][A-Z0-9\-\/.]*$/.test(t) && !isMoney(w.t) && !/%/.test(w.t) && w.x0 < firstMoney; };
    let code = '', codeEnd = 0, codeX = 0, conf = 0;
    if (head && 'code' in head) {
      const cols = Object.values(head).sort((a, b) => a - b), next = cols.find(x => x > head.code + .02) || 1;
      const inCol = ws.filter(w => w.x0 > head.code - .045 && w.x0 < next - .02 && /[A-Z0-9]{2}/i.test(w.t) && !/^[({[]/.test(w.t));
      // the quantity can sit just left of the code: drop a short number followed by the real code
      while (inCol.length > 1 && /^\d{1,4}$/.test(tidy(inCol[0].t)) && inCol[0].x1 < head.code + .012) inCol.shift();
      if (inCol.length && /\d/.test(inCol.map(w => w.t).join(''))) { code = inCol.map(w => tidy(w.t)).filter(Boolean).join(' '); codeEnd = inCol[inCol.length - 1].x1; codeX = inCol[0].x0; conf = inCol[0].conf; }
    }
    if (!code && !(head && 'code' in head)) {
      const c = ws.find(w => cand(w) && (/[A-Z]/i.test(tidy(w.t)) ? tidy(w.t).length >= 4 : tidy(w.t).length >= 5));
      if (!c || !monies.length) return null;
      code = tidy(c.t); codeEnd = c.x1; codeX = c.x0; conf = c.conf;
    }
    if (!code || norm(code).length < 3 || norm(code).length > 25) return null;
    // quantity by arithmetic: subtotal / (price x (1 - discount)) must be a whole number
    const pcts = ws.filter(w => /%/.test(w.t) || /^\d{1,2}[.,]?\d{2}$/.test(w.t)).map(w => { const d = w.t.replace(/\D/g, ''); return d.length > 2 ? +d / 100 : +d; }).filter(v => v > 0 && v < 100);
    const ints = ws.filter(w => /^\W*\d{1,4}\W*$/.test(w.t) && !/[%$]/.test(w.t) && (w.x1 <= codeX + .005 || (head && 'qty' in head && Math.abs((w.x0 + w.x1) / 2 - head.qty) < .05)));
    const near = head && 'qty' in head ? ints.sort((a, b) => Math.abs(a.x0 - head.qty) - Math.abs(b.x0 - head.qty))[0] : ints[ints.length - 1];
    const rq = near ? +near.t.replace(/\D/g, '') : 0;
    let vq = 0, sub = 0, err = 9, sure = false;
    if (monies.length >= 2) {
      const last = monies[monies.length - 1];
      for (const m of monies.slice(0, -1)) for (const p of amounts(m.t)) for (const s of amounts(last.t)) for (const d of [...pcts, 0]) {
        const r = s / (p * (1 - d / 100)), n = Math.round(r), e = Math.abs(r - n) / (n || 1);
        if (n < 1) continue;
        const agrees = n === rq && e < .0004, derived = n <= 300 && Math.abs(r - n) < .0005; // derived: the printed number itself was misread
        if ((agrees && (!sure || e < err - 1e-9)) || (derived && !sure && e < err - 1e-9)) { vq = n; sub = s; err = e; sure = agrees; }
      }
    }
    // subtotal misread by a digit: price x quantity still gives the amount for checking the invoice total
    let est = 0;
    if (!vq && rq && monies.length >= 2) {
      let gap = .06;
      for (const m of monies.slice(0, -1)) for (const p of amounts(m.t)) for (const s of amounts(monies[monies.length - 1].t)) for (const d of [...pcts, 0]) {
        const v = rq * p * (1 - d / 100), g = Math.abs(v - s) / s;
        if (g < gap - 1e-9) { gap = g; est = v; }
      }
    }
    if (!vq && !rq && !monies.length) return null;
    const dEnd = Math.min(firstMoney, ...(head ? ['price', 'pct', 'sub', 'qty'].filter(k => k in head && head[k] > codeEnd + .05).map(k => head[k] - (k === 'qty' ? .01 : .06)) : [1]));
    const desc = clean(ws.filter(w => w.x0 >= codeEnd - .002 && w.x0 < dEnd).map(w => w.t).join(' '));
    return { code, conf, vq, rq, sub, est, err, sure, desc, y: l.y, y0: l.y0, y1: l.y1, x0: ws.filter(w => w.x1 <= codeX + .005 && /\d/.test(w.t) && codeX - w.x0 < .12).reduce((m, w) => Math.min(m, w.x0), codeX) };
  }

  const vote = (arr, key) => { const m = new Map(); arr.forEach(([v, w]) => { const k = key(v), o = m.get(k) || [0, v]; o[0] += w; m.set(k, o); }); return [...m.values()].sort((a, b) => b[0] - a[0]); };
  function merge(passes) {
    const all = passes.flatMap((p, i) => p.rows.map(r => ({ ...r, i }))).sort((a, b) => a.y - b.y);
    if (!all.length) return { rows: [], complete: null };
    const groups = [];
    all.forEach(r => {
      const g = groups.find(g => !g.some(x => x.i === r.i) && Math.abs(g.reduce((s, x) => s + x.y, 0) / g.length - r.y) < (r.y1 - r.y0) * .55);
      g ? g.push(r) : groups.push([r]);
    });
    const rows = groups.map(g => {
      // same code apart from look-alike characters (SMO18 / SM018) counts as one reading; keep the version with more digits
      const digits = c => c.replace(/\D/g, '').length, dashes = c => c.replace(/[^-]/g, '').length;
      const codes = vote(g.map(r => [r.code, 1 + r.conf / 200]), c => canon(c));
      const same = g.map(r => r.code).filter(c => canon(c) === canon(codes[0][1])).sort((a, b) => digits(b) - digits(a) || dashes(b) - dashes(a));
      let code = same[0], doubt = same.length < Math.min(2, passes.length);
      if (codes.length === g.length && g.length > 2 && new Set(g.map(r => r.code.length)).size === 1) code = [...code].map((_, k) => vote(g.map(r => [r.code[k], 1]), v => v)[0][1]).join('');
      const fixed = code.replace(/^1(?=[A-Z]{2})/, 'I').replace(/^0(?=[A-Z]{2})/, 'O');
      if (fixed !== code) { code = fixed; doubt = true; }
      const ver = g.filter(r => r.vq), vq = ver.length ? vote(ver.map(r => [r.vq, r.sure ? 2 : 1]), v => v)[0][1] : 0;
      const read = vote(g.filter(r => r.rq).map(r => [r.rq, 1]), v => v), qty = vq || (read[0] ? read[0][1] : 1);
      const best = ver.filter(r => r.vq === vq).sort((a, b) => a.err - b.err)[0];
      const desc = g.map(r => r.desc).sort((a, b) => b.length - a.length)[0] || '';
      return { code, qty, desc, sub: best ? best.sub : (g.find(r => r.est && r.rq === qty) || {}).est || 0, doubt, qdoubt: !vq && (read.length !== 1 || g.filter(r => r.rq).length < 2), y0: Math.min(...g.map(r => r.y0)), y1: Math.max(...g.map(r => r.y1)), y: g[0].y, x0: Math.min(...g.map(r => r.x0)) };
    }).sort((a, b) => a.y - b.y);
    // a brand prefix read once as VIH among several VTH is a misread
    const pre = r => (r.code.match(/^([A-Z0-9]{2,4})-/) || [])[1], cnt = {};
    rows.forEach(r => { const k = pre(r); if (k) cnt[k] = (cnt[k] || 0) + 1; });
    rows.forEach(r => { const k = pre(r); if (!k || cnt[k] > 1) return; const t = Object.keys(cnt).find(q => cnt[q] >= 3 && q.length === k.length && [...q].filter((c, i) => c !== k[i]).length === 1); if (t) { r.code = t + r.code.slice(k.length); r.doubt = true; } });
    const sum = rows.reduce((s, r) => s + r.sub, 0), all_ver = rows.every(r => r.sub);
    const others = passes.flatMap(p => p.other);
    const complete = all_ver && others.length ? others.some(v => Math.abs(v - sum) < Math.max(1, rows.length * .1)) : null;
    return { rows, complete, sum };
  }

  // src: canvas or ImageBitmap. worker: a Tesseract worker. progress(fraction)
  async function leerFactura(src, worker, progress) {
    progress = progress || (() => {});
    await worker.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
    const read = async (max, rot, local) => { const c = prepare(src, max, rot, local); const r = await worker.recognize(c, {}, { blocks: true }); return parsePage(r.data, c.width, c.height); };
    let rot = 0, first = await read(2000, 0, true); progress(.35);
    if (first.rows.length < 2) for (const r of [90, 270, 180]) { const t = await read(2000, r, true); if (t.rows.length > first.rows.length) { first = t; rot = r; if (t.rows.length > 2 && t.head) break; } }
    if (!first.rows.length) return { rows: [], complete: null, rot: 0 };
    progress(.5);
    const passes = [first, await read(2576, rot, true)]; progress(.75);
    passes.push(await read(2300, rot, false)); progress(1);
    return { ...merge(passes), rot, passes };
  }
  root.leerFactura = leerFactura; root.facturaPrepare = prepare;
})(window);
