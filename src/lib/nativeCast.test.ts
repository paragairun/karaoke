import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addCastErrorListener, addCastSessionListener, openCastPicker } from './nativeCast';

const mocks = vi.hoisted(() => ({
  plugin: { openCastPicker: vi.fn(), addListener: vi.fn() },
}));
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => mocks.plugin,
}));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.plugin.openCastPicker.mockResolvedValue({ opened: 'google-cast-picker' });
  mocks.plugin.addListener.mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) });
});

describe('openCastPicker', () => {
  it('opens the native chooser with the prepared backing track and metadata', async () => {
    await openCastPicker('https://karaokeparty.in/audio/backing-track.mp3', 'Example Song', 'Example Artist');
    expect(mocks.plugin.openCastPicker).toHaveBeenCalledWith({
      mediaUrl: 'https://karaokeparty.in/audio/backing-track.mp3',
      title: 'Example Song',
      artist: 'Example Artist',
    });
  });
  it('rejects a missing or non-HTTPS backing track before calling native code', async () => {
    await expect(openCastPicker('http://example.com/song.mp3', 'Song', 'Artist')).rejects.toThrow('HTTPS');
    expect(mocks.plugin.openCastPicker).not.toHaveBeenCalled();
  });
});
describe('Cast event listeners', () => {
  it('subscribes to cast-session-started', async () => {
    const listener = vi.fn();
    const handle = await addCastSessionListener(listener);
    expect(handle).not.toBeNull();
    expect(mocks.plugin.addListener).toHaveBeenCalledWith('castSessionStarted', listener);
  });
  it('subscribes to cast-error', async () => {
    const listener = vi.fn();
    const handle = await addCastErrorListener(listener);
    expect(handle).not.toBeNull();
    expect(mocks.plugin.addListener).toHaveBeenCalledWith('castError', listener);
  });
});
