// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finishStartupWhenReady } from '../src/startup';

const pending = new Promise<void>(() => {});
let splash: HTMLElement;
let root: HTMLElement;
let video: HTMLVideoElement;
let release: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="startup"><video muted></video></div><div id="root" inert></div>';
  splash = document.getElementById('startup')!;
  root = document.getElementById('root')!;
  video = splash.querySelector('video')!;
  Object.assign(splash, { animate: vi.fn() });
  vi.spyOn(video, 'play').mockResolvedValue();
  vi.spyOn(video, 'pause').mockImplementation(() => {});
});

afterEach(() => {
  release?.();
  release = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function expectWorkbench() {
  expect(splash.isConnected).toBe(false);
  expect(root.hasAttribute('inert')).toBe(false);
}

describe('startup film', () => {
  it.each([
    ['obsidian', 'dark'],
    ['rose-dawn', 'light'],
  ] as const)('plays the selected film for %s even if the initial fetch fails', async (theme, clip) => {
    release = finishStartupWhenReady(Promise.reject(new Error('offline')), theme);
    expect(video.src).toContain(`startup-${clip}.mp4`);
    await vi.advanceTimersByTimeAsync(2400);
    expect(splash.animate).not.toHaveBeenCalled();
    video.dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(300);
    expectWorkbench();
  });

  it('waits briefly for data and releases the last frame if the fetch stalls', async () => {
    release = finishStartupWhenReady(pending, 'dark');
    await vi.advanceTimersByTimeAsync(2500);
    video.dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(300);
    expect(root.hasAttribute('inert')).toBe(true);
    await vi.advanceTimersByTimeAsync(650);
    expectWorkbench();
  });

  it('does not hold the workspace for a slow video download', async () => {
    vi.mocked(video.play).mockReturnValue(pending);
    release = finishStartupWhenReady(pending, 'dark');
    await vi.advanceTimersByTimeAsync(1200);
    expectWorkbench();
  });

  it.each(['error', 'blocked'])('skips a film that cannot play (%s)', async (reason) => {
    if (reason === 'blocked') vi.mocked(video.play).mockRejectedValue(new Error('blocked'));
    release = finishStartupWhenReady(pending, 'dark');
    if (reason === 'error') video.dispatchEvent(new Event('error'));
    await vi.advanceTimersByTimeAsync(300);
    expectWorkbench();
  });

  it('ignores a stale effect and handles repeated skips only once', async () => {
    const cleanup = finishStartupWhenReady(Promise.resolve(), 'dark');
    cleanup?.();
    release = finishStartupWhenReady(pending, 'dark');
    video.dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(300);
    expect(splash.animate).not.toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    splash.click();
    await vi.advanceTimersByTimeAsync(300);
    expect(splash.animate).toHaveBeenCalledTimes(1);
    expectWorkbench();
  });

  it('avoids loading any film when reduced motion is requested', () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
    release = finishStartupWhenReady(pending, 'dark');
    expect(video.hasAttribute('src')).toBe(false);
    expect(video.play).not.toHaveBeenCalled();
    expectWorkbench();
  });
});
