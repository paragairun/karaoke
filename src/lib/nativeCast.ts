// Native Android Google Cast bridge. The website never loads this plugin.
interface CastEvent { connected?: boolean; message?: string; }
interface CastListenerHandle { remove(): Promise<void>; }
interface KaraokeCastPlugin {
  setMedia(options: { mediaUrl: string | null; title: string; artist: string }): Promise<void>;
  openCastDialog(): Promise<void>;
  addListener(eventName: 'castSessionStarted' | 'castError', listener: (event: CastEvent) => void): Promise<CastListenerHandle>;
}

let pluginPromise: Promise<KaraokeCastPlugin | null> | null = null;

function loadPlugin(): Promise<KaraokeCastPlugin | null> {
  if (pluginPromise) return pluginPromise;
  pluginPromise = (async () => {
    try {
      const { registerPlugin, Capacitor } = await import('@capacitor/core');
      if (!Capacitor.isNativePlatform()) return null;
      return registerPlugin<KaraokeCastPlugin>('KaraokeCast');
    } catch {
      return null;
    }
  })();
  return pluginPromise;
}

export async function setNativeCastMedia(mediaUrl: string | null, title: string, artist: string): Promise<void> {
  const p = await loadPlugin();
  if (!p) return;
  await p.setMedia({
    mediaUrl: mediaUrl?.startsWith('https://') ? mediaUrl : null,
    title,
    artist,
  });
}

export async function openNativeCastDialog(): Promise<void> {
  // Do not queue this behind media updates or listener registration. Opening
  // the device picker is a direct user action and must never wait for a
  // background setMedia call to settle.
  const p = await loadPlugin();
  if (!p) throw new Error('Google Cast is unavailable in this Android app build.');
  await p.openCastDialog();
}

export async function addCastSessionListener(listener: (event: CastEvent) => void): Promise<CastListenerHandle | null> {
  const p = await loadPlugin();
  if (!p) return null;
  try { return await p.addListener('castSessionStarted', listener); } catch { return null; }
}

export async function addCastErrorListener(listener: (event: CastEvent) => void): Promise<CastListenerHandle | null> {
  const p = await loadPlugin();
  if (!p) return null;
  try { return await p.addListener('castError', listener); } catch { return null; }
}
