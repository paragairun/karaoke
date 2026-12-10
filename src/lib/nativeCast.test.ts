import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addCastErrorListener, addCastSessionListener, openNativeCastDialog, setNativeCastMedia } from './nativeCast';

const mocks = vi.hoisted(() => ({
  plugin: {
    setMedia: vi.fn(),
    openCastDialog: vi.fn(),
    addListener: vi.fn(),
  },
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => mocks.plugin,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.plugin.setMedia.mockResolvedValue(undefined);
  mocks.plugin.openCastDialog.mockResolvedValue(undefined);
  mocks.plugin.addListener.mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) });
});

describe('native Cast bridge', () => {
  it('passes the selected instrumental and track metadata to Android', async () => {
    await setNativeCastMedia(
      'https://karaokeparty.in/audio/backing-track.mp3',
      'Example Song',
      'Example Artist',
    );

    expect(mocks.plugin.setMedia).toHaveBeenCalledWith({
      mediaUrl: 'https://karaokeparty.in/audio/backing-track.mp3',
      title: 'Example Song',
      artist: 'Example Artist',
    });
  });

  it('does not pass a non-HTTPS media URL to Android', async () => {
    await setNativeCastMedia('http://example.com/song.mp3', 'Song', 'Artist');
    expect(mocks.plugin.setMedia).toHaveBeenCalledWith({
      mediaUrl: null,
      title: 'Song',
      artist: 'Artist',
    });
  });

  it('opens the native Cast chooser independently of media readiness', async () => {
    await openNativeCastDialog();
    expect(mocks.plugin.openCastDialog).toHaveBeenCalledOnce();
  });

  it('subscribes to Cast session-started events', async () => {
    const listener = vi.fn();
    const handle = await addCastSessionListener(listener);
    expect(handle).not.toBeNull();
    expect(mocks.plugin.addListener).toHaveBeenCalledWith('castSessionStarted', listener);
  });

  it('subscribes to Cast error events', async () => {
    const listener = vi.fn();
    const handle = await addCastErrorListener(listener);
    expect(handle).not.toBeNull();
    expect(mocks.plugin.addListener).toHaveBeenCalledWith('castError', listener);
  });
});
