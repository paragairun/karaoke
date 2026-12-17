// @vitest-environment jsdom
// Route-level render contract: every routed page must mount with the same
// anonymous-user state the public app supports. Network and native services
// are isolated; page components and their real UI remain under test.
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

const mocks = vi.hoisted(() => {
  const resolved = { data: [], error: null };
  const query: any = {};
  const chainMethods = [
    "select", "insert", "upsert", "update", "delete", "eq", "neq", "in",
    "order", "limit", "range", "match", "filter", "not", "or", "ilike",
    "gte", "lte", "gt", "lt", "is", "contains", "overlaps",
  ];
  for (const method of chainMethods) query[method] = vi.fn(() => query);
  query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(resolved).then(resolve);
  query.single = vi.fn(async () => ({ data: null, error: null }));
  query.maybeSingle = vi.fn(async () => ({ data: null, error: null }));

  const supabase = {
    from: vi.fn(() => query),
    rpc: vi.fn(async () => ({ data: null, error: null })),
    auth: {
      getSession: vi.fn(async () => ({ data: { session: null }, error: null })),
      getUser: vi.fn(async () => ({ data: { user: null }, error: null })),
      signOut: vi.fn(async () => ({ error: null })),
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
      signInWithOAuth: vi.fn(async () => ({ data: null, error: null })),
      signInWithPassword: vi.fn(async () => ({ data: null, error: null })),
      signUp: vi.fn(async () => ({ data: null, error: null })),
    },
    functions: { invoke: vi.fn(async () => ({ data: null, error: null })) },
    storage: { from: vi.fn(() => ({
      upload: vi.fn(async () => ({ data: null, error: null })),
      remove: vi.fn(async () => ({ data: null, error: null })),
      getPublicUrl: vi.fn(() => ({ data: { publicUrl: "https://example.test/file" } })),
    })) },
  };
  return { supabase };
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: mocks.supabase,
  SUPABASE_URL: "https://example.supabase.co",
}));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: null, session: null, loading: false, isLoading: false,
    isAuthenticated: false, signOut: vi.fn(), signIn: vi.fn(), signUp: vi.fn(),
  }),
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/hooks/useTheme", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: vi.fn(), setTheme: vi.fn() }),
  ThemeProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn(), dismiss: vi.fn(), toasts: [] }),
  toast: vi.fn(),
}));
vi.mock("@/hooks/useVocalSeparation", () => ({
  useVocalSeparation: () => ({
    separateVocals: vi.fn(async () => null), separatedAudio: null, isSeparating: false,
    error: null, progress: 0, cancelSeparation: vi.fn(), reset: vi.fn(),
  }),
  warmUpModal: vi.fn(async () => undefined),
  getInFlightSeparationStart: vi.fn(() => null),
  getModalWarmState: vi.fn(() => null),
  waitForWarmup: vi.fn(async () => undefined),
}));
vi.mock("@/hooks/useVocalsComparison", () => ({
  useVocalsComparison: () => ({
    metrics: { totalScore: 0, accuracy: 0, flow: 0, expression: 0, noiseFloorSnapshot: 0, scoredFrames: 0, volume: 0, isVoiceDetected: false, referenceActive: false, outputDelayMs: 0 },
    referenceContour: null, score: null, accuracy: null, flow: null, expression: null, isAnalyzing: false,
    startAnalysis: vi.fn(), stopAnalysis: vi.fn(), reset: vi.fn(),
  }),
}));
vi.mock("@/hooks/useBackGuard", () => ({
  useBackGuard: vi.fn(), useBeforeUnloadGuard: vi.fn(),
}));
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: vi.fn() }));
vi.mock("@/hooks/usePartyDevice", () => ({ getDeviceId: () => "test-device" }));
vi.mock("@/lib/native", () => ({
  initNativeGoogle: vi.fn(async () => undefined),
  signInWithNativeGoogle: vi.fn(async () => undefined),
  shareImageNative: vi.fn(async () => undefined),
}));
vi.mock("@/lib/nativeCast", () => ({
  setNativeCastMedia: vi.fn(async () => undefined),
  openNativeCastDialog: vi.fn(async () => undefined),
  addCastSessionListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
  addCastErrorListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
}));
vi.mock("@/lib/audioPermissions", () => ({
  setMediaSession: vi.fn(), getAudioRoutingInfo: vi.fn(() => ({})),
  requestMicrophone: vi.fn(async () => null), cleanupAudio: vi.fn(),
}));

import Auth from "../Auth";
import CreateParty from "../CreateParty";
import History from "../History";
import Index from "../Index";
import JoinParty from "../JoinParty";
import Leaderboard from "../Leaderboard";
import NotFound from "../NotFound";
import PartyQueue from "../PartyQueue";
import PartyStage from "../PartyStage";
import PrivacyPolicy from "../PrivacyPolicy";
import Profile from "../Profile";
import Sing from "../Sing";

const pages = [
  { name: "Index", path: "/" , Component: Index },
  { name: "Auth", path: "/auth", Component: Auth },
  { name: "Sing", path: "/sing/test-track", Component: Sing },
  { name: "Leaderboard", path: "/leaderboard", Component: Leaderboard },
  { name: "History", path: "/history", Component: History },
  { name: "Profile", path: "/profile", Component: Profile },
  { name: "CreateParty", path: "/party/host", Component: CreateParty },
  { name: "JoinParty", path: "/party/join", Component: JoinParty },
  { name: "PartyStage", path: "/party/AB12/stage", Component: PartyStage },
  { name: "PartyQueue", path: "/party/AB12/queue", Component: PartyQueue },
  { name: "NotFound", path: "/this-route-does-not-exist", Component: NotFound },
  { name: "PrivacyPolicy", path: "/privacy", Component: PrivacyPolicy },
];

describe("all routed pages render", () => {
  it("has a render test for every page module", () => {
    const discovered = Object.keys(import.meta.glob("../*.tsx")).map((path) => path.split("/").pop()!).sort();
    const tested = pages.map(({ name }) => name + ".tsx").sort();
    expect(discovered).toEqual(tested);
  });
  it.each(pages)("$name renders at $path without throwing", ({ path, Component }) => {
    const html = renderToString(
      <MemoryRouter initialEntries={[path]}>
        <Component />
      </MemoryRouter>,
    );
    expect(html.length).toBeGreaterThan(0);
  });
});
