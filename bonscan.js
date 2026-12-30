/* Kassenbon-Scanner für das Schuldenbuch
 * 1. Bon im Foto finden, ausschneiden und gerade ziehen (Perspektive)
 * 2. Schatten herausrechnen, Schrift auf gut lesbare Größe bringen, Schräglage korrigieren
 * 3. Texterkennung (Tesseract) – Zeilen werden aus den Wortpositionen selbst gebaut,
 *    damit Produktname und Preis zusammenbleiben, auch wenn das Foto schief ist
 * 4. Zeilen auswerten: Produkte, Preise, Pfand, Rabatte, Summe
 */
(function () {
  'use strict';
  const ZIEL_BREITE = 1280;      // Breite des geraden Bons in Pixeln (≈ 30 px pro Zeichen)
  const MAX_HOEHE = 9000;

  /* ---------- Bild laden ---------- */
  async function ladeBild(datei) {
    try {
      const bmp = await createImageBitmap(datei, { imageOrientation: 'from-image' });
      return bmp;
    } catch (e) {
      return await new Promise((ok, fehler) => {
        const img = new Image();
        img.onload = () => ok(img);
        img.onerror = () => fehler(new Error('Foto konnte nicht geöffnet werden.'));
        img.src = URL.createObjectURL(datei);
      });
    }
  }

  function leinwand(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }

  function grau(bild, w, h) {
    const c = leinwand(w, h), ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bild, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data, g = new Uint8ClampedArray(w * h);
    for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    return g;
  }

  /* ---------- 1. Bon im Foto finden (über die geraden Papierkanten) ---------- */
  // Papiersuche über gerade Kanten (Hough-artig, mit Vorzeichen der Helligkeitsänderung)
  // Eingabe: Graustufen g (Uint8), Breite w, Höhe h (verkleinert, lange Seite ~500)
  // Ausgabe: 4 Ecken [[x,y],...] (oben links, oben rechts, unten rechts, unten links) oder null
  function findeBonKanten(g0, w, h) {
    // leicht weichzeichnen (2x Box 3x3)
    let g = Float32Array.from(g0);
    for (let k = 0; k < 2; k++) {
      const o = new Float32Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let s = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue; s += g[yy * w + xx]; n++;
        }
        o[y * w + x] = s / n;
      }
      g = o;
    }
    const gx = new Float32Array(w * h), gy = new Float32Array(w * h), mag = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const a = g[i - w - 1], b = g[i - w], c = g[i - w + 1], d = g[i - 1], f = g[i + 1], gg = g[i + w - 1], hh = g[i + w], ii = g[i + w + 1];
      gx[i] = (c + 2 * f + ii - a - 2 * d - gg) / 4; gy[i] = (gg + 2 * hh + ii - a - 2 * b - c) / 4; mag[i] = Math.hypot(gx[i], gy[i]);
    }
    const sorted = Float32Array.from(mag).sort();
    const thr = Math.max(6, sorted[Math.floor(sorted.length * 0.85)]);

    // Akkumulator: Winkel a (-25..25°), Versatz (Position in der Bildmitte)
    function linien(vertikal) {
      const L = vertikal ? w : h, M = vertikal ? h : w, winkel = [];
      for (let a = -25; a <= 25.001; a += 0.25) winkel.push(a);
      const pos = winkel.map(() => new Float32Array(L + 2)), neg = winkel.map(() => new Float32Array(L + 2));
      for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
        const i = y * w + x; if (mag[i] < thr) continue;
        const q = vertikal ? gx[i] : gy[i], r = vertikal ? gy[i] : gx[i];
        if (Math.abs(q) < 1.5 * Math.abs(r)) continue;
        const u = vertikal ? x : y, v = vertikal ? y : x; // u: Querposition, v: entlang der Linie
        for (let k = 0; k < winkel.length; k++) {
          const t = Math.tan(winkel[k] * Math.PI / 180), off = Math.round(u - (v - M / 2) * t);
          if (off < 0 || off > L) continue;
          (q > 0 ? pos : neg)[k][off] += 1;
        }
      }
      const kand = (acc, sgn) => {
        const liste = [];
        for (let k = 0; k < winkel.length; k++) {
          const A = acc[k];
          for (let o = 1; o < L; o++) {
            const s = A[o - 1] * 0.5 + A[o] + A[o + 1] * 0.5;
            if (s > 0) liste.push({ a: winkel[k], o, s: s / M, sgn });
          }
        }
        liste.sort((p, q) => q.s - p.s);
        // nicht-maximum-unterdrückung
        const gew = [];
        for (const c of liste) { if (gew.length > 30) break; if (gew.every(d => Math.abs(d.o - c.o) > L * 0.03 || Math.abs(d.a - c.a) > 6)) gew.push(c); }
        return gew;
      };
      return { pos: kand(pos, 1), neg: kand(neg, -1), L, M };
    }

    const V = linien(true);
    // senkrechte Kante echt? außen (links der linken / rechts der rechten Kante) muss es fast überall dunkler sein
    // Schrift-Energie (feine Hell-Dunkel-Wechsel): hinter einer echten Papierkante gibt es keine Schrift mehr,
    // hinter einer Schattenkante auf dem Papier dagegen schon
    if (!findeBonKanten.E || findeBonKanten.E.length !== w * h) findeBonKanten.E = new Float32Array(w * h);
    const E = findeBonKanten.E;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const m = (g0[i - w - 1] + g0[i - w] + g0[i - w + 1] + g0[i - 1] + g0[i + 1] + g0[i + w - 1] + g0[i + w] + g0[i + w + 1]) / 8;
      E[i] = Math.abs(g0[i] - m);
    }
    function schriftDahinter(c, links) {
      const t = Math.tan(c.a * Math.PI / 180), breite = Math.max(6, Math.round(w * 0.06));
      let aussen = 0, innen = 0, na = 0, ni = 0, hellA = 0, hellI = 0, nz = 0;
      for (let y = Math.round(h * 0.1); y < h * 0.9; y += 2) {
        const x = c.o + (y - h / 2) * t;
        let mxA = 0, mxI = 0;
        for (let d = 4; d < 4 + breite; d++) {
          const xa = Math.round(links ? x - d : x + d), xi = Math.round(links ? x + d : x - d);
          if (xa >= 1 && xa < w - 1) { aussen += E[y * w + xa]; na++; mxA = Math.max(mxA, g0[y * w + xa]); }
          if (xi >= 1 && xi < w - 1) { innen += E[y * w + xi]; ni++; mxI = Math.max(mxI, g0[y * w + xi]); }
        }
        hellA += mxA; hellI += mxI; nz++;
      }
      if (!na || !ni) return false;
      const ea = aussen / na, ei = innen / ni;
      // Schrift dahinter UND dahinter noch Papier (nur etwas dunkler, z. B. im Schatten) → keine Papierkante
      return ea > 3 && ea > ei * 0.7 && hellA / nz > hellI / nz * 0.55;
    }
    function echteSenkrechte(c, links, inv) {
      if (schriftDahinter(c, links)) return false;
      const t = Math.tan(c.a * Math.PI / 180);
      let gut = 0, n = 0;
      for (let y = Math.round(h * 0.05); y < h * 0.95; y++) {
        const x = c.o + (y - h / 2) * t;
        let aussen = 0, innen = 0, na = 0, ni = 0;
        for (let d = 3; d <= 7; d++) {
          const xa = Math.round(links ? x - d : x + d), xi = Math.round(links ? x + d : x - d);
          if (xa >= 0 && xa < w) { aussen += g0[y * w + xa]; na++; }
          if (xi >= 0 && xi < w) { innen += g0[y * w + xi]; ni++; }
        }
        if (!na || !ni) continue;
        n++; if (inv ? aussen / na > innen / ni + 10 : aussen / na < innen / ni - 10) gut++;
      }
      return n > 0 && gut / n > 0.6;
    }
    const MIN = 0.2;
    // jede Seite für sich: Papier heller (normal) oder dunkler (inv) als der Hintergrund; die äußerste echte Kante gewinnt
    const linksK = [...V.pos.filter(c => c.s >= MIN && echteSenkrechte(c, true, false)), ...V.neg.filter(c => c.s >= MIN && echteSenkrechte(c, true, true))].sort((a, b) => a.o - b.o);
    const rechtsK = [...V.neg.filter(c => c.s >= MIN && echteSenkrechte(c, false, false)), ...V.pos.filter(c => c.s >= MIN && echteSenkrechte(c, false, true))].sort((a, b) => b.o - a.o);
    let lk = linksK[0], rk = rechtsK.find(r => !lk || (r.o - lk.o > w * 0.15 && Math.abs(r.a - lk.a) <= 5));
    lk = lk || { a: 0, o: 0, s: 0, fehlt: true }; rk = rk || { a: 0, o: w - 1, s: 0, fehlt: true };
    const H = linien(false);
    // obere Kante: dunkel→hell nach unten (pos), untere: hell→dunkel (neg)
    // Echte Papierkante: außen ist über (fast) die ganze Bonbreite Hintergrund (dunkler), bei Textzeilen nur stellenweise
    const xBei = (vl, y) => vl.o + (y - h / 2) * Math.tan(vl.a * Math.PI / 180);
    function echteKante(c, obenKante, inv) {
      const t = Math.tan(c.a * Math.PI / 180);
      const yc = Math.round(h * 0.5), xl = xBei(lk, c.o), xr = xBei(rk, c.o);
      const x0 = Math.max(1, Math.ceil(Math.min(xl, xr) + (xr - xl) * 0.06)), x1 = Math.min(w - 2, Math.floor(Math.max(xl, xr) - (xr - xl) * 0.06));
      if (x1 - x0 < 10) return false;
      let gut = 0, n = 0;
      for (let x = x0; x <= x1; x++) {
        const y = c.o + (x - w / 2) * t;
        let aussen = 0, innen = 0, na = 0, ni = 0;
        for (let d = 3; d <= 7; d++) {
          const ya = Math.round(obenKante ? y - d : y + d), yi = Math.round(obenKante ? y + d : y - d);
          if (ya >= 0 && ya < h) { aussen += g0[ya * w + x]; na++; }
          if (yi >= 0 && yi < h) { innen += g0[yi * w + x]; ni++; }
        }
        if (!na || !ni) continue;
        n++; if (inv ? aussen / na > innen / ni + 12 : aussen / na < innen / ni - 12) gut++;
      }
      return n > 0 && gut / n > 0.8;
    }
    const MINH = 0.12;
    const senkrechtZu = (!lk.fehlt || !rk.fehlt) ? -((lk.fehlt ? rk.a : rk.fehlt ? lk.a : (lk.a + rk.a) / 2)) : null;
    const rechtwinklig = c => senkrechtZu === null || Math.abs(c.a - senkrechtZu) <= 8;
    const oben = [...H.pos.filter(c => c.s >= MINH && rechtwinklig(c) && c.o < h * 0.6 && echteKante(c, true, false)), ...H.neg.filter(c => c.s >= MINH && rechtwinklig(c) && c.o < h * 0.6 && echteKante(c, true, true))].sort((a, b) => b.s - a.s)[0];
    const unten = [...H.neg.filter(c => c.s >= MINH && rechtwinklig(c) && c.o > h * 0.4 && echteKante(c, false, false)), ...H.pos.filter(c => c.s >= MINH && rechtwinklig(c) && c.o > h * 0.4 && echteKante(c, false, true))].filter(c => !oben || c.o - oben.o > h * 0.2).sort((a, b) => b.s - a.s)[0];
    // Fehlende Ober-/Unterkante (Bon abgeschnitten): rechtwinklig zu den Seitenkanten setzen, knapp außerhalb des Bildes.
    // So wird der Bon beim Geradeziehen gedreht statt geschert.
    const av = (lk.a + rk.a) / 2, ah = -av, tah = Math.tan(ah * Math.PI / 180);
    const xs = [xBei(lk, 0), xBei(lk, h), xBei(rk, 0), xBei(rk, h)];
    const versatz = xs.map(x => (x - w / 2) * tah);
    const ok = oben || { a: ah, o: -Math.max(...versatz) - 1, fehlt: true };
    const uk = unten || { a: ah, o: h - Math.min(...versatz), fehlt: true };
    // Schnittpunkte: vertikale Linie x = o + (y - h/2) * tan(a); horizontale y = o + (x - w/2) * tan(a)
    const schnitt = (vl, hl) => {
      const tv = Math.tan(vl.a * Math.PI / 180), th = Math.tan(hl.a * Math.PI / 180);
      // x = vo + (y - h/2) tv ; y = ho + (x - w/2) th
      let y = hl.o; for (let it = 0; it < 10; it++) { const x = vl.o + (y - h / 2) * tv; y = hl.o + (x - w / 2) * th; }
      const x = vl.o + (y - h / 2) * tv; return [x, y];
    };
    const ecken = [schnitt(lk, ok), schnitt(rk, ok), schnitt(rk, uk), schnitt(lk, uk)];
    return { ecken, linien: { lk, rk, ok, uk }, info: { links: lk.s, rechts: rk.s, oben: oben ? oben.s : 0, unten: unten ? unten.s : 0 } };
  }

  // Kante auf größerem Bild genau einpassen (Winkel ±0,8° in 0,05°-Schritten, Versatz ±6 px in 0,5-px-Schritten)
  function verfeinern(lin, vertikal, gx, gy, W, H, von, bis) {
    if (lin.fehlt) return lin;
    const M = vertikal ? H : W, G = vertikal ? gx : gy;
    let best = lin, bestSc = -Infinity;
    const schritt = Math.max(1, Math.floor((bis - von) / 400));
    for (let da = -0.8; da <= 0.801; da += 0.05) {
      const t = Math.tan((lin.a + da) * Math.PI / 180);
      for (let dob = -6; dob <= 6; dob += 0.5) {
        const o = lin.o + dob; let sc = 0;
        for (let v = Math.max(1, von); v < Math.min(M - 1, bis); v += schritt) {
          const u = Math.round(o + (v - M / 2) * t);
          if (u < 1 || u >= (vertikal ? W : H) - 1) continue;
          sc += lin.sgn * (vertikal ? G[v * W + u] : G[u * W + v]);
        }
        if (sc > bestSc) { bestSc = sc; best = { ...lin, a: lin.a + da, o }; }
      }
    }
    return best;
  }
  function schnittpunkt(vl, hl, w, h) {
    const tv = Math.tan(vl.a * Math.PI / 180), th = Math.tan(hl.a * Math.PI / 180);
    let y = hl.o; for (let it = 0; it < 20; it++) { const x = vl.o + (y - h / 2) * tv; y = hl.o + (x - w / 2) * th; }
    return [vl.o + (y - h / 2) * tv, y];
  }

  function findeBon(bild, W, H) {
    const s = 500 / Math.max(W, H), w = Math.round(W * s), h = Math.round(H * s);
    const g = grau(bild, w, h);
    const r = findeBonKanten(g, w, h);
    if (!r) return null;
    let e = r.ecken;
    const flaeche = q => Math.abs(q.reduce((a, p, i) => { const n = q[(i + 1) % 4]; return a + p[0] * n[1] - n[0] * p[1]; }, 0)) / 2;
    if (!isFinite(flaeche(e)) || flaeche(e) < w * h * 0.06) return null;
    // Feinabstimmung auf ~1600 px
    const k = Math.min(1600 / Math.max(W, H), 1) / s, wb = Math.round(w * k), hb = Math.round(h * k);
    const gb = grau(bild, wb, hb), gx = new Float32Array(wb * hb), gy = new Float32Array(wb * hb);
    for (let y = 1; y < hb - 1; y++) for (let x = 1; x < wb - 1; x++) {
      const i = y * wb + x;
      gx[i] = (gb[i - wb + 1] + 2 * gb[i + 1] + gb[i + wb + 1] - gb[i - wb - 1] - 2 * gb[i - 1] - gb[i + wb - 1]) / 4;
      gy[i] = (gb[i + wb - 1] + 2 * gb[i + wb] + gb[i + wb + 1] - gb[i - wb - 1] - 2 * gb[i - wb] - gb[i - wb + 1]) / 4;
    }
    const sk = l => ({ ...l, o: l.o * k });
    let { lk, rk, ok, uk } = r.linien;
    lk = sk(lk); rk = sk(rk); ok = sk(ok); uk = sk(uk);
    // Bereich entlang der Kante: zwischen den anderen Kanten (mit Abstand zu den Ecken)
    const ey = [schnittpunkt(lk, ok, wb, hb)[1], schnittpunkt(rk, ok, wb, hb)[1], schnittpunkt(lk, uk, wb, hb)[1], schnittpunkt(rk, uk, wb, hb)[1]];
    const ex = [schnittpunkt(lk, ok, wb, hb)[0], schnittpunkt(lk, uk, wb, hb)[0], schnittpunkt(rk, ok, wb, hb)[0], schnittpunkt(rk, uk, wb, hb)[0]];
    const yv = Math.max(0, Math.min(...ey)) , yb = Math.min(hb, Math.max(...ey)), xv = Math.max(0, Math.min(...ex)), xb = Math.min(wb, Math.max(...ex));
    const ry = (yb - yv) * 0.05, rx = (xb - xv) * 0.08;
    lk = verfeinern(lk, true, gx, gy, wb, hb, yv + ry, yb - ry);
    rk = verfeinern(rk, true, gx, gy, wb, hb, yv + ry, yb - ry);
    ok = verfeinern(ok, false, gx, gy, wb, hb, xv + rx, xb - rx);
    uk = verfeinern(uk, false, gx, gy, wb, hb, xv + rx, xb - rx);
    // fehlende Kanten (Bon abgeschnitten) nach der Verfeinerung wieder rechtwinklig ausrichten
    const av = (lk.fehlt ? rk.a : rk.fehlt ? lk.a : (lk.a + rk.a) / 2), tah = Math.tan(-av * Math.PI / 180);
    const xsb = [lk.o + (-hb / 2) * Math.tan(lk.a * Math.PI / 180), lk.o + (hb / 2) * Math.tan(lk.a * Math.PI / 180), rk.o + (-hb / 2) * Math.tan(rk.a * Math.PI / 180), rk.o + (hb / 2) * Math.tan(rk.a * Math.PI / 180)];
    const vs = xsb.map(x => (x - wb / 2) * tah);
    if (ok.fehlt) ok = { a: -av, o: -Math.max(...vs) - 1, fehlt: true };
    if (uk.fehlt) uk = { a: -av, o: hb - Math.min(...vs), fehlt: true };
    // etwas Rand zugeben: Linien um 0,8 % nach außen schieben
    const rand = Math.max(wb, hb) * 0.008;
    if (!lk.fehlt) lk = { ...lk, o: lk.o - rand }; if (!rk.fehlt) rk = { ...rk, o: rk.o + rand };
    if (!ok.fehlt) ok = { ...ok, o: ok.o - rand }; if (!uk.fehlt) uk = { ...uk, o: uk.o + rand };
    e = [schnittpunkt(lk, ok, wb, hb), schnittpunkt(rk, ok, wb, hb), schnittpunkt(rk, uk, wb, hb), schnittpunkt(lk, uk, wb, hb)];
    const f = W / wb;
    return e.map(([x, y]) => [x * f, y * f]);
  }

  /* ---------- 2. Gerade ziehen ---------- */
  function homographie(von, nach) {
    // löst H mit nach = H * von (8 Unbekannte)
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = von[i], [u, v] = nach[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    for (let c = 0; c < 8; c++) {
      let p = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
      for (let r = 0; r < 8; r++) {
        if (r === c) continue; const f = A[r][c] / A[c][c];
        for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k]; b[r] -= f * b[c];
      }
    }
    return b.map((v, i) => v / A[i][i]);
  }

  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  function geradeZiehen(bild, W, H, ecken) {
    if (!ecken) ecken = [[0, 0], [W - 1, 0], [W - 1, H - 1], [0, H - 1]];
    const bq = (dist(ecken[0], ecken[1]) + dist(ecken[3], ecken[2])) / 2;
    const hq = (dist(ecken[0], ecken[3]) + dist(ecken[1], ecken[2])) / 2;
    let ow = ZIEL_BREITE, oh = Math.round(ow * hq / bq);
    if (oh > MAX_HOEHE) { oh = MAX_HOEHE; ow = Math.round(oh * bq / hq); }
    // Quelle nur so groß laden wie nötig (spart Speicher am Handy)
    const sq = Math.min(1, (ow * 1.6) / bq), sw = Math.max(1, Math.round(W * sq)), sh = Math.max(1, Math.round(H * sq));
    const g = grau(bild, sw, sh);
    const quelle = ecken.map(([x, y]) => [x * sq, y * sq]);
    const h = homographie([[0, 0], [ow - 1, 0], [ow - 1, oh - 1], [0, oh - 1]], quelle);
    const out = new Uint8ClampedArray(ow * oh);
    for (let v = 0; v < oh; v++) {
      for (let u = 0; u < ow; u++) {
        const z = h[6] * u + h[7] * v + 1, x = (h[0] * u + h[1] * v + h[2]) / z, y = (h[3] * u + h[4] * v + h[5]) / z;
        const x0 = Math.floor(x), y0 = Math.floor(y);
        if (x0 < 0 || y0 < 0 || x0 >= sw - 1 || y0 >= sh - 1) { out[v * ow + u] = 255; continue; }
        const fx = x - x0, fy = y - y0, i = y0 * sw + x0;
        out[v * ow + u] = (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + sw] * (1 - fx) + g[i + sw + 1] * fx) * fy;
      }
    }
    return { g: out, w: ow, h: oh };
  }

  /* ---------- Schatten herausrechnen ---------- */
  function belichtungAusgleichen({ g, w, h }) {
    const f = 24, sw = Math.ceil(w / f), sh = Math.ceil(h / f);
    // Papierhelligkeit je Block: hoher Perzentilwert (Schrift ist dunkler)
    const hell = new Float32Array(sw * sh);
    const hist = new Uint16Array(256);
    for (let by = 0; by < sh; by++) for (let bx = 0; bx < sw; bx++) {
      hist.fill(0); let n = 0;
      for (let y = by * f; y < Math.min(h, by * f + f); y += 2) for (let x = bx * f; x < Math.min(w, bx * f + f); x += 2) { hist[g[y * w + x]]++; n++; }
      let k = 0, ziel = n * 0.9, v = 255; for (let i = 0; i < 256; i++) { k += hist[i]; if (k >= ziel) { v = i; break; } }
      hell[by * sw + bx] = Math.max(v, 40);
    }
    // glätten (Maximum, dann Mittel), damit dichte Schrift den Hintergrund nicht verdunkelt
    const glatt = (a, r, max) => {
      const o = new Float32Array(a.length);
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
        let s = max ? 0 : 0, n = 0;
        for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
          const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= sw || yy >= sh) continue;
          const v = a[yy * sw + xx]; if (max) s = Math.max(s, v); else s += v; n++;
        }
        o[y * sw + x] = max ? s : s / n;
      }
      return o;
    };
    const bg = glatt(glatt(hell, 1, true), 2, false);
    const out = new Uint8ClampedArray(w * h);
    for (let y = 0; y < h; y++) {
      const fy = Math.min(sh - 1.001, Math.max(0, y / f - 0.5)), y0 = fy | 0, ty = fy - y0;
      for (let x = 0; x < w; x++) {
        const fx = Math.min(sw - 1.001, Math.max(0, x / f - 0.5)), x0 = fx | 0, tx = fx - x0;
        const i = y0 * sw + x0;
        const b = (bg[i] * (1 - tx) + bg[i + 1 < bg.length ? i + 1 : i] * tx) * (1 - ty) + (bg[i + sw < bg.length ? i + sw : i] * (1 - tx) + bg[i + sw + 1 < bg.length ? i + sw + 1 : i] * tx) * ty;
        let v = g[y * w + x] * 255 / b;
        // Kontrast: Papier → weiß, Schrift → dunkel
        v = (v - 60) * 255 / (235 - 60);
        out[y * w + x] = v;
      }
    }
    return { g: out, w, h };
  }

  /* ---------- Dunkle Ränder (Tisch neben dem Papier) weiß machen ---------- */
  function randWeiss({ g, w, h }) {
    const spalteHell = x => { let s = 0, n = 0; for (let y = 0; y < h; y += 4) { s += g[y * w + x]; n++; } return s / n; };
    const zeileHell = y => { let s = 0, n = 0; for (let x = 0; x < w; x += 4) { s += g[y * w + x]; n++; } return s / n; };
    const max = Math.round(w * 0.06);
    let l = 0; while (l < max && spalteHell(l) < 215) l++;
    let r = w - 1; while (w - 1 - r < max && spalteHell(r) < 215) r--;
    let o = 0; while (o < h * 0.05 && zeileHell(o) < 215) o++;
    let u = h - 1; while (h - 1 - u < h * 0.05 && zeileHell(u) < 215) u--;
    const pad = 3;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (x < l + (l ? pad : 0) || x > r - (r < w - 1 ? pad : 0) || y < o + (o ? pad : 0) || y > u - (u < h - 1 ? pad : 0)) g[y * w + x] = 255;
    }
    return { g, w, h };
  }

  /* ---------- Spaltengrenze zwischen Namen und Preisen aus dem Bild ---------- */
  function spaltenGrenze(c) {
    const w = c.width, h = c.height, ctx = c.getContext('2d', { willReadFrequently: true });
    const d = ctx.getImageData(0, 0, w, h).data, tinte = new Float32Array(w);
    for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x++) if (d[(y * w + x) * 4] < 128) tinte[x]++;
    // glätten
    const r = Math.round(w * 0.02), gl = new Float32Array(w);
    for (let x = 0; x < w; x++) { let s = 0, n = 0; for (let k = -r; k <= r; k++) if (x + k >= 0 && x + k < w) { s += tinte[x + k]; n++; } gl[x] = s / n; }
    // rechts muss eine Preisspalte mit Tinte sein
    let maxR = 0; for (let x = Math.round(w * 0.75); x < w; x++) maxR = Math.max(maxR, gl[x]);
    let best = -1, bestV = Infinity;
    for (let x = Math.round(w * 0.45); x < Math.round(w * 0.82); x++) if (gl[x] < bestV) { bestV = gl[x]; best = x; }
    if (best < 0 || bestV > maxR * 0.35) return null; // keine klare Lücke
    // bis kurz vor den Anstieg zur Preisspalte nach rechts gehen
    let x = best; while (x < w * 0.85 && gl[x + 1] <= bestV + (maxR - bestV) * 0.15) x++;
    return Math.round((best + x) / 2);
  }

  /* ---------- Textzeilen glätten (Neigungsfeld) ----------
   * Selbst nach dem Geradeziehen sind Zeilen oft leicht schief oder gebogen (Kanten nicht exakt,
   * Papier gewellt). Bei langen Bons rutschen die Preise rechts dadurch in die Nachbarzeile.
   * Das Bild wird in schmale Felder geteilt; in jedem Feld wird die Neigung der Schrift gemessen
   * (schmal genug, dass keine Verwechslung mit der Nachbarzeile möglich ist). Aus den Neigungen wird
   * für jede Zeile der Verlauf über die ganze Breite aufsummiert und das Bild entsprechend verschoben. */
  function zeilenAusrichten({ g, w, h }) {
    const s = 800 / w, sw = 800, sh = Math.max(1, Math.round(h * s));
    const NX = 4, zw = sw / NX;
    // dunkle Punkte je Feld-Spalte
    const pkt = Array.from({ length: NX }, () => []);
    for (let y = 0; y < sh; y++) {
      const zy = Math.min(h - 1, Math.floor(y / s)) * w;
      for (let x = 0; x < sw; x++) if (g[zy + Math.min(w - 1, Math.floor(x / s))] < 120) pkt[Math.min(NX - 1, Math.floor(x / zw))].push(x, y);
    }
    // Zeilenabstand schätzen
    const proj = new Float32Array(sh); for (const p of pkt) for (let i = 1; i < p.length; i += 2) proj[p[i]]++;
    const mittel = proj.reduce((a, v) => a + v, 0) / sh;
    let zh = 25, zbest = -Infinity;
    for (let lag = 6; lag < Math.min(120, sh / 3); lag++) {
      let su = 0; for (let y = 0; y + lag < sh; y++) su += (proj[y] - mittel) * (proj[y + lag] - mittel);
      su /= (sh - lag); if (su > zbest) { zbest = su; zh = lag; }
    }
    const bh = Math.max(60, Math.round(zh * 4)), NY = Math.max(1, Math.ceil(sh / bh));
    const mess = []; // {x, y, a, gew} für die Modellanpassung
    // Neigung je Feld (−8°…8°), mit Feinabstimmung um das Maximum
    const feld = [];
    for (let j = 0; j < NY; j++) {
      const reihe = [];
      for (let i = 0; i < NX; i++) {
        const p = pkt[i], xs = [], ys = [], y0 = j * bh, y1 = Math.min(sh, y0 + bh), xc = (i + 0.5) * zw;
        for (let k = 0; k < p.length; k += 2) if (p[k + 1] >= y0 - bh && p[k + 1] < y1 + bh) { xs.push(p[k] - xc); ys.push(p[k + 1]); }
        if (xs.length < zw * 1.5) { reihe.push(null); continue; }
        const sc = a => {
          const t = Math.tan(a * Math.PI / 180), H = new Float32Array(3 * bh + 4 * zh + 40);
          for (let k = 0; k < xs.length; k++) { const yy = Math.round(ys[k] - xs[k] * t - y0 + bh + 2 * zh + 20); if (yy >= 0 && yy < H.length) H[yy]++; }
          let q = 0; for (let k = 0; k < H.length; k++) q += H[k] * H[k]; return q * (1 - 0.008 * Math.abs(a));
        };
        let best = 0, bs = -1; const qs = [];
        for (let a = -9; a <= 9.001; a += 0.5) { const q = sc(a); qs.push(q); if (q > bs) { bs = q; best = a; } }
        for (let a = best - 0.5; a <= best + 0.501; a += 0.1) { const q = sc(a); if (q > bs) { bs = q; best = a; } }
        qs.sort((p, q) => p - q);
        const gew = Math.max(0, bs / (qs[qs.length >> 1] || 1) - 1); // Schärfe des Maximums = Verlässlichkeit
        mess.push({ x: xc / sw - 0.5, y: ((j + 0.5) * bh) / sh - 0.5, a: best, gew });
        reihe.push(best);
      }
      feld.push(reihe);
    }
    // Lücken (z. B. leerer Bereich zwischen Namen und Preisen) waagerecht interpolieren
    for (const r of feld) {
      const bek = r.map((v, i) => v === null ? -1 : i).filter(i => i >= 0);
      if (!bek.length) continue;
      for (let i = 0; i < NX; i++) if (r[i] === null) {
        const l = bek.filter(k => k < i).pop(), rr = bek.find(k => k > i);
        r[i] = l === undefined ? r[rr] : rr === undefined ? r[l] : r[l] + (r[rr] - r[l]) * (i - l) / (rr - l);
      }
    }
    // ganze leere Reihen von den Nachbarn übernehmen
    for (let j = 0; j < NY; j++) if (feld[j].every(v => v === null)) {
      const n = feld.slice(0, j).reverse().find(r => r.some(v => v !== null)) || feld.slice(j + 1).find(r => r.some(v => v !== null));
      feld[j] = n ? [...n] : new Array(NX).fill(0);
    }
    // Glattes Modell durch die Messungen legen: a(x,y) = c0 + c1·y + c2·y² + c3·y³ + x·(c4 + c5·y)
    // (Perspektive und Papierwelle ändern die Neigung nur langsam; einzelne Ausreißer werden verworfen)
    const basis = (x, y) => [1, y, y * y, y * y * y, x, x * y];
    let koef = null, aktiv = mess.filter(m => m.gew > 0.05);
    for (let it = 0; it < 4 && aktiv.length >= 8; it++) {
      const n = 6, A = Array.from({ length: n }, () => new Float64Array(n + 1));
      for (const m of aktiv) { const f = basis(m.x, m.y), wg = Math.min(m.gew, 3); for (let r = 0; r < n; r++) { for (let c = 0; c < n; c++) A[r][c] += wg * f[r] * f[c]; A[r][n] += wg * f[r] * m.a; } }
      for (let r = 0; r < n; r++) A[r][r] += 1e-3; // Regularisierung
      for (let c = 0; c < n; c++) { let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r; [A[c], A[p]] = [A[p], A[c]];
        for (let r = 0; r < n; r++) { if (r === c) continue; const f = A[r][c] / A[c][c]; for (let k = c; k <= n; k++) A[r][k] -= f * A[c][k]; } }
      koef = A.map((r, i) => r[n] / r[i]);
      const rest = aktiv.map(m => Math.abs(basis(m.x, m.y).reduce((s, f, i) => s + f * koef[i], 0) - m.a));
      const grenze = Math.max(1, [...rest].sort((p, q) => p - q)[Math.floor(rest.length * 0.8)] * 1.5);
      aktiv = aktiv.filter((m, i) => rest[i] <= grenze);
    }
    if (koef) for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
      const f = basis((i + 0.5) / NX - 0.5, ((j + 0.5) * bh) / sh - 0.5);
      feld[j][i] = Math.max(-9, Math.min(9, f.reduce((s, v, k) => s + v * koef[k], 0)));
    }
    if (feld.every(r => r.every(v => Math.abs(v) < 0.15))) return { g, w, h, winkel: feld };
    // Verschiebung je Zeile: Neigungen über die Breite aufsummieren (von der Mitte aus)
    const out = new Uint8ClampedArray(w * h), steig = new Float32Array(w), dy = new Float32Array(w);
    const fs = 1 / s, mitteJ = j => (j + 0.5) * bh * fs;
    for (let y = 0; y < h; y++) {
      // Reihe interpolieren
      let jf = (y - mitteJ(0)) / (bh * fs); jf = Math.max(0, Math.min(NY - 1, jf));
      const j0 = Math.floor(jf), j1 = Math.min(NY - 1, j0 + 1), tj = jf - j0;
      for (let x = 0; x < w; x++) {
        let xf = x * s / zw - 0.5; xf = Math.max(0, Math.min(NX - 1, xf));
        const i0 = Math.floor(xf), i1 = Math.min(NX - 1, i0 + 1), ti = xf - i0;
        const a = (feld[j0][i0] * (1 - ti) + feld[j0][i1] * ti) * (1 - tj) + (feld[j1][i0] * (1 - ti) + feld[j1][i1] * ti) * tj;
        steig[x] = Math.tan(a * Math.PI / 180);
      }
      const xm = w >> 1; dy[xm] = 0;
      for (let x = xm + 1; x < w; x++) dy[x] = dy[x - 1] + steig[x];
      for (let x = xm - 1; x >= 0; x--) dy[x] = dy[x + 1] - steig[x];
      for (let x = 0; x < w; x++) {
        const sy = y + dy[x], y0 = Math.floor(sy), f = sy - y0;
        out[y * w + x] = (y0 < 0 || y0 >= h - 1) ? 255 : g[y0 * w + x] * (1 - f) + g[(y0 + 1) * w + x] * f;
      }
    }
    return { g: out, w, h, winkel: feld };
  }

  function aufLeinwand({ g, w, h }) {
    const c = leinwand(w, h), ctx = c.getContext('2d');
    const id = ctx.createImageData(w, h), d = id.data;
    for (let i = 0, j = 0; i < g.length; i++, j += 4) { d[j] = d[j + 1] = d[j + 2] = g[i]; d[j + 3] = 255; }
    ctx.putImageData(id, 0, 0);
    return c;
  }

  // Bild für die Texterkennung aufbereiten. opt.zuschneiden / opt.ausrichten lassen sich für weitere Versuche abschalten.
  function aufbereiten(bild, W, H, opt) {
    const ecken = opt.zuschneiden ? findeBon(bild, W, H) : null;
    let bonBild = geradeZiehen(bild, W, H, ecken);
    bonBild = randWeiss(belichtungAusgleichen(bonBild));
    if (opt.ausrichten) bonBild = zeilenAusrichten(bonBild);
    return { leinwand: aufLeinwand(bonBild), info: { gefunden: !!ecken, winkel: bonBild.winkel || [], ecken, W, H } };
  }

  async function bildLaden(datei) {
    const bild = await ladeBild(datei);
    const W = bild.width, H = bild.height;
    // Vorschau und Foto zum Speichern (farbig)
    const fv = Math.min(1, 1400 / Math.max(W, H)), cv = leinwand(Math.round(W * fv), Math.round(H * fv));
    cv.getContext('2d').drawImage(bild, 0, 0, cv.width, cv.height);
    const vorschau = cv.toDataURL('image/jpeg', 0.7);
    const foto = await new Promise(ok => cv.toBlob(ok, 'image/jpeg', 0.75));
    return { bild, W, H, vorschau, foto };
  }

  async function vorbereiten(datei, opt = { zuschneiden: true, ausrichten: true }) {
    const { bild, W, H, vorschau, foto } = await bildLaden(datei);
    const a = aufbereiten(bild, W, H, opt);
    if (bild.close) bild.close();
    return { leinwand: a.leinwand, vorschau, foto, info: a.info };
  }

  // Ganzer Ablauf mit Absicherung: wenn der erste Versuch kaum etwas findet, weitere Varianten probieren
  // und das beste Ergebnis nehmen (z. B. wenn ein Schatten oder eine geknickte Ecke den Zuschnitt verfälscht).
  async function scannen(datei, { fortschritt: f, status } = {}) {
    status && status('Bon wird ausgeschnitten und gerade gezogen…');
    const { bild, W, H, vorschau, foto } = await bildLaden(datei);
    const versuche = [
      { zuschneiden: true, ausrichten: true },
      { zuschneiden: false, ausrichten: true },
      { zuschneiden: true, ausrichten: false },
      { zuschneiden: false, ausrichten: false }
    ];
    const summePasst = erg => erg.summe && Math.abs(erg.pos.reduce((a, p) => a + p.preis, 0) - erg.summe) < 0.01;
    const wert = erg => erg.pos.length + (summePasst(erg) ? 100 : 0) + (erg.summe ? 1 : 0);
    let bestes = null;
    try {
      for (let i = 0; i < versuche.length; i++) {
        if (i) status && status(`Kaum etwas erkannt – Versuch ${i + 1} von ${versuche.length}…`);
        else status && status('Bon wird gelesen…');
        const a = aufbereiten(bild, W, H, versuche[i]);
        const gelesen = await lesen(a.leinwand, p => f && f(p));
        const erg = auswerten(gelesen.zeilen);
        if (!bestes || wert(erg) > wert(bestes.erg)) bestes = { erg, info: { ...a.info, versuch: i + 1 }, leinwand: a.leinwand, zeilen: gelesen.zeilen };
        if (summePasst(erg)) break;                                   // passt genau → fertig
        const sumPos = erg.pos.reduce((s, p) => s + p.preis, 0);
        const plausibel = erg.pos.length >= 3 && (!erg.summe || Math.abs(sumPos - erg.summe) < erg.summe * 0.35);
        if (i === 0 && plausibel) break;                              // erster Versuch ordentlich → kein Nachlesen
        if (i > 0 && bestes.erg.pos.length >= 3 && wert(bestes.erg) >= wert(erg) && plausibel) break;
      }
    } finally { if (bild.close) bild.close(); }
    return { ...bestes, vorschau, foto };
  }

  /* ---------- 3. Texterkennung ---------- */
  let worker = null, fortschritt = null;
  async function holeWorker() {
    if (worker) return worker;
    worker = await Tesseract.createWorker('deu', 1, {
      logger: m => { if (fortschritt && m.status === 'recognizing text') fortschritt(m.progress); }
    });
    await worker.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' });
    return worker;
  }

  // Zeilen aus Wortpositionen bauen
  function zeilenBauen(woerter, tol = 0.6) {
    const ws = woerter.filter(w => w.text && w.text.trim()).map(w => ({
      t: w.text.trim(), x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1, yc: (w.bbox.y0 + w.bbox.y1) / 2, h: w.bbox.y1 - w.bbox.y0, conf: w.confidence
    }));
    if (!ws.length) return [];
    const hs = ws.map(w => w.h).sort((a, b) => a - b), hm = hs[hs.length >> 1] || 20;
    ws.sort((a, b) => a.yc - b.yc);
    const zeilen = [];
    for (const w of ws) {
      let beste = null, bd = 1e9;
      for (let i = Math.max(0, zeilen.length - 4); i < zeilen.length; i++) {
        const z = zeilen[i], d = Math.abs(z.yc - w.yc);
        if (d < hm * tol && d < bd && !z.ws.some(o => o.x0 < w.x1 && w.x0 < o.x1)) { beste = z; bd = d; }
      }
      if (beste) { beste.ws.push(w); beste.yc = beste.ws.reduce((a, o) => a + o.yc, 0) / beste.ws.length; }
      else zeilen.push({ yc: w.yc, ws: [w] });
    }
    return zeilen.map(z => {
      z.ws.sort((a, b) => a.x0 - b.x0);
      let text = '', luecke = false;
      z.ws.forEach((w, i) => {
        if (i) { const gap = w.x0 - z.ws[i - 1].x1; text += gap > hm * 2.5 ? '   ' : ' '; if (gap > hm * 2.5) luecke = true; }
        text += w.t;
      });
      return { text, luecke, x0: z.ws[0].x0, x1: z.ws[z.ws.length - 1].x1, yc: z.yc, ws: z.ws, hm };
    });
  }

  const PREISWORT = /\d\s?[,.]\s?[\dOo@]{2}/;
  // x-Bereich der Preisspalte aus den erkannten Zeilen schätzen
  function preisSpalte(zeilen, breite) {
    const xs = [];
    for (const z of zeilen) {
      for (let i = z.ws.length - 1; i >= Math.max(0, z.ws.length - 3); i--) {
        if (PREISWORT.test(z.ws[i].t)) { xs.push(z.ws[i].x0); break; }
      }
    }
    if (xs.length < 3) return null;
    xs.sort((a, b) => a - b);
    const hm = zeilen[0].hm, x = xs[Math.floor(xs.length * 0.15)] - hm * 2.5;
    return x > breite * 0.3 ? Math.max(0, Math.round(x)) : null;
  }

  // Namenszeilen (links) und Preiszeilen (rechts) einander zuordnen. Der Höhenversatz zwischen den Spalten
  // ändert sich entlang des Bons (gewelltes Papier) – er wird aus den Nachbarzeilen geschätzt.
  function spaltenZusammen(L, R) {
    if (!L.length || !R.length) return [...L, ...R].sort((a, b) => a.yc - b.yc);
    L.sort((a, b) => a.yc - b.yc); R.sort((a, b) => a.yc - b.yc);
    const abst = []; for (let i = 1; i < L.length; i++) abst.push(L[i].yc - L[i - 1].yc);
    abst.sort((a, b) => a - b);
    const zab = abst.length ? abst[Math.floor(abst.length * 0.3)] : 40; // typischer Zeilenabstand
    const naechste = y => { let b = 0, bd = Infinity; for (let i = 0; i < L.length; i++) { const d = Math.abs(L[i].yc - y); if (d < bd) { bd = d; b = i; } } return b; };
    // Nach dem Zeilenglätten stehen Namen und Preise auf gleicher Höhe – kein zusätzlicher Versatz nötig
    const delta = R.map(() => 0);
    // Zuordnung mit Konflikt-Auflösung (jede Namenszeile höchstens einen Preis)
    const vergabe = new Map();
    R.forEach((r, i) => {
      const y = r.yc - delta[i], j = naechste(y), f = Math.abs(L[j].yc - y);
      if (f > zab * 0.5) return;
      const alt = vergabe.get(j);
      if (!alt || alt.f > f) vergabe.set(j, { i, f });
    });
    const benutztR = new Set([...vergabe.values()].map(v => v.i));
    const out = L.map((l, j) => {
      const v = vergabe.get(j); if (!v) return l;
      const r = R[v.i];
      return { ...l, text: l.text + '   ' + r.text, ws: [...l.ws, ...r.ws] };
    });
    R.forEach((r, i) => { if (!benutztR.has(i)) out.push({ ...r, yc: r.yc - delta[i] }); });
    return out.sort((a, b) => a.yc - b.yc);
  }

  async function lesen(c, beiFortschritt) {
    const w = await holeWorker();
    await w.setParameters({ tessedit_char_whitelist: '' });
    const lies = async (rect, von, bis) => {
      fortschritt = p => beiFortschritt && beiFortschritt(von + p * (bis - von));
      return (await w.recognize(c, rect ? { rectangle: rect } : {})).data;
    };
    // Namens- und Preisspalte getrennt lesen: eine gemeinsame Grundlinie über die ganze Breite
    // schneidet bei gewelltem Papier sonst die Preise am rechten Rand an
    let sx = spaltenGrenze(c);
    let zeilen = null, text = '';
    if (sx !== null) {
      const dl = await lies({ left: 0, top: 0, width: sx, height: c.height }, 0, 0.55);
      const dr = await lies({ left: sx, top: 0, width: c.width - sx, height: c.height }, 0.55, 1);
      if ((dl.words || []).length + (dr.words || []).length >= 8) {
        zeilen = spaltenZusammen(zeilenBauen(dl.words || []), zeilenBauen(dr.words || [], 0.75));
        text = dl.text + '\n' + dr.text;
      }
    }
    if (!zeilen) {
      // keine klare Spaltenlücke: ganzen Bon lesen, Preisspalte aus dem Text bestimmen
      const d = await lies(null, 0, sx === null ? 0.6 : 1);
      zeilen = zeilenBauen(d.words || []); text = d.text || '';
      sx = zeilen.length ? preisSpalte(zeilen, c.width) : null;
      if (sx !== null) {
        const dl = await lies({ left: 0, top: 0, width: sx, height: c.height }, 0.6, 0.8);
        const dr = await lies({ left: sx, top: 0, width: c.width - sx, height: c.height }, 0.8, 1);
        if ((dl.words || []).length + (dr.words || []).length >= (d.words || []).length * 0.5)
          zeilen = spaltenZusammen(zeilenBauen(dl.words || []), zeilenBauen(dr.words || [], 0.75));
      }
    }
    return { zeilen, text };
  }

  /* ---------- 4. Auswerten ---------- */
  const r2 = n => Math.round(n * 100) / 100;
  // typische Verwechslungen der Texterkennung in Zahlen
  function zifferFix(s) {
    return s.replace(/[OoQDÖöÔ@©°]/g, '0').replace(/[Il|!\]ıi]/g, '1').replace(/[S$]/g, '5').replace(/Z/g, '2').replace(/B/g, '8').replace(/[g]/g, '9');
  }
  // Preis am Zeilenende finden: "1,99 A", "1.99B", "-0,50", "1,99 €", "12,49 *", "0,25-A", "1 ,99"
  const Z = '0-9OoQDÖöÔ@©°IlSZB|!\\]ıi';
  const PREIS_RE = new RegExp('(^|[\\s:])(-?)\\s?([' + Z + ']{1,4})\\s?[,.]\\s?([' + Z + 'g]{2})([0-9AB])?(?![0-9])\\s*(-)?\\s*(?:€|EUR|EURO)?\\s*(-)?\\s*([0-9A-Za-z*#+]{0,3})?\\s*[*]?\\s*$');

  const KOPF_FUSS = /^\s*(summe|zu zahlen|zuzahlen|zwischensumme|zw\.?-?summe|gesamt|total|endsumme|betrag|geg\.?|gegeben|bar|r[üu]ckgeld|wechselgeld|ec[- ]?karte|ec\b|girocard|karte|kartenzahlung|kreditkarte|visa|mastercard|maestro|v pay|paypal|apple pay|kundenbeleg|h[äa]ndlerbeleg|terminal|trace|beleg[- ]?nr|steuer|mwst|mw\.?st|ust|netto|brutto|[ab]\s*=|[ab]\s+\d|payback|punkte|datum|uhrzeit|bon[- ]?nr|kasse|filiale|tse|signatur|posten|anzahl artikel|seriennummer|transaktion|eur$|euro$|preis\s*(eur|€)?\s*$)/i;
  const ENDE = /^\s*([s5$][uü][mn][mn][e3e]|zu\s?zahlen|gesamt|total|endsumme|gesamtbetrag|zu zahlender betrag)\b/i;
  const MENGE = /(\d+\s*[s5]t[kc]?\.?\s*[x×*])|(\d+[.,]?\d*\s*(kg|g|stk|st|x|×)\s*[x×*]\s*\d+[.,]\d+)|(^\s*\d+\s*[x×*]\s*\d+[.,]\d{2}\s*$)|(eur\s*\/\s*kg)|(\/\s*kg)|(\d+\s*stk\.?\s*[x×*])|(^\s*\d+[.,]\d{3}\s*kg)/i;
  const SHOPS = ['REWE', 'EDEKA', 'ALDI', 'LIDL', 'KAUFLAND', 'PENNY', 'NETTO', 'NORMA', 'ROSSMANN', 'GLOBUS', 'MARKTKAUF', 'TEGUT', 'HIT', 'FAMILA', 'COMBI', 'MÜLLER', 'DM-DROGERIE', 'DM ', 'REAL', 'NAH UND GUT', 'TRINKGUT', 'ACTION', 'TEDI', 'OBI', 'BAUHAUS', 'HORNBACH', 'IKEA'];

  // Störzeichen am Zeilenrand (Papierkante, Flecken) entfernen
  const randWeg = s => s.replace(/^[\s|!'"`´\][)(;:_—–‚,.~]+/, '').replace(/[\s|!'"`´\][)(;:_—–‚,.~]+$/, '');
  function preisAus(zeile) {
    zeile = randWeg(zeile);
    const m = zeile.match(PREIS_RE);
    if (!m) return null;
    const ganz = zifferFix(m[3]), cent = zifferFix(m[4]);
    if (!/^\d+$/.test(ganz) || !/^\d{2}$/.test(cent)) return null;
    // führende Null bei mehrstelligen Beträgen ("05,99") ist ein Lesefehler
    let preis = parseFloat(ganz.length > 1 ? ganz.replace(/^0+(?=\d)/, '') + '.' + cent : ganz + '.' + cent);
    const neg = m[2] === '-' || m[6] === '-' || m[7] === '-';
    return { preis: neg ? -preis : preis, rest: zeile.slice(0, m.index + m[1].length).trim(), neg };
  }

  function nameSaeubern(s) {
    return randWeg(s).replace(/\s*\d+[,.]\s?\d{2}\s*(€|EUR)?\s*[xX×*]\s*\d+\s*$/, '').replace(/ı/g, 'i').replace(/@/g, '0').replace(/[|_~"'`´©®°»«<>{}\[\]\\]/g, ' ').replace(/^[^A-Za-zÄÖÜäöüß0-9]+/, '').replace(/[\s\/©®|]+$/, '').replace(/\s+[A-Z][A-Z*]?$/, '').replace(/[\s\/©®|.,]+$/, '')
      .replace(/\s*\d+\s*[x×*]\s*$/, '').replace(/\s{2,}/g, ' ').trim();
  }
  const buchstaben = s => (s.match(/[A-Za-zÄÖÜäöüß]/g) || []).length;

  // Wenn die Summe nicht passt: typische Lesefehler durchprobieren. Gelesene Ziffer → mögliche echte Ziffer
  const VERWECHSLUNG = { '0': '689', '2': '30', '3': '28', '5': '63', '6': '058', '8': '0369', '9': '08', '1': '7', '7': '1' };
  function varianten(preis) {
    const neg = preis < 0, s = Math.abs(preis).toFixed(2), [g, c] = s.split('.'), out = new Map();
    const add = (v, kosten) => { const z = Number(v); if (isFinite(z) && z !== Math.abs(preis) && (!out.has(z) || out.get(z) > kosten)) out.set(z, kosten); };
    const ziffern = g + c;
    for (let i = 0; i < ziffern.length; i++) for (const t of (VERWECHSLUNG[ziffern[i]] || '')) {
      const n = ziffern.slice(0, i) + t + ziffern.slice(i + 1);
      add(n.slice(0, g.length) + '.' + n.slice(g.length), 1 + (i < g.length ? 0 : 0.1));
    }
    // überzählige Ziffer im Euro-Teil ("23,41" statt "3,41", "360,92" statt "30,92")
    if (g.length > 1) for (let i = 0; i < g.length; i++) add(g.slice(0, i) + g.slice(i + 1) + '.' + c, 1.2);
    return [...out].map(([v, k]) => ({ d: Math.round(((neg ? -v : v) - preis) * 100), k }));
  }
  function summenKorrektur(pos, summe) {
    const ist = Math.round(pos.reduce((a, p) => a + p.preis, 0) * 100), ziel = Math.round(summe * 100), diff = ziel - ist;
    if (!diff || !pos.length) return;
    // DP über Cent-Differenz: höchstens 3 Änderungen, geringste Kosten; bei Gleichstand keine Korrektur
    let zust = new Map([['0|0', { k: 0, wege: 1, aend: [] }]]);
    pos.forEach((p, i) => {
      const vs = varianten(r2(p.preis - (p.pfand || 0)));
      const neu = new Map(zust);
      for (const [key, z] of zust) {
        const [d, n] = key.split('|').map(Number); if (n >= 3) continue;
        for (const v of vs) {
          const k2 = `${d + v.d}|${n + 1}`, kosten = z.k + v.k, alt = neu.get(k2);
          if (!alt || kosten < alt.k - 1e-9) neu.set(k2, { k: kosten, wege: z.wege, aend: [...z.aend, [i, v.d]] });
          else if (Math.abs(kosten - alt.k) < 1e-9) alt.wege += z.wege;
        }
      }
      zust = neu;
    });
    let best = null, zweit = Infinity;
    for (let n = 1; n <= 3; n++) {
      const z = zust.get(`${diff}|${n}`); if (!z) continue;
      if (!best || z.k < best.k - 1e-9) { if (best) zweit = Math.min(zweit, best.k); best = z; }
      else zweit = Math.min(zweit, z.k);
    }
    if (!best || best.wege > 1 || zweit - best.k < 0.5) return; // nicht eindeutig
    for (const [i, d] of best.aend) { pos[i].preis = r2(pos[i].preis + d / 100); pos[i].korrigiert = true; }
  }

  function auswerten(zeilen) {
    const texte = zeilen.map(z => (typeof z === 'string' ? z : z.text).replace(/\s+/g, ' ').trim()).filter(Boolean);
    let laden = null;
    for (const z of texte.slice(0, 8)) {
      const u = ' ' + z.toUpperCase() + ' ';
      const s = SHOPS.find(n => u.includes(' ' + n.trim() + ' ') || u.includes(n.trim() + ' ') && n.length > 3);
      if (s) { const n = s.trim().replace('DM-DROGERIE', 'DM'); laden = n.length <= 3 ? n.toUpperCase() : n.charAt(0) + n.slice(1).toLowerCase(); break; }
    }
    const pos = [], uebrig = []; let summe = null, offenerName = null;
    for (let i = 0; i < texte.length; i++) {
      const z = randWeg(texte[i]);
      const p = preisAus(z);
      if (ENDE.test(z)) {
        if (p && p.preis > 0) summe = p.preis;
        else if (texte[i + 1]) { const q = preisAus(texte[i + 1]); if (q && buchstaben(q.rest) < 2) summe = q.preis; }
        // große Summe unleserlich? Dann den Betrag aus der Zahlungszeile darunter nehmen (EC-Cash, Girocard, Bar …)
        if (summe === null) for (const n of texte.slice(i + 1, i + 5)) {
          if (/ec|cash|karte|girocard|bar|gegeben|visa|master|maestro|zahlung/i.test(n)) { const q = preisAus(randWeg(n)); if (q && q.preis > 0) { summe = q.preis; break; } }
        }
        if (pos.length) break; else continue;
      }
      if (KOPF_FUSS.test(z)) { offenerName = null; continue; }
      if (MENGE.test(z) && !/pfand/i.test(z)) {
        // Mengenzeile ("2 x 0,99", "0,512 kg x 2,99 EUR/kg") – Preis steht in der Produktzeile
        continue;
      }
      if (!p) {
        // Zeile ohne Preis: vielleicht steht der Preis in der nächsten Zeile (schiefes Foto)
        if (buchstaben(z) >= 3) offenerName = z; else offenerName = null;
        if (buchstaben(z) >= 3 && pos.length) uebrig.push({ text: nameSaeubern(z), preis: null, stelle: pos.length });
        continue;
      }
      let name = nameSaeubern(p.rest);
      if (buchstaben(name) < 2) {
        // nur ein Preis in der Zeile → zum Namen aus der Zeile davor
        if (offenerName && buchstaben(offenerName) >= 3) {
          name = nameSaeubern(offenerName);
          const u = uebrig.findIndex(x => x.preis === null && x.text === name); if (u >= 0) uebrig.splice(u, 1);
        } else { if (pos.length) uebrig.push({ text: '(ohne Namen)', preis: p.preis }); offenerName = null; continue; }
      }
      offenerName = null;
      let preis = p.preis;
      if (/pfand.?r[üu]ck|leergut|rabatt|preisvorteil|nachlass|coupon|gutschein|aktion.*-|sofortrabatt/i.test(name)) preis = -Math.abs(preis);
      if (Math.abs(preis) > 500) { uebrig.push({ text: name, preis }); continue; }
      // Pfand hat typische Beträge: "6,25" ist fast immer "0,25"
      if (/pfand|leergut/i.test(name) && Math.abs(preis) >= 2) {
        const c = Math.round(Math.abs(preis) * 100) % 100, g = Math.floor(Math.abs(preis));
        if (g < 10 && [8, 15, 25].includes(c)) preis = Math.sign(preis) * c / 100;
      }
      const vorher = pos[pos.length - 1];
      if (/pfand/i.test(name) && preis > 0 && !/r[üu]ck|leergut/i.test(name) && vorher && vorher.preis > 0) {
        vorher.pfand = r2((vorher.pfand || 0) + preis); vorher.preis = r2(vorher.preis + preis); continue;
      }
      pos.push({ name: name.slice(0, 50), preis: r2(preis), wem: 'beide' });
    }
    if (summe) summenKorrektur(pos, summe);
    // Genau eine Produktzeile ohne lesbaren Preis und die Summe lässt genau diesen Betrag offen → Preis ausrechnen
    const ohnePreis = uebrig.filter(u => u.preis === null && buchstaben(u.text) >= 3);
    if (summe && ohnePreis.length === 1) {
      const offen = r2(summe - pos.reduce((a, p) => a + p.preis, 0));
      if (offen > 0 && offen < 100) {
        const u = ohnePreis[0];
        pos.splice(u.stelle, 0, { name: u.text.slice(0, 50), preis: offen, wem: 'beide', korrigiert: 'summe' });
        uebrig.splice(uebrig.indexOf(u), 1);
      }
    }
    return { pos, summe, laden, uebrig: uebrig.filter(u => u.text && buchstaben(u.text) >= 3 || u.preis != null).slice(0, 15) };
  }

  window.BonScan = { scannen, vorbereiten, lesen, auswerten, zeilenBauen, _intern: { findeBon, findeBonKanten, zeilenAusrichten } };
})();
