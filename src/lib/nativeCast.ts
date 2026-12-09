// Native Google Cast bridge. The website remains independent of the Android plugin.
interface CastEvent { connected?: boolean; message?: string; }
interface CastListenerHandle { remove(): Promise<void>; }
interface CastButtonBounds { x: number; y: number; width: number; height: number; }
interface KaraokeCastPlugin {
  updateCastButton(options: { bounds: CastButtonBounds; mediaUrl: string | null; title: string; artist: string }): Promise<{ visible: boolean; enabled: boolean }>;
  hideCastButton(): Promise<void>;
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
  } catch { return null; }
}

// Native calls must retain invocation order. Sing updates the native overlay
// when its track metadata changes and hides it during effect cleanup. Without
// serialization, an older asynchronous hide can finish after the newer show
// and leave the Cast icon missing until another layout event occurs.
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = operationQueue.then(operation, operation);
  operationQueue = result.then(() => undefined, () => undefined);
  return result;
}

export async function updateNativeCastButton(bounds: CastButtonBounds, mediaUrl: string | null, title: string, artist: string): Promise<void> {
  await enqueue(async () => {
    const p = await loadPlugin();
    if (!p) return;
    await p.updateCastButton({ bounds, mediaUrl: mediaUrl?.startsWith('https://') ? mediaUrl : null, title, artist });
  });
}
export async function hideNativeCastButton(): Promise<void> {
  await enqueue(async () => {
    const p = await loadPlugin();
    if (p) await p.hideCastButton();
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
