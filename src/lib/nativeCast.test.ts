import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addCastErrorListener, addCastSessionListener, hideNativeCastButton, updateNativeCastButton } from './nativeCast';
const mocks = vi.hoisted(() => ({ plugin: { updateCastButton: vi.fn(), hideCastButton: vi.fn(), addListener: vi.fn() } }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true }, registerPlugin: () => mocks.plugin }));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.plugin.updateCastButton.mockResolvedValue({ visible: true, enabled: true });
  mocks.plugin.hideCastButton.mockResolvedValue(undefined);
  mocks.plugin.addListener.mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) });
});
describe('native Cast button', () => {
  it('positions the native control and passes the backing-track metadata', async () => {
    const bounds = { x: 280, y: 12, width: 40, height: 40 };
    await updateNativeCastButton(bounds, 'https://karaokeparty.in/audio/backing-track.mp3', 'Example Song', 'Example Artist');
    expect(mocks.plugin.updateCastButton).toHaveBeenCalledWith({ bounds, mediaUrl: 'https://karaokeparty.in/audio/backing-track.mp3', title: 'Example Song', artist: 'Example Artist' });
  });
  it('does not pass a non-HTTPS URL to the native SDK', async () => {
    await updateNativeCastButton({ x: 0, y: 0, width: 40, height: 40 }, 'http://example.com/song.mp3', 'Song', 'Artist');
    expect(mocks.plugin.updateCastButton).toHaveBeenCalledWith(expect.objectContaining({ mediaUrl: null }));
  });
  it('hides the native control when leaving Sing', async () => {
    await hideNativeCastButton();
    expect(mocks.plugin.hideCastButton).toHaveBeenCalledOnce();
  });
  it('keeps native overlay updates ordered across effect cleanup and re-setup', async () => {
    const bounds = { x: 280, y: 12, width: 40, height: 40 };
    await Promise.all([
      updateNativeCastButton(bounds, null, 'Loading', ''),
      hideNativeCastButton(),
      updateNativeCastButton(bounds, 'https://karaokeparty.in/audio/track.mp3', 'Song', 'Artist'),
    ]);
    expect(mocks.plugin.updateCastButton.mock.invocationCallOrder[0]).toBeLessThan(mocks.plugin.hideCastButton.mock.invocationCallOrder[0]);
    expect(mocks.plugin.hideCastButton.mock.invocationCallOrder[0]).toBeLessThan(mocks.plugin.updateCastButton.mock.invocationCallOrder[1]);
  });
});
describe('Cast event listeners', () => {
  it('subscribes to cast-session-started', async () => {
    const listener = vi.fn(); const handle = await addCastSessionListener(listener);
    expect(handle).not.toBeNull(); expect(mocks.plugin.addListener).toHaveBeenCalledWith('castSessionStarted', listener);
  });
  it('subscribes to cast-error', async () => {
    const listener = vi.fn(); const handle = await addCastErrorListener(listener);
    expect(handle).not.toBeNull(); expect(mocks.plugin.addListener).toHaveBeenCalledWith('castError', listener);
  });
});
