import { describe, it, expect, beforeEach, vi } from 'vitest';
import { canOpenCastPicker, openCastPicker, __resetCastForTest } from './nativeCast';

let fakePlugin: Record<string, ReturnType<typeof vi.fn>>;
let isNative = true;

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => isNative },
  registerPlugin: () => fakePlugin,
}));

beforeEach(() => {
  __resetCastForTest();
  isNative = true;
  fakePlugin = {
    isAvailable: vi.fn().mockResolvedValue({ available: true }),
    openCastPicker: vi.fn().mockResolvedValue({ opened: 'android.settings.CAST_SETTINGS' }),
  };
});

describe('canOpenCastPicker', () => {
  it('is true in the app when the plugin is there', async () => {
    expect(await canOpenCastPicker()).toBe(true);
  });

  it('is false on the web, where there is no system picker to open', async () => {
    isNative = false;
    expect(await canOpenCastPicker()).toBe(false);
  });

  it('is false on an APK older than the plugin', async () => {
    // server.url means this JavaScript ships independently of the APK and is
    // usually ahead of it. A build without the native half must hide the
    // button, not show one that fails on tap.
    fakePlugin.isAvailable.mockRejectedValue(new Error('not implemented'));
    expect(await canOpenCastPicker()).toBe(false);
  });

  it('asks only once', async () => {
    await canOpenCastPicker();
    await canOpenCastPicker();
    expect(fakePlugin.isAvailable).toHaveBeenCalledTimes(1);
  });
});

describe('openCastPicker', () => {
  it('opens the picker', async () => {
    expect(await openCastPicker()).toBe(true);
    expect(fakePlugin.openCastPicker).toHaveBeenCalled();
  });

  it('reports failure rather than throwing, so the caller can say so', async () => {
    // Some devices have no casting settings at all. A button that silently
    // does nothing is worse than one that explains itself.
    fakePlugin.openCastPicker.mockRejectedValue(new Error('no such activity'));
    expect(await openCastPicker()).toBe(false);
  });

  it('does nothing on the web', async () => {
    isNative = false;
    expect(await openCastPicker()).toBe(false);
  });
});
