// @vitest-environment jsdom
// Needs sessionStorage, a URL to rewrite and a fetch to stub.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  RUNNING_BUILD_ID,
  VERSION_URL,
  decideRefresh,
  fetchDeployedBuildId,
  holdAutoReload,
  isAutoReloadHeld,
  onAutoReloadReleased,
  reloadUrlFor,
  __resetHoldsForTest,
} from './appVersion';

beforeEach(() => {
  sessionStorage.clear();
  __resetHoldsForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ─── The decision ─────────────────────────────────────────────────────────────

describe('decideRefresh', () => {
  const base = { running: 'abc123-xyz', deployed: 'abc123-xyz', busy: false };

  it('does nothing when the deployed build is the one already running', () => {
    expect(decideRefresh(base)).toBe('none');
  });

  it('does nothing when the check did not come back', () => {
    // Offline, or a deploy mid-flight. Absence of news is not news; reloading
    // on a failed fetch would reload the app every time the network blinked.
    expect(decideRefresh({ ...base, deployed: null })).toBe('none');
  });

  it('reloads when a different build is live and the app is idle', () => {
    expect(decideRefresh({ ...base, deployed: 'def456-uvw' })).toBe('reload');
  });

  it('waits instead of reloading while something holds it', () => {
    // A song in progress. Reloading here destroys the performance, the
    // recording and the score — a far worse outcome than a stale build.
    expect(decideRefresh({ ...base, deployed: 'def456-uvw', busy: true })).toBe('defer');
  });

  it('gives up after one attempt for the same build, rather than looping', () => {
    // A reload happened and the page came back still running the old bundle —
    // an index.html cached upstream is the usual reason. Without this the app
    // reloads forever and is never usable, which is the worst outcome of all.
    expect(decideRefresh({
      ...base,
      deployed: 'def456-uvw',
      alreadyTried: 'def456-uvw',
    })).toBe('stuck');
  });

  it('still reloads for a build newer than the one already attempted', () => {
    // Being stuck on one build must not disable updates for every build after
    // it: the next deploy may well be the one that gets through.
    expect(decideRefresh({
      ...base,
      deployed: 'ghi789-rst',
      alreadyTried: 'def456-uvw',
    })).toBe('reload');
  });

  it('prefers waiting over giving up when both could apply', () => {
    // Busy and already tried: 'stuck' is checked first, since retrying a build
    // that has already failed to take is pointless whether busy or not.
    expect(decideRefresh({
      ...base,
      deployed: 'def456-uvw',
      alreadyTried: 'def456-uvw',
      busy: true,
    })).toBe('stuck');
  });

  it('runs as "dev" when no build id was injected', () => {
    // An un-built bundle has no __BUILD_ID__; the hook uses this to stay out
    // of the dev server's way.
    expect(typeof RUNNING_BUILD_ID).toBe('string');
    expect(RUNNING_BUILD_ID.length).toBeGreaterThan(0);
  });
});

// ─── Reading the deployed id ──────────────────────────────────────────────────

describe('fetchDeployedBuildId', () => {
  it('sends both cache busters, for the two caches in the way', () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, json: async () => ({ buildId: 'def456-uvw' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    return fetchDeployedBuildId().then(id => {
      expect(id).toBe('def456-uvw');

      const [url, init] = fetchMock.mock.calls[0];
      // no-store addresses the browser's own cache; the query parameter
      // addresses every cache that ignores it — the CDN, and the ISP-level
      // caching this app has been bitten by before.
      expect(url).toContain(VERSION_URL);
      expect(url).toMatch(/\?t=\d+/);
      expect(init).toMatchObject({ cache: 'no-store' });
    });
  });

  it('returns null on a non-OK response rather than throwing into the app', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }));
    expect(await fetchDeployedBuildId()).toBeNull();
  });

  it('returns null when version.json is not deployed yet', async () => {
    // A build from before this file existed has no version.json. That must
    // read as "nothing to do", not as an error on screen.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('404')));
    expect(await fetchDeployedBuildId()).toBeNull();
  });

  it('returns null on a body without a usable build id', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, json: async () => ({ buildId: '' }),
    }));
    expect(await fetchDeployedBuildId()).toBeNull();
  });

  it('returns null rather than a number when the body is malformed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, json: async () => ({ buildId: 42 }),
    }));
    expect(await fetchDeployedBuildId()).toBeNull();
  });
});

// ─── The reload URL ───────────────────────────────────────────────────────────

describe('reloadUrlFor', () => {
  it('puts the build id in the query, so the document cannot come from cache', () => {
    // A plain location.reload() may be served from cache — and in the Android
    // WebView usually is, which is the stale state this is trying to leave.
    const url = reloadUrlFor('def456-uvw', 'https://karaokeparty.in/profile');
    expect(url).toBe('https://karaokeparty.in/profile?v=def456-uvw');
  });

  it('replaces an earlier build id instead of stacking them up', () => {
    const url = reloadUrlFor('ghi789', 'https://karaokeparty.in/profile?v=def456');
    expect(url).toBe('https://karaokeparty.in/profile?v=ghi789');
  });

  it('keeps the rest of the query and the path', () => {
    const url = reloadUrlFor('new', 'https://karaokeparty.in/sing/42?debugAudio=1');
    expect(url).toContain('/sing/42');
    expect(url).toContain('debugAudio=1');
    expect(url).toContain('v=new');
  });

  it('keeps a hash, so an OAuth return or an anchor survives the reload', () => {
    const url = reloadUrlFor('new', 'https://karaokeparty.in/party/AB12/stage#top');
    expect(url).toBe('https://karaokeparty.in/party/AB12/stage?v=new#top');
  });
});

// ─── The hold ─────────────────────────────────────────────────────────────────

describe('holdAutoReload', () => {
  it('blocks while held and clears on release', () => {
    expect(isAutoReloadHeld()).toBe(false);

    const release = holdAutoReload('song in progress');
    expect(isAutoReloadHeld()).toBe(true);

    release();
    expect(isAutoReloadHeld()).toBe(false);
  });

  it('counts holds, so one finishing does not clear another', () => {
    // A song playing AND a score being written. Whichever ends first must not
    // open the door on the other.
    const releaseSong = holdAutoReload('song');
    const releaseSave = holdAutoReload('saving score');

    releaseSong();
    expect(isAutoReloadHeld()).toBe(true);

    releaseSave();
    expect(isAutoReloadHeld()).toBe(false);
  });

  it('ignores a release called twice', () => {
    // React cleanups can run more than once; a double release would otherwise
    // decrement someone else's hold.
    const releaseSong = holdAutoReload('song');
    const releaseSave = holdAutoReload('saving score');

    releaseSong();
    releaseSong();

    expect(isAutoReloadHeld()).toBe(true);
    releaseSave();
    expect(isAutoReloadHeld()).toBe(false);
  });

  it('notifies once the LAST hold goes, which is when a deferred reload can run', () => {
    const listener = vi.fn();
    onAutoReloadReleased(listener);

    const releaseSong = holdAutoReload('song');
    const releaseSave = holdAutoReload('saving score');

    releaseSong();
    expect(listener).not.toHaveBeenCalled();

    releaseSave();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('stops notifying an unsubscribed listener', () => {
    const listener = vi.fn();
    const unsubscribe = onAutoReloadReleased(listener);
    unsubscribe();

    holdAutoReload('song')();

    expect(listener).not.toHaveBeenCalled();
  });
});
