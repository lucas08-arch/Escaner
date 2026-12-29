// Decide si un código leído por la cámara es una caja nueva o la misma que sigue adelante.
// Cada código tiene su propia memoria, así dos códigos en la misma caja no se pisan entre sí.
//   'new'   sumar            'wait'  leído una sola vez y sin dígito de control: esperar a leerlo de nuevo
//   'same'  sigue ahí        'again' se perdió de vista un momento y volvió: preguntar, no sumar solo
(function (root) {
  const eanOk = c => /^\d{8}$|^\d{12,13}$/.test(c) && [...c].reverse().reduce((s, d, i) => s + +d * (i % 2 ? 3 : 1), 0) % 10 === 0;
  root.codigoFirme = eanOk;
  root.crearGuardia = () => {
    const m = new Map();
    return {
      see(key, src, solid, now = Date.now()) {
        let s = m.get(key);
        if (!s || (!s.done && now - s.t > 1500)) { s = { t: now, n: 0, done: false, src }; m.set(key, s); }
        const gap = now - s.t, text = src === 'text' || s.src === 'text';
        s.t = now; s.src = src;
        if (!s.done) { s.n++; if (!solid && s.n < 2) return 'wait'; s.done = true; return 'new'; }
        if (gap >= (text ? 15000 : 5000)) return 'new';      // out of view long enough: another box
        return !text && gap >= 1200 ? 'again' : 'same';
      },
      touch(key, src) { m.set(key, { t: Date.now(), n: 2, done: true, src: src || 'bar' }); },
      clear() { m.clear(); },
    };
  };
})(typeof window === 'undefined' ? globalThis : window);
