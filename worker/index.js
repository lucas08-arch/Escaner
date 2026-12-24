// Buscador del Escáner (v3): recibe un código, lo busca en internet (Tavily y, si hace falta, DuckDuckGo)
// y devuelve los resultados más un resumen hecho con la IA gratis de Cloudflare.
// Todo corre en el plan gratis de Cloudflare: no usa claves ni servicios pagos.

const UA = 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const CACHE_VERSION = 'v5';
// first one that answers with valid JSON wins; all of them run on the free plan
const AI_MODELS = ['@cf/google/gemma-4-26b-a4b-it', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct-fast'];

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

    const errors = [];
    const isEan = /^\d{8}$|^\d{12,14}$/.test(code);
    let { results, sources, matched, answered } = await search(env, code, isEan, errors);

    let summary = null;
    if (matched && env.AI) {
      try { summary = await summarize(env, code, results); if (!summary) matched = false; } catch (e) { errors.push('ai: ' + e.message); }
      // a barcode number often gives the part but not the vehicles: look again with the maker's own code
      const art = summary && summary.codigo;
      if (isEan && art && norm(art) !== norm(code) && norm(art).length >= 5 && !summary.vehiculos.length) {
        const more = await search(env, art, false, errors);
        if (more.matched) {
          try {
            const s2 = await summarize(env, art, more.results);
            if (s2 && s2.vehiculos.length) {
              summary = { ...s2, pieza: summary.pieza || s2.pieza, marca: summary.marca || s2.marca, codigo: art };
              results = [...results, ...more.results].slice(0, 8);
              sources = [...new Set([...sources, ...more.sources])];
            }
          } catch (e) { errors.push('ai2: ' + e.message); }
        }
      }
    }

    // blocked: a source refused or failed and nothing useful came back, so it is worth trying again later
    const blocked = !matched && !answered;
    const body = { code, matched, blocked, sources, results, summary, errors, at: Date.now() };
    const ttl = summary ? 2592000 : matched ? 1800 : blocked ? 0 : 604800;
    if (ttl) {
      ctx.waitUntil(cache.put(key, new Response(JSON.stringify(body), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
      })));
    }
    return json(body);
  },
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });
}

const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Asks each source in turn until enough results really mention the code.
async function search(env, code, isEan, errors) {
  const all = [];
  const used = new Set();
  const want = norm(code);
  const hits = r => norm(`${r.title} ${r.snippet || ''} ${r.url || ''}`).includes(want) || r.exact;
  let answered = false;
  const steps = [
    ['Tavily', () => tavily(env, `"${code}"`, true)],
    ...(!isEan && spaced(code) ? [['Tavily', () => tavily(env, `"${spaced(code)}"`, true)]] : []),
    ...(!isEan ? [['Tavily', () => tavily(env, `${code} repuesto auto`, false)]] : []),
    ...(isEan ? [['UPCitemdb', () => upcItemDb(code)]] : []),
    ['DuckDuckGo', () => duckDuckGo(isEan ? code : code + ' repuesto aplicación')],
  ];
  for (const [name, run] of steps) {
    if (all.filter(hits).length >= (name === 'DuckDuckGo' ? 1 : 2)) break;
    try {
      const got = await run();
      if (name === 'Tavily') answered = true;
      if (got.length) { all.push(...got.map(r => ({ ...r, src: name }))); }
    } catch (e) { errors.push(`${name}: ${e.message}`); }
  }
  const good = all.filter(hits);
  const pick = good.length ? good : all;
  if (!good.length) errors.push('sin coincidencias en ' + all.length + ' resultados');
  const seen = new Set();
  const results = pick.filter(r => {
    const t = (r.title || '').toLowerCase();
    if (!t || seen.has(t)) return false;
    seen.add(t); used.add(r.src); return true;
  }).slice(0, 8).map(({ src, exact, ...r }) => r);
  return { results, sources: [...used], matched: good.length > 0, answered };
}

// ---------- barcode numbers: free public database, no key ----------
async function upcItemDb(code) {
  const r = await fetch(`https://api.upcitemdb.com/prod/trial/lookup?upc=${encodeURIComponent(code)}`, { headers: { Accept: 'application/json' } });
  if (r.status === 404 || r.status === 400) return [];
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  return (j.items || []).slice(0, 2).map(x => ({
    title: clean(x.title), url: '', snippet: clean([x.brand, x.model, x.description].filter(Boolean).join(' · ')).slice(0, 300), from: 'UPCitemdb', exact: true,
  })).filter(x => x.title);
}

