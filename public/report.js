/* Generador de informe PDF sin dependencias (funciona en el navegador y en Node para pruebas). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Report = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PAGE_W = 595.28;
  const PAGE_H = 841.89;
  const MARGIN = 50;
  const CONTENT_W = PAGE_W - MARGIN * 2;

  /* ---- Anchos de Helvetica (milésimas de em) para ASCII 32..126 ---- */
  const REG = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
    556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
  ];
  const BOLD = [
    278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
    975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
    333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
    611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
  ];

  const SPECIAL = {
    '—': 0x97, '–': 0x96, '“': 0x93, '”': 0x94, '‘': 0x91, '’': 0x92, '•': 0x95, '…': 0x85, '€': 0x80,
  };

  function toWinAnsi(str) {
    let out = '';
    for (const ch of String(str).normalize('NFC')) {
      const cp = ch.codePointAt(0);
      if (cp === 0x202f || cp === 0x2009) out += ' ';
      else if (cp < 32) out += ' ';
      else if (cp <= 126 || (cp >= 160 && cp <= 255)) out += ch;
      else if (SPECIAL[ch] !== undefined) out += String.fromCharCode(SPECIAL[ch]);
      else out += '?';
    }
    return out;
  }

  const escapePdf = (s) => s.replace(/([\\()])/g, '\\$1');

  function charWidth(ch, bold) {
    let c = ch;
    let cp = c.codePointAt(0);
    if (cp > 126) {
      const base = c.normalize('NFD').replace(/[̀-ͯ]/g, '');
      if (base !== c && base.length === 1) c = base;
      else if (c === '¿') c = '?';
      else if (c === '¡') c = '!';
      cp = c.codePointAt(0);
    }
    const table = bold ? BOLD : REG;
    return cp >= 32 && cp <= 126 ? table[cp - 32] : 556;
  }

  function measure(str, size, bold) {
    let w = 0;
    for (const ch of String(str)) w += charWidth(ch, bold);
    return (w / 1000) * size * 1.02; // 2% de margen de seguridad
  }

  function wrap(str, maxW, size, bold) {
    const words = String(str).split(/\s+/).filter(Boolean);
    const lines = [];
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (measure(candidate, size, bold) <= maxW) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      if (measure(word, size, bold) <= maxW) {
        line = word;
      } else {
        let chunk = '';
        for (const ch of word) {
          if (measure(chunk + ch, size, bold) > maxW) {
            lines.push(chunk);
            chunk = ch;
          } else chunk += ch;
        }
        line = chunk;
      }
    }
    if (line) lines.push(line);
    return lines;
  }

  /* ---- Escritor PDF mínimo (texto + rectángulos) ---- */
  const rgb = (c) => `${(c[0] / 255).toFixed(3)} ${(c[1] / 255).toFixed(3)} ${(c[2] / 255).toFixed(3)}`;

  class Pdf {
    constructor() {
      this.pages = [];
      this.addPage();
    }

    addPage() {
      this.pages.push([]);
      return this.pages.length - 1;
    }

    get last() {
      return this.pages.length - 1;
    }

    rect(x, top, w, h, color, page = this.last) {
      this.pages[page].push(`${rgb(color)} rg ${x.toFixed(2)} ${(PAGE_H - top - h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
    }

    text(str, x, baseline, { size = 11, bold = false, color = [31, 41, 55], page = this.last } = {}) {
      const body = escapePdf(toWinAnsi(str));
      this.pages[page].push(
        `BT /${bold ? 'F2' : 'F1'} ${size} Tf ${rgb(color)} rg ${x.toFixed(2)} ${(PAGE_H - baseline).toFixed(2)} Td (${body}) Tj ET`,
      );
    }

    output() {
      const objs = [];
      const n = this.pages.length;
      const pageObj = (i) => 6 + i * 2;
      objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
      objs[2] = `<< /Type /Pages /Kids [${this.pages.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] /Count ${n} >>`;
      objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
      objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
      objs[5] = '<< /Title (Informe de revision Ley 21.719) /Producer (Auditor Ley 21.719) >>';
      this.pages.forEach((ops, i) => {
        const stream = ops.join('\n');
        objs[pageObj(i)] =
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
          `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageObj(i) + 1} 0 R >>`;
        objs[pageObj(i) + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
      });

      let out = '%PDF-1.4\n%âãÏÓ\n';
      const offsets = [];
      for (let i = 1; i < objs.length; i += 1) {
        offsets[i] = out.length;
        out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
      }
      const xref = out.length;
      out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
      for (let i = 1; i < objs.length; i += 1) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
      out += `trailer\n<< /Size ${objs.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

      const bytes = new Uint8Array(out.length);
      for (let i = 0; i < out.length; i += 1) bytes[i] = out.charCodeAt(i) & 255;
      return bytes;
    }
  }

  /* ---- Diseño del informe ---- */
  const INK = [31, 41, 55];
  const MUTED = [100, 116, 139];
  const BRAND = [23, 52, 120];
  const TRACK = [226, 232, 240];
  const STATUS = {
    ok: { label: 'CUMPLE', color: [21, 128, 61] },
    partial: { label: 'PARCIAL', color: [180, 83, 9] },
    fail: { label: 'NO CUMPLE', color: [185, 28, 28] },
    na: { label: 'NO EVALUADO', color: [100, 116, 139] },
  };

  function scoreColor(score) {
    if (score === null || score === undefined) return MUTED;
    if (score >= 80) return STATUS.ok.color;
    if (score >= 60) return STATUS.partial.color;
    return STATUS.fail.color;
  }

  function formatDate(iso) {
    try {
      return new Date(iso).toLocaleString('es-CL', { dateStyle: 'long', timeStyle: 'short', hour12: false, timeZone: 'America/Santiago' });
    } catch {
      return String(iso);
    }
  }

  function buildPdf(data) {
    const pdf = new Pdf();
    let y = 0;
    const ensure = (h) => {
      if (y + h > PAGE_H - 60) {
        pdf.addPage();
        y = MARGIN;
      }
    };
    const paragraph = (str, { size = 10, bold = false, color = INK, x = MARGIN, width = CONTENT_W, gap = 4, leading = 1.4 } = {}) => {
      const lines = wrap(str, width, size, bold);
      const lh = size * leading;
      ensure(lines.length * lh);
      lines.forEach((line, i) => pdf.text(line, x, y + size + i * lh, { size, bold, color }));
      y += lines.length * lh + gap;
    };

    // Encabezado
    pdf.rect(0, 0, PAGE_W, 78, BRAND);
    pdf.text('Informe de revisión · Ley N° 21.719', MARGIN, 38, { size: 19, bold: true, color: [255, 255, 255] });
    pdf.text('Protección de datos personales en sitios web (Chile)', MARGIN, 58, { size: 10, color: [203, 213, 225] });
    y = 104;

    paragraph('Sitio revisado', { size: 9, color: MUTED, gap: 1 });
    paragraph(data.url, { size: 12, bold: true, gap: 8 });
    paragraph(`Fecha de la revisión: ${formatDate(data.generatedAt)}`, { size: 10, gap: 2 });
    paragraph(`La ${data.law ? data.law.name : 'Ley N° 21.719'} entra en vigencia el ${data.law ? data.law.effectiveDate : '1 de diciembre de 2026'}.`, { size: 10, color: MUTED, gap: 14 });

    // Porcentaje
    const color = scoreColor(data.score);
    const pct = data.score === null || data.score === undefined ? '—' : `${data.score}%`;
    ensure(120);
    pdf.text(pct, MARGIN, y + 52, { size: 58, bold: true, color });
    pdf.text('de cumplimiento', MARGIN + measure(pct, 58, true) + 12, y + 52, { size: 14, color: MUTED });
    pdf.text(data.level ? data.level.label : '', MARGIN, y + 74, { size: 13, bold: true, color });
    y += 86;
    pdf.rect(MARGIN, y, CONTENT_W, 12, TRACK);
    if (data.score) pdf.rect(MARGIN, y, (CONTENT_W * data.score) / 100, 12, color);
    y += 28;

    const c = data.counts || { ok: 0, partial: 0, fail: 0, na: 0 };
    ['ok', 'partial', 'fail', 'na'].reduce((x, key) => {
      const label = `${STATUS[key].label}: ${c[key]}`;
      pdf.text(label, x, y + 10, { size: 10, bold: true, color: STATUS[key].color });
      return x + measure(label, 10, true) + 22;
    }, MARGIN);
    y += 30;

    if (data.registry && data.registry.count) {
      const n = data.registry.count;
      paragraph(`Esta página ha sido analizada ${n} ${n === 1 ? 'vez' : 'veces'} con esta herramienta.`, { size: 9, color: MUTED, gap: 2 });
    }
    if (data.cooldown && data.cooldown.cached) {
      paragraph(
        `Este informe corresponde a una revisión anterior (${formatDate(data.generatedAt)}). Se puede volver a analizar la página a partir del ${formatDate(data.cooldown.nextAllowedAt)}.`,
        { size: 9, color: MUTED, gap: 2 },
      );
    }
    (data.notes || []).forEach((note) => paragraph(note, { size: 9, color: MUTED, gap: 6 }));
    y += 6;

    // Contacto de asesoría (solo si hay hallazgos)
    if (data.contact) {
      const lines = wrap(data.contact.message, CONTENT_W - 28, 10, false);
      const contactLine = `Contacto: ${data.contact.name} - ${data.contact.url}${data.contact.email ? ` - ${data.contact.email}` : ''}`;
      const boxH = 20 + 16 + lines.length * 14 + 20 + 8;
      ensure(boxH + 10);
      pdf.rect(MARGIN, y, CONTENT_W, boxH, [232, 240, 254]);
      pdf.rect(MARGIN, y, 4, boxH, BRAND);
      pdf.text('¿Necesitas ayuda para cumplir la ley?', MARGIN + 16, y + 20, { size: 11.5, bold: true, color: BRAND });
      lines.forEach((line, i) => pdf.text(line, MARGIN + 16, y + 38 + i * 14, { size: 10 }));
      pdf.text(contactLine, MARGIN + 16, y + 38 + lines.length * 14 + 6, { size: 10, bold: true, color: BRAND });
      y += boxH + 16;
    }

    // Categorías
    (data.categories || []).forEach((cat) => {
      ensure(60);
      pdf.rect(MARGIN, y, CONTENT_W, 24, [241, 245, 249]);
      pdf.text(cat.name, MARGIN + 10, y + 16, { size: 12, bold: true, color: BRAND });
      const catPct = cat.score === null ? 'No evaluado' : `${cat.score}%`;
      const w = measure(catPct, 12, true);
      pdf.text(catPct, PAGE_W - MARGIN - 10 - w, y + 16, { size: 12, bold: true, color: scoreColor(cat.score) });
      y += 34;

      cat.items.forEach((item) => {
        const st = STATUS[item.status];
        const textX = MARGIN + 92;
        const textW = CONTENT_W - 92;
        const titleLines = wrap(item.title, textW, 10.5, true);
        const where = (item.evidence || []).map((w) => { try { const u = new URL(w); return `${u.pathname}${u.search}` || '/'; } catch { return String(w); } });
        const detailLines = wrap(where.length ? `${item.detail} Dónde: ${where.join(', ')}.` : item.detail, textW, 9.5, false);
        const block = titleLines.length * 14 + detailLines.length * 13 + 12;
        ensure(block);
        pdf.text(st.label, MARGIN, y + 11, { size: 8.5, bold: true, color: st.color });
        titleLines.forEach((line, i) => pdf.text(line, textX, y + 11 + i * 14, { size: 10.5, bold: true }));
        const detailTop = y + 11 + titleLines.length * 14 - 1;
        detailLines.forEach((line, i) => pdf.text(line, textX, detailTop + i * 13, { size: 9.5, color: MUTED }));
        y += block;
      });
      y += 8;
    });

    // Alcance
    ensure(110);
    pdf.rect(MARGIN, y, CONTENT_W, 1, TRACK);
    y += 12;
    paragraph('Alcance de esta revisión', { size: 11, bold: true, color: BRAND, gap: 3 });
    paragraph(
      'Esta es una revisión automática y referencial. Analiza únicamente lo que cualquier visitante puede ver públicamente en el sitio ' +
        '(textos, enlaces, formularios, cookies y configuración de seguridad visibles). No revisa bases de datos, contratos, procesos internos ' +
        'ni lo que ocurre dentro del sitio después de iniciar sesión. El porcentaje no constituye una certificación ni reemplaza la asesoría ' +
        'de un abogado o de un especialista en protección de datos.',
      { size: 9, color: MUTED },
    );

    // Pie de página
    const total = pdf.pages.length;
    pdf.pages.forEach((_, i) => {
      pdf.text(`Auditor Ley 21.719 · ${data.host || ''}`, MARGIN, PAGE_H - 28, { size: 8, color: MUTED, page: i });
      const label = `Página ${i + 1} de ${total}`;
      pdf.text(label, PAGE_W - MARGIN - measure(label, 8, false), PAGE_H - 28, { size: 8, color: MUTED, page: i });
    });

    return pdf.output();
  }

  function fileName(data) {
    const day = String(data.generatedAt || '').slice(0, 10).replace(/-/g, '');
    const host = String(data.host || 'sitio').replace(/[^a-z0-9.-]/gi, '-');
    return `informe-ley-21719-${host}-${day}.pdf`;
  }

  return { buildPdf, fileName, wrap, measure };
});
