import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addCastErrorListener, addCastSessionListener, openCastPicker } from './nativeCast';

const mocks = vi.hoisted(() => ({
  plugin: {
    openCastPicker: vi.fn(),
    addListener: vi.fn(),
  },
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => mocks.plugin,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.plugin.openCastPicker.mockResolvedValue({ opened: 'google-cast' });
  mocks.plugin.addListener.mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) });
});

describe('openCastPicker', () => {
  it('opens the Google Cast chooser with the backing track metadata', async () => {
    const result = await openCastPicker(
      'https://karaokeparty.in/audio/backing-track.mp3',
      'Example Song',
      'Example Artist',
    );

    expect(result).toBe(true);
    expect(mocks.plugin.openCastPicker).toHaveBeenCalledWith({
      mediaUrl: 'https://karaokeparty.in/audio/backing-track.mp3',
      title: 'Example Song',
      artist: 'Example Artist',
    });
  });

  it('rejects non-HTTPS media URLs without opening the chooser', async () => {
    const result = await openCastPicker('http://example.com/song.mp3', 'Song', 'Artist');

    expect(result).toBe(false);
    expect(mocks.plugin.openCastPicker).not.toHaveBeenCalled();
  });

  it('returns false when the native plugin cannot open the chooser', async () => {
    mocks.plugin.openCastPicker.mockRejectedValueOnce(new Error('Cast unavailable'));

    const result = await openCastPicker(
      'https://karaokeparty.in/audio/backing-track.mp3',
      'Example Song',
      'Example Artist',
    );

    expect(result).toBe(false);
  });
});

describe('Cast event listeners', () => {
  it('subscribes to the cast-session-started event', async () => {
    const listener = vi.fn();

    const handle = await addCastSessionListener(listener);

    expect(handle).not.toBeNull();
    expect(mocks.plugin.addListener).toHaveBeenCalledWith('castSessionStarted', listener);
  });

  it('subscribes to the cast-error event', async () => {
    const listener = vi.fn();

    const handle = await addCastErrorListener(listener);

    expect(handle).not.toBeNull();
    expect(mocks.plugin.addListener).toHaveBeenCalledWith('castError', listener);
  });
});
