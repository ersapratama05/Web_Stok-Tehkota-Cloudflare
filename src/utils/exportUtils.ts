import { jsPDF } from 'jspdf';
import { BranchTransfer, RekapRecord } from '../types';
import { calculateOmsetKotor, formatDateIndo, formatRupiah, getTodayDateStr } from './calculations';

const OFFICIAL_LOGO_URL = '/assets/aistudio/image_764559de.png';
let cachedLogoImage: HTMLImageElement | null = null;
let cachedLogoDataUrl: string | null = null;

async function loadOfficialLogoImage(): Promise<HTMLImageElement | null> {
  if (cachedLogoImage && cachedLogoImage.complete) {
    return cachedLogoImage;
  }
  return new Promise((resolve) => {
    if (typeof Image === 'undefined') {
      resolve(null);
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      cachedLogoImage = img;
      try {
        const tmp = document.createElement('canvas');
        tmp.width = img.naturalWidth || 256;
        tmp.height = img.naturalHeight || 256;
        const tctx = tmp.getContext('2d');
        if (tctx) {
          tctx.drawImage(img, 0, 0);
          cachedLogoDataUrl = tmp.toDataURL('image/png');
        }
      } catch {}
      resolve(img);
    };
    img.onerror = () => resolve(null);
    img.src = OFFICIAL_LOGO_URL;
  });
}

function drawCircularLogo(
  ctx: CanvasRenderingContext2D,
  logoImg: HTMLImageElement | null,
  cx: number,
  cy: number,
  radius: number
) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#34d399';
  ctx.stroke();
  ctx.clip();

  if (logoImg) {
    const aspect = (logoImg.naturalWidth || 1) / (logoImg.naturalHeight || 1);
    const size = radius * 2;
    let drawW = size;
    let drawH = size;
    if (aspect > 1) {
      drawH = size / aspect;
    } else {
      drawW = size * aspect;
    }
    ctx.drawImage(logoImg, cx - drawW / 2, cy - drawH / 2, drawW, drawH);
  }
  ctx.restore();
}

/**
 * Pecah teks panjang / multibaris menjadi array baris agar muat di lebar kolom tertentu
 */
