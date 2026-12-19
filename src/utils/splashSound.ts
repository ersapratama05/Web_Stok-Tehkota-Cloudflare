const SPLASH_SOUND_STORAGE_KEY = 'tehkota_splash_sound_enabled';
export const SPLASH_GREETING_AUDIO_URL = '/audio/tehkota_greeting.mp3';

export interface PlaySplashSoundResult {
  played: boolean;
  blocked: boolean;
}

let activeAudio: HTMLAudioElement | null = null;
let activePlayEpoch = 0;

export function isSplashSoundEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    const raw = localStorage.getItem(SPLASH_SOUND_STORAGE_KEY);
    if (raw === null) return true; // ON by default
    return raw === 'true';
  } catch {
    return true;
  }
}

export function setSplashSoundEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(SPLASH_SOUND_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
}

function getAudioConstructor(): (new (src?: string) => HTMLAudioElement) | null {
  if (typeof globalThis !== 'undefined' && typeof (globalThis as { Audio?: unknown }).Audio === 'function') {
    return (globalThis as unknown as { Audio: new (src?: string) => HTMLAudioElement }).Audio;
  }
  if (typeof window !== 'undefined' && typeof window.Audio === 'function') {
    return window.Audio;
  }
  return null;
}

function isAutoplayBlockedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return true;
  const name = String((err as { name?: unknown }).name || '');
  if (name === 'AbortError') return false;
  if (name === 'NotAllowedError') return true;
  const message = String((err as { message?: unknown }).message || '').toLowerCase();
  if (message.includes('abort')) return false;
  return (
    message.includes('notallowed') ||
    message.includes('autoplay') ||
    message.includes('interact') ||
    message.includes('gesture') ||
    message.includes('permission') ||
    true
  );
}

export function stopSplashGreetingSound(): void {
  activePlayEpoch++;
  if (activeAudio) {
    try {
      activeAudio.onended = null;
      activeAudio.onerror = null;
      activeAudio.pause();
      activeAudio.currentTime = 0;
    } catch {
      // ignore media teardown errors
    }
    activeAudio = null;
  }
}

/**
 * Memutar file audio lokal sapaan ramah Teh Kota ("Selamat datang!")
 * lengkap dengan efek suara pembuka & penutup yang manis secara offline dan tidak berulang.
 */
export async function playSplashGreetingSound(options?: {
  force?: boolean;
  onEnded?: () => void;
  onError?: () => void;
}): Promise<PlaySplashSoundResult> {
  if (!options?.force && !isSplashSoundEnabled()) {
    return { played: false, blocked: false };
  }

  const AudioCtor = getAudioConstructor();
  if (!AudioCtor) {
    return { played: false, blocked: false };
  }

  stopSplashGreetingSound();
  const epoch = activePlayEpoch;

  try {
    const audio = new AudioCtor(SPLASH_GREETING_AUDIO_URL);
    audio.preload = 'auto';
    audio.loop = false;
    audio.volume = 0.95;
    activeAudio = audio;

    const cleanup = (notifyEnded: boolean, notifyError: boolean) => {
      if (activeAudio === audio) {
        activeAudio = null;
      }
      audio.onended = null;
      audio.onerror = null;
      if (epoch === activePlayEpoch) {
        if (notifyEnded) options?.onEnded?.();
        if (notifyError) options?.onError?.();
      }
    };

    audio.onended = () => cleanup(true, false);
    audio.onerror = () => cleanup(false, true);

    const playPromise = audio.play();
    if (playPromise && typeof playPromise.then === 'function') {
      await playPromise;
    }

    if (epoch !== activePlayEpoch) {
      return { played: false, blocked: false };
    }

    return { played: true, blocked: false };
  } catch (err) {
    const blocked = epoch === activePlayEpoch && isAutoplayBlockedError(err);
    stopSplashGreetingSound();
    return { played: false, blocked };
  }
}
