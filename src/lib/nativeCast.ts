// Native Google Cast bridge. The web page owns the visible Cast control.
interface CastEvent { connected?: boolean; message?: string; }
interface CastListenerHandle { remove(): Promise<void>; }
interface KaraokeCastPlugin {
  openCastPicker(options: { mediaUrl: string; title: string; artist: string }): Promise<{ opened: string }>;
  addListener(eventName: 'castSessionStarted' | 'castError', listener: (event: CastEvent) => void): Promise<CastListenerHandle>;
}
let plugin: KaraokeCastPlugin | null = null;
async function loadPlugin(): Promise<KaraokeCastPlugin> {
  if (plugin) return plugin;
  const { registerPlugin, Capacitor } = await import('@capacitor/core');
  if (!Capacitor.isNativePlatform()) throw new Error('Google Cast is available in the Android app only.');
  plugin = registerPlugin<KaraokeCastPlugin>('KaraokeCast');
  return plugin;
}
export async function openCastPicker(mediaUrl: string, title: string, artist: string): Promise<void> {
  if (!mediaUrl.startsWith('https://')) throw new Error('The backing-track URL is missing or is not HTTPS.');
  const p = await loadPlugin();
  await p.openCastPicker({ mediaUrl, title, artist });
}
export async function addCastSessionListener(listener: (event: CastEvent) => void): Promise<CastListenerHandle | null> {
  try { return await (await loadPlugin()).addListener('castSessionStarted', listener); } catch { return null; }
}
export async function addCastErrorListener(listener: (event: CastEvent) => void): Promise<CastListenerHandle | null> {
  try { return await (await loadPlugin()).addListener('castError', listener); } catch { return null; }
}