export function wrapTextLines(
  text: string,
  maxWidth: number,
  measureWidth: (sample: string) => number
): string[] {
  const cleaned = (text || '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) return ['-'];

  const paragraphs = cleaned.split('\n');
  const lines: string[] = [];

  for (const para of paragraphs) {
    const trimmedPara = para.trim();
    if (!trimmedPara) {
      lines.push('');
      continue;
    }

    const words = trimmedPara.split(/\s+/);
    let currentLine = '';

    for (const word of words) {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (measureWidth(candidate) <= maxWidth) {
        currentLine = candidate;
        continue;
      }

      if (currentLine) {
        lines.push(currentLine);
        currentLine = '';
      }

      // Pecah per karakter jika satu kata sangat panjang melebihi maxWidth
      if (measureWidth(word) > maxWidth) {
        let chunk = '';
        for (const ch of word) {
          const nextChunk = chunk + ch;
          if (measureWidth(nextChunk) > maxWidth && chunk) {
            lines.push(chunk);
            chunk = ch;
          } else {
            chunk = nextChunk;
          }
        }
        currentLine = chunk;
      } else {
        currentLine = word;
      }
    }

    if (currentLine) {
      lines.push(currentLine);
    }
  }

  return lines.length > 0 ? lines : ['-'];
}

/**
 * Bangun isi file CSV lengkap termasuk Catatan Tambahan Kasir / Outlet
 */
export function buildRecordCsvContent(record: RekapRecord): string {
  const lines: string[] = [];

  lines.push(`REKAPAN TEH KOTA - CABANG ${record.branch.toUpperCase()}`);
  lines.push(`Tanggal;${record.date}`);
  lines.push(`Waktu Rekap;${record.timeStr || '-'}`);
  lines.push(`Kasir / Pencatat;${record.createdBy}`);
  lines.push(`Status;${record.status.toUpperCase()}`);
  lines.push('');

  lines.push('RINGKASAN KEUANGAN OUTLET');
  lines.push(`Total Omset (Kotor);Rp ${calculateOmsetKotor(record.totalPengeluaran || 0, record.qris || 0, record.omsetAkhir || 0)}`);
  lines.push(`Total Pengeluaran;Rp ${record.totalPengeluaran}`);
  lines.push(`QRIS (Non-Tunai);Rp ${record.qris}`);
  lines.push(`Omset Akhir (Bersih);Rp ${record.omsetAkhir}`);
  lines.push('');

  const gula = record.gulaDetail || {
    gulaAmbil: 0,
    gulaKemarin: 0,
    sisaGula: 0,
    gulaCair: 0,
    habisGula: 0,
  };
  lines.push('REKAP KEBUTUHAN GULA PASIR (KG)');
  lines.push(`Gula Ambil (Baru);${gula.gulaAmbil} KG`);
  lines.push(`Gula Kemarin;${gula.gulaKemarin} KG`);
  lines.push(`Sisa Gula (Fisik);${gula.sisaGula} KG`);
  lines.push(`Gula Cair;${gula.gulaCair} KG`);
  lines.push(`Habis Gula (Otomatis);${gula.habisGula} KG`);
  lines.push('Rumus;Habis Gula = (Ambil + Kemarin) - Sisa - Cair');
  lines.push('');

  lines.push('TABEL REKAP STOK');
  lines.push('Kategori;Nama Barang;Satuan;IN (Masuk);OUT (Keluar);SA (Stok Awal);ST (Stok Akhir);SO (Opname)');
  for (const item of record.stocks) {
    const soDisplay = item.so !== null && item.so !== undefined ? item.so : '-';
    lines.push(
      `"${item.category}";"${item.name}";"${item.unit}";${item.inQty};${item.outQty};${item.sa};${item.st};${soDisplay}`
    );
  }
  lines.push('');

  const cup = record.stocks.find((s) => s.name === 'CUP');
  if (cup && cup.cupDetail) {
    lines.push('DETAIL STOK OPNAME CUP');
    lines.push(`Jumlah Slop;${cup.cupDetail.slop} slop`);
    lines.push(`Jumlah Pcs;${cup.cupDetail.pcs} pcs`);
    lines.push(`Total Fisik SO;${cup.cupDetail.calculatedSo} pcs`);
    lines.push(`CUP Rusak;${cup.cupDetail.rusakPcs} pcs`);
    lines.push('');
  }

  lines.push('DAFTAR PENGELUARAN OPERASIONAL');
  lines.push('No;Nama Pengeluaran;Harga (Rp)');
  if (record.expenses && record.expenses.length > 0) {
    record.expenses.forEach((exp, idx) => {
      lines.push(`${idx + 1};"${(exp.name || '').replace(/"/g, '""')}";${exp.amount}`);
    });
  } else {
    lines.push(';Tidak ada pengeluaran;0');
  }
  lines.push(`;TOTAL PENGELUARAN;${record.totalPengeluaran}`);
  lines.push('');

  const formatCsvNote = (val?: string) => {
    const cleaned = (val || '').replace(/\r\n/g, '\n').trim();
    return (cleaned || '-').replace(/"/g, '""');
  };
  lines.push('CATATAN TAMBAHAN KASIR / OUTLET');
  lines.push(`CATATAN GO FOOD;"${formatCsvNote(record.catatanGrab)}"`);
  lines.push(`CATATAN BARANG;"${formatCsvNote(record.catatanBarang)}"`);
  lines.push(`Catatan;"${formatCsvNote(record.notes)}"`);

  return '\uFEFF' + lines.join('\r\n');
}

/**
 * Unduh Rekapan sebagai File CSV
 */
export function exportRecordToCsv(record: RekapRecord): void {
  const csvContent = buildRecordCsvContent(record);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Rekap_TehKota_${record.branch}_${record.date}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Buat Lembar Rekapan 2 Kolom A4 Otomatis di HTML5 Canvas dengan Logo Resmi Teh Kota Indonesia
 * Meniru persis lembar kertas rekapitulasi fisik outlet Teh Kota
 */
export function renderRecordCanvas(
  record: RekapRecord,
  logoImg: HTMLImageElement | null = cachedLogoImage
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  const scale = 2; // High-res crisp print
  const width = 1200;
  const colW = 560;

  const bahanPokok = record.stocks.filter((s) => s.category === 'Perlengkapan / Bahan Pokok');
  const yoghurtSeries = record.stocks.filter((s) => s.category === 'Yoghurt Series');
  const chocoSeries = record.stocks.filter((s) => s.category === 'Choco Series');
  const teaSeries = record.stocks.filter((s) => s.category === 'Tea Series');
  const coffeeSeries = record.stocks.filter((s) => s.category === 'Coffee Series');

  const expCount = Math.max(record.expenses ? record.expenses.length : 0, 1);

  const rowHeight = 22;
  const headerRowHeight = 24;
  const gap = 12;

  const bahanHeight = headerRowHeight + bahanPokok.length * rowHeight;
  const yoghurtHeight = headerRowHeight + yoghurtSeries.length * rowHeight;
  const chocoSectionHeight = chocoSeries.length > 0 ? headerRowHeight + chocoSeries.length * rowHeight + gap : 0;
  const pengeluaranHeight = headerRowHeight + (expCount + 1) * rowHeight;
  const measureCtx = canvas.getContext('2d');
  const noteMaxWidth = colW - 20;
  const noteLineHeight = 16;
  const noteHeaderHeight = 22;
  const notePadTop = 8;
  const notePadBottom = 10;

  const wrapNoteBlock = (raw?: string): string[] => {
    const val = (raw || '').trim() || '-';
    if (measureCtx) {
      measureCtx.font = '11px "Plus Jakarta Sans", sans-serif';
      return wrapTextLines(val, noteMaxWidth, (sample) => measureCtx.measureText(sample).width);
    }
    return wrapTextLines(val, 76, (sample) => sample.length);
  };

  const buildNoteSection = (title: string, rawText: string) => {
    const text = (rawText || '').trim() || '-';
    const lines = wrapNoteBlock(text);
    return {
      title,
      text,
      lines,
      boxHeight: noteHeaderHeight + notePadTop + lines.length * noteLineHeight + notePadBottom,
    };
  };

  const catatanBarangSection = buildNoteSection('CATATAN BARANG', (record.catatanBarang || '').trim() || '-');

  const leftTotalHeight =
    bahanHeight +
    gap +
    yoghurtHeight +
    gap +
    chocoSectionHeight +
    pengeluaranHeight +
    gap +
    catatanBarangSection.boxHeight;

  const teaHeight = headerRowHeight + teaSeries.length * rowHeight;
  const coffeeHeight = headerRowHeight + coffeeSeries.length * rowHeight;
  const gulaHeight = headerRowHeight + 4 * rowHeight + 28;
  const financialHeight = headerRowHeight + 4 * 26;

  const rightNoteSections: Array<{ title: string; text: string; lines: string[]; boxHeight: number }> = [
    buildNoteSection('CATATAN GO FOOD', (record.catatanGrab || '').trim() || '-'),
  ];

  const legacyNoteRaw = (record.notes || '').trim();
  if (legacyNoteRaw) {
    rightNoteSections.push(buildNoteSection('CATATAN TAMBAHAN KASIR / OUTLET', legacyNoteRaw));
  }

  const noteExtra = rightNoteSections.reduce((sum, sec) => sum + gap + sec.boxHeight, 0);
  const rightTotalHeight =
    teaHeight + gap + coffeeHeight + gap + gulaHeight + gap + financialHeight + noteExtra;

  const contentStartY = 110;
  const bottomFooterHeight = 40;
  const contentHeight = Math.max(leftTotalHeight, rightTotalHeight);
  const totalHeight = contentStartY + contentHeight + bottomFooterHeight;

  canvas.width = width * scale;
  canvas.height = totalHeight * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  ctx.scale(scale, scale);

  // Paper White Background
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, totalHeight);

  // Outer paper border
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 1;
  ctx.strokeRect(10, 10, width - 20, totalHeight - 20);

  // Header Banner - Deep Emerald
  ctx.fillStyle = '#064e3b';
  ctx.fillRect(16, 16, width - 32, 80);

  // Gold accent strip
  ctx.fillStyle = '#f59e0b';
  ctx.fillRect(16, 93, width - 32, 3);

  // Official Teh Kota Logo inside Header
  drawCircularLogo(ctx, logoImg, 56, 56, 28);

  // Header Left Title (shifted cleanly beside logo)
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 21px "Plus Jakarta Sans", sans-serif';
  ctx.fillText('REKAPAN TEH KOTA INDONESIA', 98, 46);

  ctx.fillStyle = '#fbbf24';
  ctx.font = 'bold 13px "Plus Jakarta Sans", sans-serif';
  ctx.fillText(`CABANG: ${record.branch.toUpperCase()}`, 98, 70);

  // Header Right Info
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 13px "Plus Jakarta Sans", sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(`TANGGAL: ${formatDateIndo(record.date)} (${record.date})`, width - 32, 46);

  ctx.fillStyle = '#a7f3d0';
  ctx.font = '11px "Plus Jakarta Sans", sans-serif';
  ctx.fillText(
    `Kasir: ${record.createdBy}  |  Waktu: ${record.timeStr || '-'} WIB  |  Status: ${record.status.toUpperCase()}${
      record.lastEditedBy ? `  |  Revisi: ${record.lastEditedBy}` : ''
    }`,
    width - 32,
    70
  );
  ctx.textAlign = 'left';

  // 2-Column Layout
  const leftX = 24;
  const rightX = 616;
  let leftY = contentStartY;
  let rightY = contentStartY;

  function drawStockTable(
    c: CanvasRenderingContext2D,
    title: string,
    items: typeof record.stocks,
    startX: number,
    startY: number,
    titleBg = '#064e3b'
  ): number {
    let curY = startY;

    c.fillStyle = titleBg;
    c.fillRect(startX, curY, colW, headerRowHeight);

    c.fillStyle = '#ffffff';
    c.font = 'bold 11px "Plus Jakarta Sans", sans-serif';
    c.fillText(title, startX + 8, curY + 16);

    const cols = [
      { label: 'IN', x: startX + 240, w: 64 },
      { label: 'OUT', x: startX + 304, w: 64 },
      { label: 'SA', x: startX + 368, w: 64 },
      { label: 'ST', x: startX + 432, w: 64 },
      { label: 'SO', x: startX + 496, w: 64 },
    ];

    cols.forEach((col) => {
      c.textAlign = 'center';
      c.fillText(col.label, col.x + col.w / 2, curY + 16);
    });
    c.textAlign = 'left';

    curY += headerRowHeight;

    items.forEach((item, idx) => {
      c.fillStyle = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
      c.fillRect(startX, curY, colW, rowHeight);

      c.fillStyle = '#ecfdf5';
      c.fillRect(startX + 432, curY, 64, rowHeight);
      c.fillStyle = '#f1f5f9';
      c.fillRect(startX + 496, curY, 64, rowHeight);

      c.strokeStyle = '#e2e8f0';
      c.lineWidth = 1;
      c.strokeRect(startX, curY, colW, rowHeight);

      cols.forEach((col) => {
        c.beginPath();
        c.moveTo(col.x, curY);
        c.lineTo(col.x, curY + rowHeight);
        c.stroke();
      });

      c.fillStyle = '#0f172a';
      c.font = '600 11px "Plus Jakarta Sans", sans-serif';
      let displayName = item.name;
      if (item.name === 'CUP' && item.cupDetail) {
        displayName = `CUP (${item.cupDetail.slop}S+${item.cupDetail.pcs}p${
          item.cupDetail.rusakPcs ? `, R:${item.cupDetail.rusakPcs}` : ''
        })`;
      }
      c.fillText(displayName, startX + 8, curY + 15);

      c.font = '500 11px "Plus Jakarta Sans", monospace';
      c.textAlign = 'center';

      c.fillStyle = item.inQty > 0 ? '#047857' : '#94a3b8';
      c.fillText(item.inQty > 0 ? String(item.inQty) : '-', cols[0].x + cols[0].w / 2, curY + 15);

      c.fillStyle = item.outQty > 0 ? '#dc2626' : '#94a3b8';
      c.fillText(item.outQty > 0 ? String(item.outQty) : '-', cols[1].x + cols[1].w / 2, curY + 15);

      c.fillStyle = '#334155';
      c.fillText(String(item.sa), cols[2].x + cols[2].w / 2, curY + 15);

      c.fillStyle = '#065f46';
      c.font = 'bold 11px "Plus Jakarta Sans", monospace';
      c.fillText(String(item.st), cols[3].x + cols[3].w / 2, curY + 15);

      c.fillStyle = '#0f172a';
      c.font = 'bold 11px "Plus Jakarta Sans", monospace';
      c.fillText(
        item.so !== null && item.so !== undefined ? String(item.so) : '-',
        cols[4].x + cols[4].w / 2,
        curY + 15
      );

      c.textAlign = 'left';
      curY += rowHeight;
    });

    return curY;
  }

  // --- LEFT COLUMN ---
  leftY = drawStockTable(ctx, 'NAMA BARANG (BAHAN POKOK)', bahanPokok, leftX, leftY, '#064e3b');
  leftY += gap;

  leftY = drawStockTable(ctx, 'YOGHURT SERIES', yoghurtSeries, leftX, leftY, '#0f766e');
  leftY += gap;

  if (chocoSeries.length > 0) {
    leftY = drawStockTable(ctx, 'CHOCO SERIES', chocoSeries, leftX, leftY, '#78350f');
    leftY += gap;
  }

  // Pengeluaran
  ctx.fillStyle = '#991b1b';
  ctx.fillRect(leftX, leftY, colW, headerRowHeight);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 11px "Plus Jakarta Sans", sans-serif';
  ctx.fillText('PENGELUARAN OPERASIONAL', leftX + 8, leftY + 16);
  ctx.textAlign = 'right';
  ctx.fillText('HARGA (RP)', leftX + colW - 12, leftY + 16);
  ctx.textAlign = 'left';
  leftY += headerRowHeight;

  if (record.expenses && record.expenses.length > 0) {
    record.expenses.forEach((exp, idx) => {
      ctx.fillStyle = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
      ctx.fillRect(leftX, leftY, colW, rowHeight);
      ctx.strokeStyle = '#e2e8f0';
      ctx.strokeRect(leftX, leftY, colW, rowHeight);

      ctx.fillStyle = '#334155';
      ctx.font = '500 11px "Plus Jakarta Sans", sans-serif';
      ctx.fillText(`${idx + 1}. ${exp.name}`, leftX + 8, leftY + 15);

      ctx.font = '600 11px "Plus Jakarta Sans", monospace';
      ctx.textAlign = 'right';
      ctx.fillText(formatRupiah(exp.amount), leftX + colW - 12, leftY + 15);
      ctx.textAlign = 'left';

      leftY += rowHeight;
    });
  } else {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(leftX, leftY, colW, rowHeight);
    ctx.strokeStyle = '#e2e8f0';
    ctx.strokeRect(leftX, leftY, colW, rowHeight);
    ctx.fillStyle = '#64748b';
    ctx.font = 'italic 11px "Plus Jakarta Sans", sans-serif';
    ctx.fillText('- Tidak ada pengeluaran operasional -', leftX + 8, leftY + 15);
    leftY += rowHeight;
  }

  ctx.fillStyle = '#fef2f2';
  ctx.fillRect(leftX, leftY, colW, headerRowHeight);
  ctx.strokeStyle = '#fecaca';
  ctx.strokeRect(leftX, leftY, colW, headerRowHeight);
  ctx.fillStyle = '#991b1b';
  ctx.font = 'bold 11px "Plus Jakarta Sans", sans-serif';
  ctx.fillText('TOTAL PENGELUARAN', leftX + 8, leftY + 16);
  ctx.textAlign = 'right';
  ctx.font = 'bold 12px "Plus Jakarta Sans", monospace';
  ctx.fillText(formatRupiah(record.totalPengeluaran), leftX + colW - 12, leftY + 16);
  ctx.textAlign = 'left';
  leftY += headerRowHeight;

  const drawNoteSectionBox = (
    x: number,
    y: number,
    sec: { title: string; text: string; lines: string[]; boxHeight: number }
  ): number => {
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(x, y, colW, sec.boxHeight);
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1;
    ctx.strokeRect(x, y, colW, sec.boxHeight);

    ctx.fillStyle = '#1e293b';
    ctx.fillRect(x, y, colW, noteHeaderHeight);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 11px "Plus Jakarta Sans", sans-serif';
    ctx.fillText(sec.title, x + 10, y + 15);

    ctx.fillStyle = sec.text === '-' ? '#64748b' : '#0f172a';
    ctx.font = '11px "Plus Jakarta Sans", sans-serif';
    let noteLineY = y + noteHeaderHeight + notePadTop + 11;
    for (const line of sec.lines) {
      if (line) {
        ctx.fillText(line, x + 10, noteLineY);
      }
      noteLineY += noteLineHeight;
    }
    return y + sec.boxHeight;
  };

  // CATATAN BARANG di kolom kiri, tepat di bawah Pengeluaran Operasional
  leftY += gap;
  leftY = drawNoteSectionBox(leftX, leftY, catatanBarangSection);

  // --- RIGHT COLUMN ---
  rightY = drawStockTable(ctx, 'TEA SERIES', teaSeries, rightX, rightY, '#047857');
  rightY += gap;

  rightY = drawStockTable(ctx, 'COFFEE SERIES', coffeeSeries, rightX, rightY, '#451a03');
  rightY += gap;

  // Rekap Gula Pasir
  const gula = record.gulaDetail || {
    gulaAmbil: 0,
    gulaKemarin: 0,
    sisaGula: 0,
    gulaCair: 0,
    habisGula: 0,
  };

  ctx.fillStyle = '#065f46';
  ctx.fillRect(rightX, rightY, colW, headerRowHeight);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 11px "Plus Jakarta Sans", sans-serif';
  ctx.fillText('REKAP KEBUTUHAN GULA PASIR (KG)', rightX + 8, rightY + 16);
  rightY += headerRowHeight;

  const gulaRows = [
    { label: 'Gula Ambil (Baru)', val: `${gula.gulaAmbil} KG` },
    { label: 'Gula Kemarin (Sisa Hari Sebelumnya)', val: `${gula.gulaKemarin} KG` },
    { label: 'Sisa Gula (Fisik Belum Cair)', val: `${gula.sisaGula} KG` },
    { label: 'Gula Cair', val: `${gula.gulaCair} KG` },
  ];

  gulaRows.forEach((gr, idx) => {
    ctx.fillStyle = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
    ctx.fillRect(rightX, rightY, colW, rowHeight);
    ctx.strokeStyle = '#e2e8f0';
    ctx.strokeRect(rightX, rightY, colW, rowHeight);

    ctx.fillStyle = '#334155';
    ctx.font = '500 11px "Plus Jakarta Sans", sans-serif';
    ctx.fillText(gr.label, rightX + 8, rightY + 15);

    ctx.font = 'bold 11px "Plus Jakarta Sans", monospace';
    ctx.textAlign = 'right';
    ctx.fillStyle = '#0f172a';
    ctx.fillText(gr.val, rightX + colW - 12, rightY + 15);
    ctx.textAlign = 'left';

    rightY += rowHeight;
  });

  ctx.fillStyle = '#ecfdf5';
  ctx.fillRect(rightX, rightY, colW, 28);
  ctx.strokeStyle = '#10b981';
  ctx.strokeRect(rightX, rightY, colW, 28);

  ctx.fillStyle = '#065f46';
  ctx.font = 'bold 11px "Plus Jakarta Sans", sans-serif';
  ctx.fillText('GULA HABIS (Otomatis):', rightX + 8, rightY + 18);

  ctx.font = '10px "Plus Jakarta Sans", sans-serif';
  ctx.fillStyle = '#047857';
  ctx.fillText(
    `(${gula.gulaAmbil} + ${gula.gulaKemarin}) - ${gula.sisaGula} - ${gula.gulaCair}`,
    rightX + 165,
    rightY + 18
  );

  ctx.textAlign = 'right';
  ctx.font = 'bold 13px "Plus Jakarta Sans", monospace';
  ctx.fillStyle = '#065f46';
  ctx.fillText(`${gula.habisGula} KG`, rightX + colW - 12, rightY + 18);
  ctx.textAlign = 'left';

  rightY += 28 + gap;

  // Ringkasan Keuangan Outlet
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(rightX, rightY, colW, headerRowHeight);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 11px "Plus Jakarta Sans", sans-serif';
  ctx.fillText('RINGKASAN KEUANGAN OUTLET', rightX + 8, rightY + 16);
  rightY += headerRowHeight;

  const finRows = [
    { label: 'TOTAL OMSET (KOTOR)', val: formatRupiah(calculateOmsetKotor(record.totalPengeluaran || 0, record.qris || 0, record.omsetAkhir || 0)), color: '#0f172a', bg: '#ffffff' },
    { label: 'TOTAL PENGELUARAN', val: formatRupiah(record.totalPengeluaran), color: '#dc2626', bg: '#fef2f2' },
    { label: 'QRIS (NON-TUNAI)', val: formatRupiah(record.qris), color: '#0284c7', bg: '#f0f9ff' },
    { label: 'OMSET AKHIR (SETORAN BERSIH)', val: formatRupiah(record.omsetAkhir), color: '#047857', bg: '#ecfdf5' },
  ];

  finRows.forEach((fr) => {
    ctx.fillStyle = fr.bg;
    ctx.fillRect(rightX, rightY, colW, 26);
    ctx.strokeStyle = '#e2e8f0';
    ctx.strokeRect(rightX, rightY, colW, 26);

    ctx.fillStyle = '#334155';
    ctx.font = 'bold 11px "Plus Jakarta Sans", sans-serif';
    ctx.fillText(fr.label, rightX + 8, rightY + 17);

    ctx.textAlign = 'right';
    ctx.font = 'bold 13px "Plus Jakarta Sans", monospace';
    ctx.fillStyle = fr.color;
    ctx.fillText(fr.val, rightX + colW - 12, rightY + 17);
    ctx.textAlign = 'left';

    rightY += 26;
  });

  // CATATAN GRAB & Catatan Lama (jika ada) di kolom kanan — selalu tampil lengkap tanpa terpotong
  for (const sec of rightNoteSections) {
    rightY += gap;
    rightY = drawNoteSectionBox(rightX, rightY, sec);
  }

  // Footer
  const maxEndY = Math.max(leftY, rightY) + 22;
  ctx.fillStyle = '#64748b';
  ctx.font = '10px "Plus Jakarta Sans", sans-serif';
  ctx.fillText(
    `Dicetak otomatis oleh Sistem Rekapan Teh Kota v1.4.0 • Cabang ${record.branch} • Tanggal Cetak: ${getTodayDateStr()}`,
    24,
    maxEndY
  );

  return canvas;
}

/**
 * Unduh Rekapan sebagai File PDF A4 2-Kolom (dengan Logo Resmi Teh Kota)
 */
export async function exportRecordToPdf(record: RekapRecord): Promise<void> {
  const logoImg = await loadOfficialLogoImage();
  const canvas = renderRecordCanvas(record, logoImg);
  const imgData = canvas.toDataURL('image/jpeg', 0.98);

  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth(); // 297mm
  const pageHeight = doc.internal.pageSize.getHeight(); // 210mm

  const margin = 7;
  const maxW = pageWidth - margin * 2;
  const maxH = pageHeight - margin * 2;
  const ratio = canvas.height / canvas.width;

  let drawW = maxW;
  let drawH = drawW * ratio;
  if (drawH > maxH) {
    drawH = maxH;
    drawW = drawH / ratio;
  }
  const offsetX = margin + (maxW - drawW) / 2;

  doc.addImage(imgData, 'JPEG', offsetX, margin, drawW, drawH);
  doc.save(`Rekap_TehKota_${record.branch}_${record.date}.pdf`);
}

/**
 * Unduh Rekapan sebagai File Gambar (PNG / JPG) dengan Logo Resmi Teh Kota
 */
export async function exportRecordToImage(record: RekapRecord, format: 'png' | 'jpeg'): Promise<void> {
  const logoImg = await loadOfficialLogoImage();
  const canvas = renderRecordCanvas(record, logoImg);
  const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const ext = format === 'jpeg' ? 'jpg' : 'png';
  const dataUrl = canvas.toDataURL(mime, 0.95);

  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = `Rekap_TehKota_${record.branch}_${record.date}.${ext}`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

/**
 * Unduh Laporan Catatan Pengiriman Barang Antarcabang sebagai PDF A4 Resmi
 */
export async function exportTransfersToPdf(
  transfers: BranchTransfer[],
  filterLabel = 'Semua Cabang'
): Promise<void> {
  await loadOfficialLogoImage();
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  let y = 12;

  // Header Banner
  doc.setFillColor(6, 78, 59);
  doc.rect(10, y, pageWidth - 20, 24, 'F');
  if (cachedLogoDataUrl) {
    try {
      doc.setFillColor(255, 255, 255);
      doc.circle(22, y + 12, 8.5, 'F');
      doc.addImage(cachedLogoDataUrl, 'PNG', 14, y + 4, 16, 16);
    } catch {}
  }

  doc.setTextColor(255, 255, 255);
  doc.setFontSize(13);
  doc.setFont('helvetica', 'bold');
  doc.text('LAPORAN PENGIRIMAN BARANG ANTARCABANG - TEH KOTA', 34, y + 10);
  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'normal');
  doc.text(
    `Cakupan: ${filterLabel}  |  Total Catatan: ${transfers.length}  |  Dicetak: ${getTodayDateStr()}`,
    34,
    y + 17
  );

  y += 30;

  if (transfers.length === 0) {
    doc.setTextColor(100, 116, 139);
    doc.setFontSize(10);
    doc.text('Tidak ada data catatan pengiriman barang pada filter yang dipilih.', 12, y);
  } else {
    for (const tr of transfers) {
      const estimatedHeight = 26 + tr.items.length * 6;
      if (y + estimatedHeight > 280) {
        doc.addPage();
        y = 14;
      }

      // Transfer Card Header
      doc.setFillColor(241, 245, 249);
      doc.rect(10, y, pageWidth - 20, 14, 'F');
      doc.setDrawColor(203, 213, 225);
      doc.rect(10, y, pageWidth - 20, 14, 'S');

      doc.setTextColor(6, 78, 59);
      doc.setFontSize(9.5);
      doc.setFont('helvetica', 'bold');
      doc.text(`${tr.transferNumber}  •  ${tr.senderBranch} -> ${tr.receiverBranch}`, 13, y + 5.5);

      doc.setTextColor(51, 65, 85);
      doc.setFontSize(8);
      doc.setFont('helvetica', 'normal');
      doc.text(
        `Tanggal: ${tr.date}  |  Pengirim: ${tr.senderName}  |  Penerima: ${tr.receiverName || '-'}`,
        13,
        y + 11
      );

      // Status Pill Text on Right
      doc.setFont('helvetica', 'bold');
      if (tr.status === 'Diterima') doc.setTextColor(4, 120, 87);
      else if (tr.status === 'Ada Selisih') doc.setTextColor(180, 83, 9);
      else if (tr.status === 'Dibatalkan') doc.setTextColor(190, 18, 60);
      else doc.setTextColor(29, 78, 216);
      doc.text(tr.status.toUpperCase(), pageWidth - 13, y + 6, { align: 'right' });

      y += 14;

      // Items List
      for (const item of tr.items) {
        doc.setDrawColor(226, 232, 240);
        doc.rect(10, y, pageWidth - 20, 6, 'S');
        doc.setTextColor(15, 23, 42);
        doc.setFontSize(8);
        doc.setFont('helvetica', 'normal');
        doc.text(`- ${item.itemName} (${item.unit})`, 14, y + 4.2);

        const qtyInfo =
          item.actualQty !== undefined
            ? `Kirim: ${item.sentQty} | Terima: ${item.actualQty}${
                item.discrepancy ? ` (Selisih: ${item.discrepancy > 0 ? '+' : ''}${item.discrepancy})` : ''
              }`
            : `Kirim: ${item.sentQty} ${item.unit}`;
        doc.text(qtyInfo, pageWidth - 14, y + 4.2, { align: 'right' });
        y += 6;
      }

      if (tr.notes || tr.confirmationNote) {
        doc.setFontSize(7.5);
        doc.setTextColor(71, 85, 105);
        const noteLine = [tr.notes ? `Catatan Kirim: ${tr.notes}` : '', tr.confirmationNote ? `Catatan Terima: ${tr.confirmationNote}` : '']
          .filter(Boolean)
          .join(' | ');
        doc.text(noteLine.slice(0, 110), 13, y + 4.2);
        y += 6;
      }

      y += 5;
    }
  }

  doc.save(`Pengiriman_Barang_TehKota_${getTodayDateStr()}.pdf`);
}
