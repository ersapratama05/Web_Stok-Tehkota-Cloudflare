import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { Branch, MonthlyReportData, RekapRecord } from '../types';
import { apiFetch } from '../utils/api';
import {
  formatRupiah,
  getCurrentMonthStr,
  getJakartaDateOffsetStr,
  getTodayDateStr,
  getYesterdayDateStr,
} from '../utils/calculations';
import { computeLocalMonthlyReport, getCachedRecords, getLocalDraft, removeRecordFromLocalCache } from '../utils/storage';
import {
  FileBarChart,
  Calendar,
  ChevronRight,
  RotateCcw,
  BarChart3,
  LineChart as LineChartIcon,
  Bot,
} from 'lucide-react';

interface LaporanViewProps {
  onOpenRecordDetail: (record: RekapRecord) => void;
  onNavigateToRekap: (date: string) => void;
}

export const LaporanView: React.FC<LaporanViewProps> = ({
  onOpenRecordDetail,
  onNavigateToRekap,
}) => {
  const { user, activeBranch } = useAuth();
  const [selectedBranch, setSelectedBranch] = useState<Branch | 'All'>(
    user?.role !== 'admin' && user?.branch ? user.branch : activeBranch
  );
  const [selectedMonth, setSelectedMonth] = useState<string>(() => getCurrentMonthStr());
  const [rangeFilter, setRangeFilter] = useState<'all_month' | 'today' | 'yesterday' | '7days' | '30days'>('all_month');
  const [searchFilter, setSearchFilter] = useState<string>('');

  const [reportData, setReportData] = useState<MonthlyReportData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [chartType, setChartType] = useState<'line' | 'bar'>('line');
  const reportAbortRef = React.useRef<AbortController | null>(null);

  useEffect(() => {
    if (user?.role !== 'admin' && user?.branch && selectedBranch !== user.branch) {
      setSelectedBranch(user.branch);
    }
  }, [user, selectedBranch]);

  const fetchMonthlyReport = useCallback(async () => {
    if (reportAbortRef.current) {
      reportAbortRef.current.abort();
    }
    const controller = new AbortController();
    reportAbortRef.current = controller;

    setLoading(true);
    setLoadError(null);
    const effectiveBranch = user?.role !== 'admin' && user?.branch ? user.branch : selectedBranch;
    try {
      const res = await apiFetch(`/api/reports/monthly?branch=${effectiveBranch}&month=${selectedMonth}`, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const data = await res.json();
        if (!controller.signal.aborted) {
          setReportData(data);
        }
        return;
      }
      if (!navigator.onLine) {
        setReportData(computeLocalMonthlyReport(effectiveBranch, selectedMonth));
      } else {
        const errData = await res.json().catch(() => null);
        setLoadError(errData?.error || 'Gagal memuat laporan terbaru dari database pusat.');
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      if (!navigator.onLine) {
        setReportData(computeLocalMonthlyReport(effectiveBranch, selectedMonth));
      } else {
        setLoadError('Koneksi ke server pusat terputus saat memuat laporan.');
      }
    } finally {
      if (reportAbortRef.current === controller) {
        setLoading(false);
      }
    }
  }, [selectedBranch, selectedMonth, user?.role, user?.branch]);

  useEffect(() => {
    fetchMonthlyReport();
    return () => {
      if (reportAbortRef.current) {
        reportAbortRef.current.abort();
      }
    };
  }, [fetchMonthlyReport]);

  // Real-time synchronization listener: auto-refresh when any device saves (debounced)
  useEffect(() => {
    let syncTimer: ReturnType<typeof setTimeout> | null = null;
    const handleSync = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      if (detail?.isInitialPoll) return;
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        fetchMonthlyReport();
      }, 200);
    };
    window.addEventListener('tehkota:sync-record', handleSync);
    window.addEventListener('tehkota:sync-transfer', handleSync);
    return () => {
      if (syncTimer) clearTimeout(syncTimer);
      window.removeEventListener('tehkota:sync-record', handleSync);
      window.removeEventListener('tehkota:sync-transfer', handleSync);
    };
  }, [fetchMonthlyReport]);

  // Handle clicking a day in the table
  const handleDayClick = async (dateStr: string, hasRekap: boolean, rekapId?: string) => {
    if (hasRekap && rekapId) {
      try {
        const res = await apiFetch(`/api/records/${rekapId}`);
        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json')) {
          const data = await res.json();
          onOpenRecordDetail(data.record);
          return;
        }
        if (res.status === 404) {
          removeRecordFromLocalCache(rekapId, undefined, dateStr);
          await fetchMonthlyReport();
          onNavigateToRekap(dateStr);
          return;
        }
      } catch {
        // fallback only when network offline
      }
      if (!navigator.onLine) {
        const cached = getCachedRecords().find((r) => r.id === rekapId || r.date === dateStr);
        if (cached) {
          onOpenRecordDetail(cached);
          return;
        }
        const draft = getLocalDraft(selectedBranch === 'All' ? activeBranch : selectedBranch, dateStr);
        if (draft) {
          onOpenRecordDetail(draft);
          return;
        }
      }
    }
    onNavigateToRekap(dateStr);
  };

  // WIB Quick date filtering computations
  const todayStr = getTodayDateStr();
  const yesterdayStr = getYesterdayDateStr();
  const min7Date = getJakartaDateOffsetStr(-7);
  const min30Date = getJakartaDateOffsetStr(-30);

  const allDailyList = reportData?.dailyData || [];
  const filteredDailyList = allDailyList.filter((d) => {
    if (rangeFilter === 'today' && d.date !== todayStr) return false;
    if (rangeFilter === 'yesterday' && d.date !== yesterdayStr) return false;
    if (rangeFilter === '7days' && d.date < min7Date) return false;
    if (rangeFilter === '30days' && d.date < min30Date) return false;
    if (searchFilter.trim() !== '') {
      const q = searchFilter.toLowerCase();
      if (!d.date.includes(q) && !d.dayName.toLowerCase().includes(q)) return false;
    }
    return true;
  });

  const dailyList = allDailyList;
  const maxOmset = Math.max(
    ...dailyList.map((d) => Math.max(d.omsetKotor, d.omsetBersih)),
    2000000
  );

  return (
    <div className="space-y-5 pb-24 md:pb-8">
      {/* Top Filter Bar */}
      <div className="bg-white rounded-2xl p-4 sm:p-5 border border-slate-200 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
          <div>
            <h2 className="text-lg sm:text-xl font-bold text-slate-900 flex items-center gap-2">
              <FileBarChart className="w-5 h-5 text-emerald-800" />
              <span>Laporan &amp; Riwayat Terpusat</span>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 flex items-center gap-1 border border-emerald-300">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-600 animate-pulse" />
                Live Sync
              </span>
            </h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Pantau tren omset kotor, omset bersih, dan riwayat harian seluruh cabang secara real-time
            </p>
          </div>

          <button
            onClick={fetchMonthlyReport}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 transition self-start sm:self-auto"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Segarkan Data</span>
          </button>
        </div>

        {loadError && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-900 text-xs font-semibold flex items-center justify-between gap-2">
            <span>{loadError}</span>
            <button
              type="button"
              onClick={fetchMonthlyReport}
              className="px-2.5 py-1 rounded-lg bg-rose-700 text-white hover:bg-rose-800 text-[11px] font-bold shrink-0"
            >
              Coba Lagi
            </button>
          </div>
        )}

        {/* Filter Controls: Branch & Month */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {/* Branch Picker */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Pilih Cabang
            </label>
            <div className="grid grid-cols-3 gap-2">
              {(['Sompok', 'Suyudono', 'All'] as const).map((b) => (
                <button
                  key={b}
                  type="button"
                  disabled={user?.role !== 'admin' && b !== user?.branch}
                  onClick={() => setSelectedBranch(b)}
                  className={`py-2 px-3 rounded-xl text-xs font-bold border transition ${
                    selectedBranch === b
                      ? 'bg-emerald-800 text-white border-emerald-800 shadow-sm'
                      : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed'
                  }`}
                >
                  {b === 'All' ? 'Kedua Cabang' : `Cabang ${b}`}
                </button>
              ))}
            </div>
          </div>

          {/* Month Picker */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Pilih Bulan Laporan
            </label>
            <div className="relative">
              <input
                type="month"
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(e.target.value)}
                className="w-full pl-9 pr-3 py-2 text-xs sm:text-sm font-semibold rounded-xl border border-slate-300 focus:ring-2 focus:ring-emerald-600 outline-none"
              />
              <Calendar className="w-4 h-4 text-slate-600 absolute left-3 top-2.5" />
            </div>
          </div>
        </div>

        {/* Quick Range Tabs: Hari Ini, Kemarin, 7 Hari, 30 Hari, Bulan Ini */}
        <div className="pt-2 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 custom-scrollbar">
            <span className="text-[11px] font-bold text-slate-500 mr-1 shrink-0">Filter Cepat:</span>
            {[
              { id: 'all_month', label: 'Bulan Ini' },
              { id: 'today', label: 'Hari Ini' },
              { id: 'yesterday', label: 'Kemarin' },
              { id: '7days', label: '7 Hari Terakhir' },
              { id: '30days', label: '30 Hari Terakhir' },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setRangeFilter(tab.id as any)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition ${
                  rangeFilter === tab.id
                    ? 'bg-emerald-800 text-white shadow-xs'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              placeholder="Cari tanggal / hari..."
              value={searchFilter}
              onChange={(e) => setSearchFilter(e.target.value)}
              className="px-3 py-1.5 text-xs rounded-xl border border-slate-300 focus:ring-2 focus:ring-emerald-600 outline-none w-full sm:w-48 bg-slate-50"
            />
          </div>
        </div>
      </div>

      {/* KPI Cards: Total Final Bulanan (Tidak Termasuk Draf) */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-sm">
          <span className="text-[10px] font-bold text-slate-600 uppercase block mb-1">
            Omset Kotor Final
          </span>
          <span className="text-base sm:text-lg font-bold text-slate-900 font-mono tabular-nums">
            {reportData ? formatRupiah(reportData.totalOmsetKotor) : '...'}
          </span>
          <span className="text-[10px] text-slate-500 block mt-0.5">Rekapan Final saja</span>
        </div>

        <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-sm bg-gradient-to-br from-white to-emerald-50/50">
          <span className="text-[10px] font-bold text-emerald-800 uppercase block mb-1">
            Omset Bersih Final
          </span>
          <span className="text-base sm:text-lg font-bold text-emerald-800 font-mono tabular-nums">
            {reportData ? formatRupiah(reportData.totalOmsetBersih) : '...'}
          </span>
          <span className="text-[10px] text-emerald-700/80 block mt-0.5">Draf tidak dihitung</span>
        </div>

        <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-sm">
          <span className="text-[10px] font-bold text-rose-800 uppercase block mb-1">
            Pengeluaran Final
          </span>
          <span className="text-base sm:text-lg font-bold text-rose-700 font-mono tabular-nums">
            {reportData ? formatRupiah(reportData.totalPengeluaran) : '...'}
          </span>
        </div>

        <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-sm">
          <span className="text-[10px] font-bold text-blue-800 uppercase block mb-1">
            Total QRIS Final
          </span>
          <span className="text-base sm:text-lg font-bold text-blue-700 font-mono tabular-nums">
            {reportData ? formatRupiah(reportData.totalQris) : '...'}
          </span>
        </div>

        <div className="col-span-2 sm:col-span-1 bg-amber-50/60 rounded-2xl p-4 border border-amber-200 shadow-sm">
          <span className="text-[10px] font-bold text-amber-900 uppercase block mb-1">
            Gula Habis Final
          </span>
          <span className="text-base sm:text-lg font-bold text-amber-900 font-mono tabular-nums">
            {reportData ? `${reportData.totalGulaHabis ?? 0} KG` : '...'}
          </span>
        </div>
      </div>

      {/* Omzet Sementara (Draf Belum Closing - Terpisah dari Total Final) */}
      {(reportData?.draftTotals?.count || 0) > 0 && (
        <div className="bg-amber-50/90 border border-amber-300 rounded-2xl p-4 space-y-2 shadow-xs">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="px-2 py-0.5 rounded bg-amber-300 text-amber-950 font-extrabold text-[10px] uppercase">
                DRAF
              </span>
              <h3 className="text-xs sm:text-sm font-bold text-amber-950">
                Omzet Sementara ({reportData?.draftTotals?.count} Rekapan Draf Belum Closing)
              </h3>
            </div>
            <span className="text-[11px] text-amber-900 font-medium">
              Akan masuk ke Total Final setelah closing pukul 22.00 WIB atau finalisasi manual
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            <div className="bg-white/90 p-2.5 rounded-xl border border-amber-200">
              <span className="text-[10px] text-amber-800 block">Omset Kotor Sementara</span>
              <strong className="font-mono text-slate-900">
                {formatRupiah(reportData?.draftTotals?.totalOmsetKotor || 0)}
              </strong>
            </div>
            <div className="bg-white/90 p-2.5 rounded-xl border border-amber-200">
              <span className="text-[10px] text-amber-800 block">Omset Bersih Sementara</span>
              <strong className="font-mono text-emerald-800">
                {formatRupiah(reportData?.draftTotals?.totalOmsetBersih || 0)}
              </strong>
            </div>
            <div className="bg-white/90 p-2.5 rounded-xl border border-amber-200">
              <span className="text-[10px] text-amber-800 block">Pengeluaran Sementara</span>
              <strong className="font-mono text-rose-700">
                {formatRupiah(reportData?.draftTotals?.totalPengeluaran || 0)}
              </strong>
            </div>
            <div className="bg-white/90 p-2.5 rounded-xl border border-amber-200">
              <span className="text-[10px] text-amber-800 block">QRIS Sementara</span>
              <strong className="font-mono text-blue-700">
                {formatRupiah(reportData?.draftTotals?.totalQris || 0)}
              </strong>
            </div>
          </div>
        </div>
      )}

      {/* Interactive Charts: Tren Omset Harian */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-100">
          <div>
            <h3 className="text-base font-bold text-slate-900">
              Grafik Tren &amp; Perbandingan Omset Harian
            </h3>
            <p className="text-xs text-slate-600">
              Perbandingan Omset Kotor (Emas) vs Omset Bersih (Hijau)
            </p>
          </div>

          <div className="flex items-center gap-1.5 self-start sm:self-auto">
            <button
              onClick={() => setChartType('line')}
              className={`flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold transition ${
                chartType === 'line'
                  ? 'bg-emerald-800 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              <LineChartIcon className="w-3.5 h-3.5" />
              <span>Garis</span>
            </button>
            <button
              onClick={() => setChartType('bar')}
              className={`flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold transition ${
                chartType === 'bar'
                  ? 'bg-emerald-800 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" />
              <span>Batang</span>
            </button>
          </div>
        </div>

        {/* Chart Viewport */}
        {loading ? (
          <div className="h-64 flex items-center justify-center text-xs text-slate-600">
            <div className="animate-spin w-6 h-6 border-2 border-emerald-600 border-t-transparent rounded-full mr-2" />
            Memuat grafik...
          </div>
        ) : dailyList.length === 0 ? (
          <div className="h-64 flex items-center justify-center text-xs text-slate-600">
            Tidak ada data rekapan untuk bulan ini.
          </div>
        ) : (
          <div className="overflow-x-auto custom-scrollbar">
            <div className="min-w-[650px] sm:min-w-full">
              {/* SVG Chart */}
              <div className="h-64 w-full relative">
                <svg className="w-full h-full overflow-visible" viewBox="0 0 900 240">
                  {/* Grid Lines */}
                  {[0, 0.25, 0.5, 0.75, 1].map((pct, i) => {
                    const y = 200 - pct * 170;
                    const val = maxOmset * pct;
                    return (
                      <g key={i}>
                        <line
                          x1="50"
                          y1={y}
                          x2="880"
                          y2={y}
                          stroke="#e2e8f0"
                          strokeDasharray="4 4"
                          strokeWidth="1"
                        />
                        <text
                          x="45"
                          y={y + 3}
                          fontSize="9"
                          fill="#94a3b8"
                          textAnchor="end"
                          className="font-mono"
                        >
                          {val >= 1000000 ? `${(val / 1000000).toFixed(1)}jt` : `${Math.round(val / 1000)}k`}
                        </text>
                      </g>
                    );
                  })}

                  {/* Render Bar or Line */}
                  {chartType === 'bar' ? (
                    // Bar Chart
                    dailyList.map((d, idx) => {
                      const totalDays = dailyList.length;
                      const availWidth = 820;
                      const step = availWidth / totalDays;
                      const x = 55 + idx * step;
                      const barW = Math.max(step * 0.35, 4);

                      const hKotor = (d.omsetKotor / maxOmset) * 170;
                      const hBersih = (d.omsetBersih / maxOmset) * 170;

                      return (
                        <g key={d.date} className="group cursor-pointer">
                          {/* Omset Kotor Bar */}
                          <rect
                            x={x}
                            y={200 - hKotor}
                            width={barW}
                            height={hKotor}
                            fill="#f59e0b"
                            rx="2"
                            className="transition-all hover:opacity-80"
                          />
                          {/* Omset Bersih Bar */}
                          <rect
                            x={x + barW + 1}
                            y={200 - hBersih}
                            width={barW}
                            height={hBersih}
                            fill="#059669"
                            rx="2"
                            className="transition-all hover:opacity-80"
                          />
                          {/* X label every 3 days */}
                          {idx % 3 === 0 && (
                            <text
                              x={x + barW}
                              y="220"
                              fontSize="9"
                              fill="#64748b"
                              textAnchor="middle"
                            >
                              {idx + 1}
                            </text>
                          )}
                        </g>
                      );
                    })
                  ) : (
                    // Line Chart
                    <>
                      {/* Area Fill for Omset Bersih */}
                      <path
                        d={`M 55 200 ${dailyList
                          .map((d, i) => {
                            const x = 55 + i * (820 / (dailyList.length - 1 || 1));
                            const y = 200 - (d.omsetBersih / maxOmset) * 170;
                            return `L ${x} ${y}`;
                          })
                          .join(' ')} L 875 200 Z`}
                        fill="rgba(5, 150, 105, 0.12)"
                      />

                      {/* Line for Omset Kotor (Amber) */}
                      <path
                        d={`M ${dailyList
                          .map((d, i) => {
                            const x = 55 + i * (820 / (dailyList.length - 1 || 1));
                            const y = 200 - (d.omsetKotor / maxOmset) * 170;
                            return `${i === 0 ? '' : 'L'} ${x} ${y}`;
                          })
                          .join(' ')}`}
                        fill="none"
                        stroke="#f59e0b"
                        strokeWidth="2.5"
                      />

                      {/* Line for Omset Bersih (Emerald) */}
                      <path
                        d={`M ${dailyList
                          .map((d, i) => {
                            const x = 55 + i * (820 / (dailyList.length - 1 || 1));
                            const y = 200 - (d.omsetBersih / maxOmset) * 170;
                            return `${i === 0 ? '' : 'L'} ${x} ${y}`;
                          })
                          .join(' ')}`}
                        fill="none"
                        stroke="#059669"
                        strokeWidth="2.5"
                      />

                      {/* Data Points */}
                      {dailyList.map((d, idx) => {
                        const x = 55 + idx * (820 / (dailyList.length - 1 || 1));
                        const yBersih = 200 - (d.omsetBersih / maxOmset) * 170;
                        if (d.hasRekap) {
                          return (
                            <circle
                              key={d.date}
                              cx={x}
                              cy={yBersih}
                              r="4"
                              fill="#064e3b"
                              stroke="#ffffff"
                              strokeWidth="2"
                              className="cursor-pointer hover:r-6 transition-all"
                            />
                          );
                        }
                        return null;
                      })}

                      {/* X Labels */}
                      {dailyList.map((d, idx) => {
                        const x = 55 + idx * (820 / (dailyList.length - 1 || 1));
                        if (idx % 3 === 0) {
                          return (
                            <text
                              key={d.date}
                              x={x}
                              y="220"
                              fontSize="9"
                              fill="#64748b"
                              textAnchor="middle"
                            >
                              {idx + 1}
                            </text>
                          );
                        }
                        return null;
                      })}
                    </>
                  )}
                </svg>
              </div>

              {/* Chart Legend */}
              <div className="flex items-center justify-center gap-6 pt-2 text-xs font-semibold text-slate-700">
                <div className="flex items-center gap-2">
                  <span className="w-3 h-3 rounded-full bg-amber-500" />
                  <span>Omset Kotor (Rp)</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-3 h-3 rounded-full bg-emerald-600" />
                  <span>Omset Bersih (Rp)</span>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Tabel Riwayat Harian Bulanan (Clickable row opens detail or form) */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 sm:p-5 border-b border-slate-100 flex items-center justify-between">
          <div>
            <h3 className="text-base font-bold text-slate-900">
              Tabel Riwayat Rekapan Harian
            </h3>
            <p className="text-xs text-slate-600">
              Klik pada baris tanggal untuk melihat detail lengkap atau membuat rekapan baru.
            </p>
          </div>
        </div>

        <div className="overflow-x-auto custom-scrollbar">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[#064e3b] text-white font-bold">
                <th className="py-2.5 px-4">Tanggal</th>
                <th className="py-2.5 px-3 text-right">Omset Kotor</th>
                <th className="py-2.5 px-3 text-right">Pengeluaran</th>
                <th className="py-2.5 px-3 text-right">QRIS</th>
                <th className="py-2.5 px-3 text-right">Omset Bersih</th>
                <th className="py-2.5 px-3 text-right">Gula (KG)</th>
                <th className="py-2.5 px-3 text-center">Status</th>
                <th className="py-2.5 px-3 text-center">Aksi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredDailyList.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-xs text-slate-500">
                    Tidak ada rekapan untuk filter yang dipilih ({rangeFilter !== 'all_month' ? rangeFilter : 'bulan ini'}{searchFilter ? `, pencarian "${searchFilter}"` : ''}).
                  </td>
                </tr>
              ) : (
                filteredDailyList.map((day, idx) => (
                  <tr
                    key={day.date}
                    onClick={() => handleDayClick(day.date, day.hasRekap, day.rekapId)}
                    className={`hover:bg-emerald-50/40 cursor-pointer transition ${
                      day.hasRekap ? (idx % 2 === 0 ? 'bg-white' : 'bg-slate-50/50') : 'bg-slate-50/20 text-slate-400'
                    }`}
                  >
                    <td className="py-2.5 px-4 font-semibold text-slate-900">
                      <div className="flex items-center gap-2">
                        <span className="font-bold">{day.dayName}</span>
                        <span className="text-[11px] text-slate-600">{day.date}</span>
                      </div>
                    </td>

                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-800">
                      {day.hasRekap ? formatRupiah(day.omsetKotor) : '-'}
                    </td>

                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-rose-700">
                      {day.hasRekap ? formatRupiah(day.pengeluaran) : '-'}
                    </td>

                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-blue-700">
                      {day.hasRekap ? formatRupiah(day.qris) : '-'}
                    </td>

                    <td className="py-2.5 px-3 text-right font-mono font-bold text-emerald-800 tabular-nums">
                      {day.hasRekap ? (
                        <div>
                          <span>{formatRupiah(day.omsetBersih)}</span>
                          {day.status === 'draft' && (
                            <span className="block text-[9px] font-sans font-semibold text-amber-800">
                              (Sementara)
                            </span>
                          )}
                        </div>
                      ) : (
                        '-'
                      )}
                    </td>

                    <td className="py-2.5 px-3 text-right font-mono font-semibold text-amber-800 tabular-nums">
                      {day.hasRekap ? `${day.habisGula ?? 0} KG` : '-'}
                    </td>

                    <td className="py-2.5 px-3 text-center">
                      {day.hasRekap ? (
                        <div className="flex flex-col items-center gap-0.5">
                          {day.hasFinal && day.hasDraft ? (
                            <div className="flex items-center gap-1 flex-wrap justify-center">
                              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
                                Final
                              </span>
                              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-300">
                                DRAF
                              </span>
                            </div>
                          ) : (
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                                (day.hasDraft || day.status === 'draft') && !day.hasFinal
                                  ? 'bg-amber-100 text-amber-900 border border-amber-300'
                                  : 'bg-emerald-100 text-emerald-800'
                              }`}
                            >
                              {(day.hasDraft || day.status === 'draft') && !day.hasFinal ? 'DRAF' : 'Final'}
                            </span>
                          )}
                          {day.closedBySystem && (day.hasFinal || day.status !== 'draft') && (
                            <span className="text-[9px] font-bold text-indigo-700 inline-flex items-center gap-0.5">
                              <Bot className="w-2.5 h-2.5" />
                              Auto 22.00
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="text-[10px] text-slate-600">Belum diisi</span>
                      )}
                    </td>

                    <td className="py-2.5 px-3 text-center">
                      <div className="flex items-center justify-center gap-1.5">
                        <span className="text-emerald-700 hover:text-emerald-900 font-bold text-[11px] inline-flex items-center gap-0.5">
                          {day.hasRekap ? 'Detail' : '+ Buat'}
                          <ChevronRight className="w-3.5 h-3.5" />
                        </span>
                        {day.hasRekap && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onNavigateToRekap(day.date);
                            }}
                            className="text-[10px] font-bold text-amber-800 bg-amber-50 hover:bg-amber-100 px-2 py-0.5 rounded border border-amber-200 transition"
                            title="Edit rekapan tanggal ini langsung"
                          >
                            Edit
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
