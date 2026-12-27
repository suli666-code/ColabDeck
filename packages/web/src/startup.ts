import { isLightTheme, type ThemeId } from '@colab-deck/shared';

/** Start only the chosen film, in parallel with the initial workspace requests. */
export function finishStartupWhenReady(ready: Promise<unknown>, theme: ThemeId) {
  const splash = document.getElementById('startup');
  if (!splash) return;

  const reveal = () => {
    document.getElementById('root')?.removeAttribute('inert');
    splash.remove();
  };
  const video = splash.querySelector('video');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (!video || !splash.animate || document.hidden || reducedMotion.matches) {
    reveal();
    return;
  }

  const controller = new AbortController();
  const { signal } = controller;
  const cleanup = () => {
    controller.abort();
    window.clearTimeout(loadTimer);
    window.clearTimeout(deadline);
    video.pause();
  };

  const finish = () => {
    if (signal.aborted) return;
    cleanup();
    const duration = 260;
    splash.animate(
      [{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(1.045)' }],
      { duration, easing: 'ease-in-out', fill: 'forwards' },
    );
    // The animation timeline may stop while Electron is hidden in the tray.
    window.setTimeout(reveal, duration);
  };

  // Skip a slow download. Bound the wait separately if playback or hydration stalls.
  const loadTimer = window.setTimeout(finish, 900);
  const deadline = window.setTimeout(finish, 3100);
  splash.addEventListener('click', finish, { signal });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') finish();
  }, { signal });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) finish();
  }, { signal });
  reducedMotion.addEventListener('change', finish, { signal });
  video.addEventListener('error', finish, { signal });
  const ended = new Promise<void>((resolve) => {
    video.addEventListener('ended', () => resolve(), { signal });
  });
  void Promise.allSettled([ready, ended]).then(finish);

  video.src = isLightTheme(theme)
    ? new URL('./assets/startup-light.mp4', import.meta.url).href
    : new URL('./assets/startup-dark.mp4', import.meta.url).href;
  void video.play().then(() => window.clearTimeout(loadTimer), finish);
  return cleanup;
}
