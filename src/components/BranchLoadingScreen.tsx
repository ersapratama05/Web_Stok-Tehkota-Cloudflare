import React from 'react';
import { AlertTriangle, LogOut, RefreshCw } from 'lucide-react';
import { Branch } from '../types';

interface BranchLoadingScreenProps {
  targetBranch: Branch;
  isAdmin?: boolean;
  error: string | null;
  onRetry: () => void;
  onBackToLogin: () => void;
}

export const BranchLoadingScreen: React.FC<BranchLoadingScreenProps> = ({
  targetBranch,
  isAdmin = false,
  error,
  onRetry,
  onBackToLogin,
}) => {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={error ? 'Gagal menyiapkan cabang' : 'Menyiapkan Cabang'}
      className="min-h-screen bg-gradient-to-b from-[#064e3b] via-[#047857] to-[#022c22] text-white flex items-center justify-center p-4 sm:p-6 select-none"
    >
      <style>{`
        @keyframes tk-prep-spin {
          0% { transform: rotate(0deg); }
          100% { transform: rotate(360deg); }
        }
        @keyframes tk-prep-float {
          0%, 100% { transform: translateY(0px); }
          50% { transform: translateY(-6px); }
        }
        @keyframes tk-prep-dot {
          0%, 80%, 100% { transform: translateY(0px); opacity: 0.4; }
          40% { transform: translateY(-5px); opacity: 1; }
        }
        @media (prefers-reduced-motion: reduce) {
          .tk-prep-ring, .tk-prep-cup, .tk-prep-dot {
            animation: none !important;
          }
        }
      `}</style>

      <div className="w-full max-w-sm rounded-3xl bg-emerald-950/55 border border-emerald-400/25 shadow-2xl backdrop-blur-sm px-6 py-9 text-center space-y-6">
        {error ? (
          <>
            <div className="w-20 h-20 rounded-full bg-rose-500/20 border-2 border-rose-300/60 mx-auto flex items-center justify-center shadow-lg">
              <AlertTriangle className="w-10 h-10 text-amber-300" />
            </div>

            <div className="space-y-2">
              <h2 className="font-serif text-xl sm:text-2xl font-bold text-white">
                Gagal Menyiapkan Cabang
              </h2>
              <p className="text-xs sm:text-sm text-emerald-100/90 leading-relaxed">
                {error}
              </p>
            </div>

            <div className="space-y-2.5 pt-1">
              <button
                type="button"
                onClick={onRetry}
                className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-emerald-950 font-bold text-sm shadow-lg flex items-center justify-center gap-2 transition active:scale-[0.98] cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Coba Lagi</span>
              </button>

              <button
                type="button"
                onClick={onBackToLogin}
                className="w-full min-h-[42px] px-4 py-2 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-emerald-100 hover:text-white font-semibold text-xs flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Kembali ke Halaman Masuk</span>
              </button>
            </div>
          </>
        ) : (
          <>
            {/* Animated Teh Kota Cup Emblem + Smooth Rotating Orbital Ring */}
            <div className="relative w-32 h-32 mx-auto flex items-center justify-center">
              <div
                aria-hidden="true"
                className="absolute inset-0 rounded-full border-[3px] border-emerald-300/20 border-t-amber-400 border-r-emerald-300 tk-prep-ring"
                style={{ animation: 'tk-prep-spin 2.2s linear infinite' }}
              />
              <div
                aria-hidden="true"
                className="absolute inset-2.5 rounded-full border-2 border-dashed border-amber-300/35 tk-prep-ring"
                style={{ animation: 'tk-prep-spin 5s linear infinite reverse' }}
              />
              <div
                className="relative w-22 h-22 rounded-full bg-white p-1.5 shadow-xl border-2 border-amber-300 overflow-hidden flex items-center justify-center tk-prep-cup"
                style={{ animation: 'tk-prep-float 2s ease-in-out infinite' }}
              >
                <img
                  src="/assets/aistudio/image_764559de.png"
                  alt="Logo Teh Kota"
                  className="w-full h-full object-contain rounded-full"
                  onError={(e) => {
                    (e.target as HTMLImageElement).src = '/icon.svg';
                  }}
                />
              </div>
            </div>

            {/* Loading Text + Animated Loading Dots */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-center gap-1">
                <h2 className="font-serif text-xl sm:text-2xl font-bold tracking-tight text-white">
                  Menyiapkan Cabang...
                </h2>
              </div>

              <div className="flex items-center justify-center gap-1.5 py-0.5" aria-hidden="true">
                {[0, 1, 2].map((idx) => (
                  <span
                    key={idx}
                    className="w-2.5 h-2.5 rounded-full bg-amber-400 inline-block tk-prep-dot"
                    style={{
                      animation: 'tk-prep-dot 1.2s ease-in-out infinite',
                      animationDelay: `${idx * 0.2}s`,
                    }}
                  />
                ))}
              </div>

              <p className="text-xs sm:text-sm font-semibold text-amber-300">
                {isAdmin
                  ? `Owner • Fokus awal Cabang ${targetBranch}`
                  : `Cabang ${targetBranch}`}
              </p>
              <p className="text-[11px] text-emerald-100/80 leading-relaxed">
                Memuat sesi pengguna dan data operasional cabang...
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
