import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Store } from 'lucide-react';
import {
  isSplashSoundEnabled,
  playSplashGreetingSound,
  stopSplashGreetingSound,
} from '../utils/splashSound';

interface SplashScreenProps {
  onFinish: () => void;
  durationMs?: number;
}

type AudioPlayPhase = 'disabled' | 'pending' | 'playing' | 'played' | 'blocked';

export const SplashScreen: React.FC<SplashScreenProps> = ({
  onFinish,
  durationMs = 2200,
}) => {
  const [isLeaving, setIsLeaving] = useState<boolean>(false);

  const hasAttemptedMountPlayRef = useRef<boolean>(false);
  const playPhaseRef = useRef<AudioPlayPhase>(
    isSplashSoundEnabled() ? 'pending' : 'disabled'
  );
  const finishedRef = useRef<boolean>(false);
  const fadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audioWaitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const beginExitTransition = useCallback(() => {
    if (audioWaitTimerRef.current) {
      clearTimeout(audioWaitTimerRef.current);
      audioWaitTimerRef.current = null;
    }
    if (fadeTimerRef.current) {
      clearTimeout(fadeTimerRef.current);
    }
    setIsLeaving(true);
    fadeTimerRef.current = setTimeout(() => {
      onFinish();
    }, 320);
  }, [onFinish]);

  useEffect(() => {
    if (!hasAttemptedMountPlayRef.current) {
      hasAttemptedMountPlayRef.current = true;

      if (!isSplashSoundEnabled()) {
        playPhaseRef.current = 'disabled';
        stopSplashGreetingSound();
      } else {
        playPhaseRef.current = 'pending';
        playSplashGreetingSound({
          onEnded: () => {
            playPhaseRef.current = 'played';
          },
          onError: () => {
            if (playPhaseRef.current === 'pending' || playPhaseRef.current === 'playing') {
              playPhaseRef.current = 'blocked';
            }
          },
        }).then((res) => {
          // Do not overwrite state if user already triggered Masuk Outlet
          if (finishedRef.current) return;
          if (res.played) {
            if (playPhaseRef.current !== 'played') {
              playPhaseRef.current = 'playing';
            }
          } else if (res.blocked) {
            playPhaseRef.current = 'blocked';
          } else if (!isSplashSoundEnabled()) {
            playPhaseRef.current = 'disabled';
          }
        });
      }
    }

    return () => {
      if (audioWaitTimerRef.current) clearTimeout(audioWaitTimerRef.current);
      if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current);
      if (!finishedRef.current) {
        stopSplashGreetingSound();
      }
    };
  }, []);

  const handleEnterOutlet = useCallback(() => {
    if (finishedRef.current) return;
    finishedRef.current = true;

    // 1. Jika pengaturan suara Profil OFF: jangan putar audio sama sekali
    if (!isSplashSoundEnabled()) {
      playPhaseRef.current = 'disabled';
      stopSplashGreetingSound();
      beginExitTransition();
      return;
    }

    // 2. Jika suara sudah diputar atau sedang berbunyi otomatis dari pembukaan awal: jangan putar ganda
    if (playPhaseRef.current === 'playing' || playPhaseRef.current === 'played') {
      beginExitTransition();
      return;
    }

    // 3. Jika autoplay diblokir browser/iPhone Safari (atau masih pending di Safari):
    // Putar audio sapaan tepat saat tombol "Masuk Outlet" ditekan (user gesture valid),
    // tunggu hingga selesai (maks 2.3 detik pengaman), lalu arahkan ke halaman outlet.
    let exited = false;
    const exitOnce = () => {
      if (exited) return;
      exited = true;
      playPhaseRef.current = 'played';
      beginExitTransition();
    };

    playPhaseRef.current = 'playing';
    audioWaitTimerRef.current = setTimeout(exitOnce, 2300);

    playSplashGreetingSound({
      onEnded: exitOnce,
      onError: exitOnce,
    }).then((res) => {
      if (!res.played) {
        exitOnce();
      }
    });
  }, [beginExitTransition]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Pembuka Aplikasi Rekapan Teh Kota"
      className={`fixed inset-0 z-[100] flex flex-col justify-between overflow-y-auto bg-gradient-to-b from-[#064e3b] via-[#047857] to-[#022c22] text-white select-none transition-all duration-300 ease-out ${
        isLeaving ? 'opacity-0 scale-[1.02] pointer-events-none' : 'opacity-100 scale-100'
      }`}
    >
      {/* Keyframes purely using compositor transforms/opacity */}
      <style>{`
        @keyframes tehkota-cup-bob {
          0%, 100% { transform: translateY(0px) rotate(-1.5deg); }
          50% { transform: translateY(-9px) rotate(1.5deg); }
        }
        @keyframes tehkota-leaf-sway {
          0%, 100% { transform: rotate(-6deg); }
          50% { transform: rotate(8deg); }
        }
        @keyframes tehkota-ice-float {
          0%, 100% { transform: translateY(0px); }
          50% { transform: translateY(-3px); }
        }
        @keyframes tehkota-eye-blink {
          0%, 44%, 48%, 100% { transform: scaleY(1); }
          46% { transform: scaleY(0.15); }
        }
        @keyframes tehkota-progress {
          0% { transform: scaleX(0.08); }
          100% { transform: scaleX(1); }
        }
        @media (prefers-reduced-motion: reduce) {
          .tk-anim-cup, .tk-anim-leaf, .tk-anim-ice, .tk-anim-eye {
            animation: none !important;
          }
        }
      `}</style>

      {/* Top breathing spacer */}
      <div className="shrink-0 h-6 sm:h-10" aria-hidden="true" />

      {/* Center Mascot + Brand Wordmark + Primary Action */}
      <div className="relative z-10 flex-1 flex flex-col items-center justify-center px-6 py-4 text-center">
        {/* Soft ambient brand glow */}
        <div
          aria-hidden="true"
          className="absolute w-72 h-72 rounded-full bg-amber-300/12 blur-3xl pointer-events-none"
        />

        {/* Animated Cute Teh Kota Cup Mascot with Official Emblem */}
        <div
          className="relative w-36 h-40 sm:w-48 sm:h-52 flex items-center justify-center tk-anim-cup"
          style={{ animation: 'tehkota-cup-bob 2.2s ease-in-out infinite' }}
        >
          <svg
            viewBox="0 0 200 220"
            className="w-full h-full drop-shadow-[0_18px_28px_rgba(0,0,0,0.35)]"
            aria-hidden="true"
          >
            {/* Swaying tea leaves + straw */}
            <g
              className="tk-anim-leaf"
              style={{ transformOrigin: '100px 54px', animation: 'tehkota-leaf-sway 2.4s ease-in-out infinite' }}
            >
              {/* Golden Straw */}
              <path
                d="M122 14 L108 58"
                stroke="#fbbf24"
                strokeWidth="10"
                strokeLinecap="round"
              />
              <path
                d="M122 14 L138 10"
                stroke="#fbbf24"
                strokeWidth="10"
                strokeLinecap="round"
              />
              {/* Fresh Tea Leaves */}
              <path
                d="M84 44 C64 38, 56 20, 72 16 C86 14, 92 28, 84 44 Z"
                fill="#4ade80"
                stroke="#064e3b"
                strokeWidth="3"
              />
              <path
                d="M90 46 C84 26, 98 14, 108 24 C114 32, 102 44, 90 46 Z"
                fill="#22c55e"
                stroke="#064e3b"
                strokeWidth="3"
              />
            </g>

            {/* Cup Lid */}
            <rect
              x="42"
              y="50"
              width="116"
              height="16"
              rx="8"
              fill="#ecfdf5"
              stroke="#022c22"
              strokeWidth="4"
            />
            <rect
              x="36"
              y="58"
              width="128"
              height="11"
              rx="5.5"
              fill="#a7f3d0"
              stroke="#022c22"
              strokeWidth="3.5"
            />

            {/* Cup Body */}
            <path
              d="M46 69 L154 69 L140 192 C139 200, 132 206, 124 206 L76 206 C68 206, 61 200, 60 192 Z"
              fill="#ffffff"
              stroke="#022c22"
              strokeWidth="4.5"
              strokeLinejoin="round"
            />

            {/* Rich Tea Liquid Fill */}
            <path
              d="M52 94 C72 86, 126 102, 148 92 L137 190 C136 196, 131 200, 124 200 L76 200 C69 200, 64 196, 63 190 Z"
              fill="#10b981"
            />
            <path
              d="M54 114 C80 106, 124 122, 146 112 L137 190 C136 196, 131 200, 124 200 L76 200 C69 200, 64 196, 63 190 Z"
              fill="#059669"
            />

            {/* Bobbing Ice Cubes */}
            <g className="tk-anim-ice" style={{ animation: 'tehkota-ice-float 1.8s ease-in-out infinite' }}>
              <rect
                x="62"
                y="84"
                width="20"
                height="18"
                rx="4"
                transform="rotate(-12 72 93)"
                fill="#ecfdf5"
                fillOpacity="0.85"
                stroke="#047857"
                strokeWidth="2"
              />
              <rect
                x="114"
                y="86"
                width="19"
                height="17"
                rx="4"
                transform="rotate(14 123 94)"
                fill="#ecfdf5"
                fillOpacity="0.85"
                stroke="#047857"
                strokeWidth="2"
              />
            </g>

            {/* Cute Mascot Face */}
            <g>
              {/* Blinking Eyes */}
              <ellipse
                cx="81"
                cy="132"
                rx="5.5"
                ry="6.5"
                fill="#022c22"
                className="tk-anim-eye"
                style={{ transformOrigin: '81px 132px', animation: 'tehkota-eye-blink 2.4s ease-in-out infinite' }}
              />
              <circle cx="83" cy="129.5" r="2" fill="#ffffff" />

              <ellipse
                cx="119"
                cy="132"
                rx="5.5"
                ry="6.5"
                fill="#022c22"
                className="tk-anim-eye"
                style={{ transformOrigin: '119px 132px', animation: 'tehkota-eye-blink 2.4s ease-in-out infinite' }}
              />
              <circle cx="121" cy="129.5" r="2" fill="#ffffff" />

              {/* Rosy Cheeks */}
              <ellipse cx="69" cy="142" rx="6.5" ry="3.5" fill="#fbbf24" fillOpacity="0.7" />
              <ellipse cx="131" cy="142" rx="6.5" ry="3.5" fill="#fbbf24" fillOpacity="0.7" />

              {/* Happy Smile */}
              <path
                d="M90 140 Q100 151 110 140"
                fill="none"
                stroke="#022c22"
                strokeWidth="3.8"
                strokeLinecap="round"
              />
            </g>

            {/* Cute Waving Little Hands */}
            <path
              d="M46 132 Q31 122 33 109"
              fill="none"
              stroke="#ecfdf5"
              strokeWidth="6"
              strokeLinecap="round"
            />
            <path
              d="M154 132 Q169 122 167 109"
              fill="none"
              stroke="#ecfdf5"
              strokeWidth="6"
              strokeLinecap="round"
            />
          </svg>

          {/* Official Teh Kota Logo Badge on Cup */}
          <div className="absolute bottom-3 sm:bottom-4 w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-white p-0.5 shadow-lg border-2 border-amber-300 overflow-hidden flex items-center justify-center">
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

        {/* Brand Typography */}
        <h1 className="font-display text-4xl sm:text-5xl font-bold tracking-wide text-white mt-2">
          TEH KOTA
        </h1>
        <p className="text-sm sm:text-base font-medium text-emerald-100 mt-1.5 tracking-wide">
          Sistem Operasional Terpusat
        </p>

        {/* Primary Action Button: Masuk Outlet */}
        <button
          type="button"
          onClick={handleEnterOutlet}
          disabled={isLeaving}
          className="mt-6 min-h-[48px] px-7 py-3.5 rounded-2xl bg-amber-400 hover:bg-amber-300 active:bg-amber-500 text-emerald-950 font-extrabold text-sm sm:text-base tracking-wide shadow-[0_12px_28px_rgba(251,191,36,0.32)] border-2 border-amber-200/80 inline-flex items-center justify-center gap-2.5 transition-all duration-200 active:scale-[0.97] disabled:opacity-70 cursor-pointer"
        >
          <Store className="w-4 h-4 sm:w-5 sm:h-5 text-emerald-950 shrink-0" />
          <span>Masuk Outlet</span>
          <ArrowRight className="w-4 h-4 sm:w-5 sm:h-5 text-emerald-950 shrink-0" />
        </button>
      </div>

      {/* Bottom Smooth Loading Indicator (never overlaps Masuk Outlet button) */}
      <div className="relative z-10 shrink-0 px-6 pb-6 sm:pb-8 pt-3 max-w-xs w-full mx-auto space-y-2">
        <div className="h-1.5 w-full bg-emerald-950/60 rounded-full overflow-hidden">
          <div
            className="h-full w-full bg-amber-400 rounded-full origin-left"
            style={{
              animation: `tehkota-progress ${Math.max(1200, durationMs)}ms cubic-bezier(0.22, 1, 0.36, 1) forwards`,
            }}
          />
        </div>
        <p className="text-[11px] text-center text-emerald-200/85 font-medium">
          Menyiapkan data cabang &amp; sinkronisasi...
        </p>
      </div>
    </div>
  );
};
