// Native Android Google Cast bridge. The website never loads this plugin.
interface CastEvent { connected?: boolean; message?: string; }
interface CastListenerHandle { remove(): Promise<void>; }
interface KaraokeCastPlugin {
  setMedia(options: { mediaUrl: string | null; title: string; artist: string }): Promise<void>;
  openCastDialog(): Promise<void>;
  addListener(eventName: 'castSessionStarted' | 'castError', listener: (event: CastEvent) => void): Promise<CastListenerHandle>;
}

let plugin: KaraokeCastPlugin | null = null;
let operationQueue: Promise<unknown> = Promise.resolve();

async function loadPlugin(): Promise<KaraokeCastPlugin | null> {
  if (plugin) return plugin;
  try {
    const { registerPlugin, Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return null;
    plugin = registerPlugin<KaraokeCastPlugin>('KaraokeCast');
    return plugin;
  } catch {
    return null;
  }
}

// Keep media updates, dialog requests and listener registration ordered across
// React effects and user taps. There is no native view to show/hide or position.
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = operationQueue.then(operation, operation);
  operationQueue = result.then(() => undefined, () => undefined);
  return result;
}

export async function setNativeCastMedia(mediaUrl: string | null, title: string, artist: string): Promise<void> {
  await enqueue(async () => {
    const p = await loadPlugin();
    if (!p) return;
    await p.setMedia({
      mediaUrl: mediaUrl?.startsWith('https://') ? mediaUrl : null,
      title,
      artist,
    });
  });
}

export async function openNativeCastDialog(): Promise<void> {
  await enqueue(async () => {
    const p = await loadPlugin();
    if (!p) throw new Error('Google Cast is unavailable in this Android app build. Update the app and try again.');
    await p.openCastDialog();
  });
}

export async function addCastSessionListener(listener: (event: CastEvent) => void): Promise<CastListenerHandle | null> {
  return enqueue(async () => {
    const p = await loadPlugin();
    if (!p) return null;
    try { return await p.addListener('castSessionStarted', listener); } catch { return null; }
  });
}

export async function addCastErrorListener(listener: (event: CastEvent) => void): Promise<CastListenerHandle | null> {
  return enqueue(async () => {
    const p = await loadPlugin();
    if (!p) return null;
    try { return await p.addListener('castError', listener); } catch { return null; }
  });
}
