// Native apps (Capacitor + the FeelHaptics plugin in native/plugins/feel-haptics).
// iOS: iPhones have no navigator.vibrate; Core Haptics plays the score with real intensity.
// Android: the browser stops vibrating when the screen locks; the plugin plays the score from a
// foreground service instead, with real motor strength. On both:
//  - songs: the whole score is handed to the plugin once and played from the song position;
//  - everything else (Test vibration, Live mode) goes through a navigator.vibrate stand-in.
// In a browser this module does nothing.

const cap = typeof window !== 'undefined' ? window.Capacitor : undefined;
const platform = cap?.isNativePlatform?.() ? cap.getPlatform?.() : 'web';
export const isIOSApp = platform === 'ios';
export const isAndroidApp = platform === 'android';
export const isNativeApp = isIOSApp || isAndroidApp;

const call = (method, options = {}) =>
  cap.nativePromise('FeelHaptics', method, options).catch((err) => console.warn('FeelHaptics', method, err));

/** Score player in the native apps, or null. Layers: { kick: [{t, ms, i}], ... }, gain 0–1. */
export const nativeHaptics = isNativeApp
  ? {
      setScore: (layers, gain) => call('setScore', { json: JSON.stringify({ layers, gain }) }),
      play: (at) => call('play', { at }),
      stop: () => call('stop'),
      playNow: (layers, gain) => call('playNow', { json: JSON.stringify({ layers, gain }) }),
      stopNow: () => call('stopNow'),
      keepAwake: (on) => call('keepAwake', { on }),
    }
  : null;

const PWM_ON_MAX = 40;   // shorter "on" parts with short gaps are Android PWM (faked intensity)…
const PWM_GAP_MAX = 60;  // …so they merge into one event at their duty cycle

/**
 * navigator.vibrate pattern ([on, off, on, ...] ms, or one number) → haptic events {t, ms, i}.
 * Real pulses stay separate; PWM trains become one event whose intensity is the share of "on" time.
 */
export function patternToEvents(pattern) {
  const p = typeof pattern === 'number' ? [pattern] : [...pattern];
  const events = [];
  let t = 0;
  let run = null; // current PWM run: {t, on, end}
  const flush = () => {
    if (run) events.push({ t: run.t / 1000, ms: run.end - run.t, i: Math.max(0.15, run.on / (run.end - run.t)) });
    run = null;
  };
  for (let k = 0; k < p.length; k += 2) {
    const on = Math.max(0, p[k] || 0);
    const off = Math.max(0, p[k + 1] || 0);
    if (on > 0 && on <= PWM_ON_MAX && off <= PWM_GAP_MAX && (off > 0 || run)) {
      if (!run) run = { t, on: 0, end: t };
      run.on += on;
      run.end = t + on + off;
    } else {
      flush();
      if (on > 0) events.push({ t: t / 1000, ms: on, i: 1 });
    }
    t += on + off;
  }
  flush();
  return events;
}

if (isNativeApp) {
  document.documentElement.classList.add('native-app');
  // Replaces the web view's own vibrate (none on iOS, a no-op in Android's web view).
  Object.defineProperty(navigator, 'vibrate', {
    configurable: true,
    value: (pattern) => {
      const events = patternToEvents(pattern || 0);
      if (events.length) nativeHaptics.playNow({ vibrate: events }, 1);
      else nativeHaptics.stopNow();
      return true;
    },
  });
}