// ---------- Tavily: free search API. Works without a key (light use); with TAVILY_API_KEY it gets 1,000 searches a month ----------
async function tavily(env, query, exact) {
  const headers = { 'Content-Type': 'application/json' };
  if (env.TAVILY_API_KEY) headers.Authorization = `Bearer ${env.TAVILY_API_KEY}`;
  else headers['X-Tavily-Access-Mode'] = 'keyless';
  const r = await fetch('https://api.tavily.com/search', {
    method: 'POST', headers,
    body: JSON.stringify({ query, max_results: 10, search_depth: 'basic', country: 'argentina', ...(exact ? { exact_match: true } : {}) }),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 160));
  const j = await r.json();
  if (!Array.isArray(j.results)) throw new Error('sin resultados: ' + JSON.stringify(j).slice(0, 160));
  return j.results.map(x => ({ title: clean(x.title), url: x.url, snippet: clean(x.content).slice(0, 700), from: 'Web' }));
}
// other ways the same code gets printed: 316222009 -> 316 222 009, BAH-0106DX -> BAH-0106 DX
function spaced(code) {
  if (/^\d{9}$/.test(code)) return code.replace(/(\d{3})(?=\d)/g, '$1 ');
  const m = code.match(/^(.*\d)([A-Z]{1,3})$/i);
  return m ? `${m[1]} ${m[2]}` : '';
}
const unent = s => s.replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// ---------- DuckDuckGo (HTML version) ----------
async function duckDuckGo(q) {
  const r = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}&kl=ar-es`, {
    headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'es-AR,es;q=0.9' },
  });
  if (r.status !== 200) throw new Error('HTTP ' + r.status); // 202 = it refused this request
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
    .map(x => ({ ...x, title: unent(clean(x.title)), snippet: unent(clean(x.snippet)) }))
    .filter(x => x.title && !/duckduckgo\.com\/y\.js/.test(x.url))
    .slice(0, 8);
}

// ---------- summary with the free Cloudflare AI ----------
async function summarize(env, code, results) {
  const list = results.map((r, i) => `${i + 1}. ${r.title}${r.snippet ? ' — ' + r.snippet : ''}`).join('\n').slice(0, 6000);
  const messages = [
    { role: 'system', content: 'Sos un experto en repuestos de autos de Argentina. Respondés solo con un objeto JSON válido, sin texto antes ni después.' },
    { role: 'user', content:
`Código escaneado: ${code}
Resultados de búsqueda:
${list}

Devolvé un JSON con estas claves:
"pieza": descripción del artículo en español, corta (por ejemplo "Rulemán de rueda delantera", "Amortiguador trasero"),
"marca": la marca del repuesto,
"codigo": el código de artículo del fabricante si aparece,
"vehiculos": lista de textos, uno por modelo de vehículo, con motor y años si aparecen (por ejemplo ["Ford EcoSport 2.0 2003-2013", "Ford Focus 1.8 2000-2005"]; sin repetir modelos, máximo 8),
"equivalencias": otros códigos equivalentes si aparecen (máximo 6).
Usá solamente datos que estén en los resultados y que se refieran a este código exacto, no a otros productos de la misma página. Si algo no aparece, dejalo vacío ("" o []). Si los resultados no hablan de un producto con ese código (por ejemplo, son de una empresa, un documento u otra cosa), devolvé todo vacío.` },
  ];
  // the list may come back as texts or as objects ({marca, modelo, años}); always end up with plain texts
  const flat = v => clean(v && typeof v === 'object' ? Object.values(v).flat(3).filter(x => typeof x !== 'object').join(' ') : v);
  const list2 = (v, n) => [...new Set((Array.isArray(v) ? v : v ? [v] : []).map(flat).filter(Boolean))].slice(0, n);
  const strs = { type: 'array', items: { type: 'string' } };
  const schema = { type: 'object', properties: { pieza: { type: 'string' }, marca: { type: 'string' }, codigo: { type: 'string' }, vehiculos: strs, equivalencias: strs }, required: ['pieza', 'marca', 'codigo', 'vehiculos', 'equivalencias'] };
  const fails = [];
  for (const model of AI_MODELS) {
    try {
      const opts = { messages, max_tokens: 900, temperature: 0.1 };
      if (model.includes('llama-3.3')) opts.response_format = { type: 'json_schema', json_schema: schema };
      if (model.includes('gemma-4')) opts.chat_template_kwargs = { enable_thinking: false };
      const out = await env.AI.run(model, opts);
      const text = typeof out === 'string' ? out : out.response ?? out.choices?.[0]?.message?.content ?? '';
      const obj = typeof text === 'object' && text ? text : JSON.parse(String(text).slice(String(text).indexOf('{'), String(text).lastIndexOf('}') + 1));
      const res = { pieza: flat(obj.pieza).slice(0, 80), marca: flat(obj.marca).slice(0, 40), codigo: flat(obj.codigo).slice(0, 40), vehiculos: list2(obj.vehiculos, 8), equivalencias: list2(obj.equivalencias, 6), modelo: model };
      if (!res.pieza && !res.vehiculos.length) return null; // the results are not about a product with this code
      return res;
    } catch (e) { fails.push(model.split('/').pop() + ': ' + String(e.message).slice(0, 120)); }
  }
  throw new Error(fails.join(' | '));
}
