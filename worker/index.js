// Buscador del Escáner (v1.1): recibe un código, lo busca en Mercado Libre (y si hace falta en DuckDuckGo)
// y devuelve los resultados más un resumen hecho con la IA gratis de Cloudflare.
// Todo corre en el plan gratis de Cloudflare: no usa claves ni servicios pagos.

const UA = 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const CACHE_VERSION = 'v1';
const AI_MODELS = ['@cf/meta/llama-3.1-8b-instruct-fast', '@cf/meta/llama-3.1-8b-instruct', '@cf/meta/llama-3.2-3b-instruct'];

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    const code = (url.searchParams.get('code') || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (!code) return json({ ok: true, info: 'Buscador del Escáner. Usá ?code=CODIGO' });

    // each code is searched once; repeats come from the cache for a week
    const cache = caches.default;
    const key = new Request(`https://cache.escaner/${CACHE_VERSION}/${encodeURIComponent(code.toUpperCase())}`);
    const hit = await cache.match(key);
    if (hit) return json(await hit.json());

    let results = [];
    const sources = [];
    const errors = [];
    try {
      const ml = await mercadoLibre(code);
      if (ml.length) { results.push(...ml); sources.push('Mercado Libre'); }
    } catch (e) { errors.push('ml: ' + e.message); }
    if (results.length < 3) {
      try {
        const dd = await duckDuckGo(code);
        if (dd.length) { results.push(...dd); sources.push('DuckDuckGo'); }
      } catch (e) { errors.push('ddg: ' + e.message); }
    }
    const seen = new Set();
    results = results.filter(r => r.title && !seen.has(r.title.toLowerCase()) && seen.add(r.title.toLowerCase())).slice(0, 8);

    let summary = null;
    if (results.length && env.AI) {
      try { summary = await summarize(env, code, results); } catch (e) { errors.push('ai: ' + e.message); }
    }

    const body = { code, sources, results, summary, errors, at: Date.now() };
    if (results.length) {
      ctx.waitUntil(cache.put(key, new Response(JSON.stringify(body), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' },
      })));
    }
    return json(body);
  },
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });
}

const clean = s => String(s || '').replace(/\s+/g, ' ').trim();

// ---------- Mercado Libre ----------
async function mercadoLibre(code) {
  // 1) public search API, when it answers without a token
  try {
    const r = await fetch(`https://api.mercadolibre.com/sites/MLA/search?q=${encodeURIComponent(code)}&limit=8`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    });
    if (r.ok) {
      const j = await r.json();
      const out = (j.results || []).map(x => ({
        title: clean(x.title), url: x.permalink, price: x.price ? `$ ${Math.round(x.price).toLocaleString('es-AR')}` : '', from: 'Mercado Libre',
      })).filter(x => x.title);
      if (out.length) return out;
    }
  } catch (e) { /* fall through to the web page */ }

  // 2) the listing page, read with Cloudflare's HTML parser
  const slug = code.toLowerCase().replace(/\s+/g, '-').split('-').map(encodeURIComponent).join('-');
  const r = await fetch(`https://listado.mercadolibre.com.ar/${slug}`, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'es-AR,es;q=0.9' },
    redirect: 'follow',
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const items = [];
  let cur = null;
  const start = () => { cur = { title: '', url: '', price: '', from: 'Mercado Libre' }; items.push(cur); };
  let inPrice = false;
  const rw = new HTMLRewriter()
    .on('li.ui-search-layout__item', { element() { start(); } })
    .on('a.poly-component__title, h2.ui-search-item__title', {
      element(e) { if (!cur) start(); const h = e.getAttribute('href'); if (h && !cur.url) cur.url = h; },
      text(t) { if (cur && cur.title.length < 200) cur.title += t.text; },
    })
    .on('a.ui-search-link', { element(e) { if (cur && !cur.url) cur.url = e.getAttribute('href') || ''; } })
    .on('.poly-price__current .andes-money-amount__fraction, .ui-search-price__second-line .andes-money-amount__fraction', {
      element() { inPrice = !!(cur && !cur.price); },
      text(t) { if (inPrice && cur) { cur.price += t.text; if (t.lastInTextNode) inPrice = false; } },
    });
  await rw.transform(r).text();
  return items
    .map(x => ({ ...x, title: clean(x.title), price: x.price ? '$ ' + clean(x.price) : '' }))
    .filter(x => x.title.length > 5)
    .slice(0, 8);
}

// ---------- DuckDuckGo (HTML version) ----------
async function duckDuckGo(code) {
  const r = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(code + ' repuesto aplicación')}&kl=ar-es`, {
    headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'es-AR,es;q=0.9' },
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const items = [];
  let cur = null;
  const rw = new HTMLRewriter()
    .on('a.result__a', {
      element(e) {
        let href = e.getAttribute('href') || '';
        try { const u = new URL(href, 'https://duckduckgo.com'); href = u.searchParams.get('uddg') || u.href; } catch (err) {}
        cur = { title: '', url: href, snippet: '', from: 'Web' }; items.push(cur);
      },
      text(t) { if (cur && cur.title.length < 200) cur.title += t.text; },
    })
    .on('.result__snippet', { text(t) { if (cur && cur.snippet.length < 300) cur.snippet += t.text; } });
  await rw.transform(r).text();
  return items
    .map(x => ({ ...x, title: clean(x.title), snippet: clean(x.snippet) }))
    .filter(x => x.title && !/duckduckgo\.com\/y\.js/.test(x.url))
    .slice(0, 8);
}

// ---------- summary with the free Cloudflare AI ----------
async function summarize(env, code, results) {
  const list = results.map((r, i) => `${i + 1}. ${r.title}${r.snippet ? ' — ' + r.snippet : ''}`).join('\n').slice(0, 3500);
  const messages = [
    { role: 'system', content: 'Sos un experto en repuestos de autos de Argentina. Respondés solo con un objeto JSON válido, sin texto antes ni después.' },
    { role: 'user', content:
`Código escaneado: ${code}
Resultados de búsqueda:
${list}

Devolvé un JSON con estas claves:
"pieza": qué es, en español y corto (por ejemplo "Rulemán de rueda delantera"),
"marca": la marca del repuesto,
"codigo": el código de artículo del fabricante si aparece,
"vehiculos": lista de vehículos con motor y años si aparecen (máximo 8),
"equivalencias": otros códigos equivalentes si aparecen (máximo 6).
Usá solamente datos que estén en los resultados. Si algo no aparece, dejalo vacío ("" o []).` },
  ];
  let last = null;
  for (const model of AI_MODELS) {
    try {
      const out = await env.AI.run(model, { messages, max_tokens: 450, temperature: 0.1 });
      const text = typeof out === 'string' ? out : (out.response ?? JSON.stringify(out));
      const obj = typeof text === 'object' ? text : JSON.parse(String(text).slice(String(text).indexOf('{'), String(text).lastIndexOf('}') + 1));
      return {
        pieza: clean(obj.pieza).slice(0, 80),
        marca: clean(obj.marca).slice(0, 40),
        codigo: clean(obj.codigo).slice(0, 40),
        vehiculos: (Array.isArray(obj.vehiculos) ? obj.vehiculos : []).map(clean).filter(Boolean).slice(0, 8),
        equivalencias: (Array.isArray(obj.equivalencias) ? obj.equivalencias : []).map(clean).filter(Boolean).slice(0, 6),
        modelo: model,
      };
    } catch (e) { last = e; }
  }
  throw last || new Error('sin modelo');
}
