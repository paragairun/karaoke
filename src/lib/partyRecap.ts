// =============================================================================
// partyRecap.ts — end-of-party summary card
// =============================================================================
// CHANGELOG
// v1 — NEW. Drawn when the host ends a party.
//
// A party's record used to vanish the moment the host tapped End. This builds
// the thing people actually want afterwards: a single image with the podium,
// everyone's best song and the night's totals, ready to drop into the group
// chat. Pure canvas — no dependency, and it works offline.
// =============================================================================

import { type Participant, participantInitial } from './partyParticipants';
import { shareImageNative } from './native';

export interface RecapSong {
  song_title: string;
  participant_id: string | null;
  participant_id_2: string | null;
  score: number | null;
  rating: string | null;
  status: string;
}

export interface SingerStanding {
  participant: Participant;
  songs: number;
  best: number;
  bestTitle: string;
  total: number;
}

// ─── Standings ────────────────────────────────────────────────────────────────

/**
 * Ranks singers by their best single score. Best-of rather than total, so
 * somebody who sang eight mediocre songs does not out-rank the person who
 * nailed two — the party is about the moment, not the volume.
 * A duet credits both singers.
 */
export function standingsFor(songs: RecapSong[], participants: Participant[]): SingerStanding[] {
  const byId = new Map(participants.map(p => [p.id, p]));
  const acc = new Map<string, SingerStanding>();

  for (const s of songs) {
    if (s.status !== 'completed' || s.score === null) continue;
    for (const pid of [s.participant_id, s.participant_id_2]) {
      if (!pid) continue;
      const participant = byId.get(pid);
      if (!participant) continue;

      const row = acc.get(pid) ?? { participant, songs: 0, best: 0, bestTitle: '', total: 0 };
      row.songs += 1;
      row.total += s.score;
      if (s.score > row.best) { row.best = s.score; row.bestTitle = s.song_title; }
      acc.set(pid, row);
    }
  }

  return [...acc.values()].sort((a, b) => b.best - a.best || b.total - a.total);
}

// ─── Drawing ──────────────────────────────────────────────────────────────────

const W = 1080;
const H = 1080;

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  // Not every engine that runs this has ctx.roundRect yet.
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y,     x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x,     y + h, r);
  ctx.arcTo(x,     y + h, x,     y,     r);
  ctx.arcTo(x,     y,     x + w, y,     r);
  ctx.closePath();
  ctx.fill();
}

/** Trims to fit a pixel width, with an ellipsis if it had to cut. */
function fit(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid) + '…').width <= maxWidth) lo = mid; else hi = mid - 1;
  }
  return text.slice(0, lo) + '…';
}

/** Tailwind-ish hex for a participant's colour index, for canvas use. */
const DOT_HEX = ['#ec4899', '#8b5cf6', '#0ea5e9', '#10b981', '#f59e0b', '#f43f5e', '#14b8a6', '#f97316'];
const dotHex = (i: number | null | undefined) =>
  DOT_HEX[(((i ?? 0) % DOT_HEX.length) + DOT_HEX.length) % DOT_HEX.length];

export interface RecapInput {
  partyName: string;
  code: string;
  songs: RecapSong[];
  participants: Participant[];
  date?: Date;
}

export function drawRecap(input: RecapInput): HTMLCanvasElement {
  const { partyName, code, songs, participants } = input;
  const date = input.date ?? new Date();

  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d')!;

  // Background
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#0f0a1e');
  bg.addColorStop(1, '#1d0b33');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = 'rgba(236,72,153,0.12)';
  ctx.beginPath(); ctx.arc(W * 0.88, 120, 230, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = 'rgba(139,92,246,0.10)';
  ctx.beginPath(); ctx.arc(60, H - 110, 200, 0, Math.PI * 2); ctx.fill();

  // Masthead
  ctx.textAlign = 'left';
  ctx.fillStyle = '#f472b6';
  ctx.font = 'bold 30px sans-serif';
  ctx.fillText('KARAOKEPARTY', 60, 76);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 60px sans-serif';
  ctx.fillText(fit(ctx, partyName, W - 120), 60, 150);

  ctx.fillStyle = '#a99cc4';
  ctx.font = '26px sans-serif';
  ctx.fillText(
    `${date.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}  ·  code ${code}`,
    60, 192,
  );

  const standings = standingsFor(songs, participants);
  const completed = songs.filter(s => s.status === 'completed').length;

  // Totals strip
  const strip = [
    { label: 'Songs sung', value: String(completed) },
    { label: 'Singers',    value: String(standings.length || participants.length) },
    { label: 'Top score',  value: standings.length ? String(standings[0].best) : '—' },
  ];
  strip.forEach((s, i) => {
    const bw = (W - 120 - 36) / 3;
    const x = 60 + i * (bw + 18);
    ctx.fillStyle = 'rgba(255,255,255,0.07)';
    roundRect(ctx, x, 228, bw, 116, 16);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 48px sans-serif';
    ctx.fillText(s.value, x + bw / 2, 294);
    ctx.fillStyle = '#a99cc4';
    ctx.font = '22px sans-serif';
    ctx.fillText(s.label, x + bw / 2, 328);
  });

  // Standings
  ctx.textAlign = 'left';
  ctx.fillStyle = '#f472b6';
  ctx.font = 'bold 24px sans-serif';
  ctx.fillText('TONIGHT’S LEADERBOARD', 60, 412);

  const MEDALS = ['🥇', '🥈', '🥉'];
  const rowH = 96;
  const top = standings.slice(0, 6);

  if (top.length === 0) {
    ctx.fillStyle = '#a99cc4';
    ctx.font = '30px sans-serif';
    ctx.fillText('No songs were scored tonight.', 60, 480);
  }

  top.forEach((row, i) => {
    const y = 444 + i * rowH;

    ctx.fillStyle = i === 0 ? 'rgba(244,114,182,0.14)' : 'rgba(255,255,255,0.05)';
    roundRect(ctx, 60, y, W - 120, rowH - 14, 16);

    // Rank / medal
    ctx.textAlign = 'center';
    if (i < 3) {
      ctx.font = '36px sans-serif';
      ctx.fillText(MEDALS[i], 108, y + 52);
    } else {
      ctx.fillStyle = '#a99cc4';
      ctx.font = 'bold 28px sans-serif';
      ctx.fillText(String(i + 1), 108, y + 50);
    }

    // Avatar
    ctx.beginPath();
    ctx.arc(176, y + 41, 26, 0, Math.PI * 2);
    ctx.fillStyle = dotHex(row.participant.color_index);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 24px sans-serif';
    ctx.fillText(participantInitial(row.participant.name), 176, y + 50);

    // Name + best song
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 32px sans-serif';
    ctx.fillText(fit(ctx, row.participant.name, 420), 218, y + 36);

    ctx.fillStyle = '#a99cc4';
    ctx.font = '22px sans-serif';
    const sub = row.bestTitle ? `${row.songs} song${row.songs === 1 ? '' : 's'} · ${row.bestTitle}` : `${row.songs} songs`;
    ctx.fillText(fit(ctx, sub, 560), 218, y + 66);

    // Score
    ctx.textAlign = 'right';
    ctx.fillStyle = i === 0 ? '#fbbf24' : '#ffffff';
    ctx.font = 'bold 42px sans-serif';
    ctx.fillText(String(row.best), W - 92, y + 52);
  });

  // Footer
  ctx.textAlign = 'center';
  ctx.fillStyle = '#a99cc4';
  ctx.font = '26px sans-serif';
  ctx.fillText('karaokeparty.in', W / 2, H - 52);

  return canvas;
}

/** Share the recap, falling back to a copied line where sharing is refused. */
export async function shareRecap(
  input: RecapInput,
): Promise<{ ok: boolean; method: 'share' | 'clipboard' | 'none' }> {
  const canvas = drawRecap(input);
  const standings = standingsFor(input.songs, input.participants);
  const completed = input.songs.filter(s => s.status === 'completed').length;

  const text = standings.length
    ? `${input.partyName} — ${completed} songs, ${standings.length} singers. ` +
      `${standings[0].participant.name} took it with ${standings[0].best}. karaokeparty.in`
    : `${input.partyName} on KaraokeParty. karaokeparty.in`;

  // Android's WebView has no navigator.share, so the app routes through the
  // native share sheet. Falls through to the web paths below when that is not
  // available — an older APK, or any browser.
  const sharedNatively = await shareImageNative(
    canvas.toDataURL('image/png'),
    'karaokeparty-recap.png',
    text,
    input.partyName,
  );
  if (sharedNatively) return { ok: true, method: 'share' };

  const blob: Blob | null = await new Promise(res => canvas.toBlob(b => res(b), 'image/png'));

  if (blob) {
    const file = new File([blob], 'karaokeparty-recap.png', { type: 'image/png' });
    try {
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: input.partyName, text });
        return { ok: true, method: 'share' };
      }
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return { ok: false, method: 'none' };
    }
  }

  try {
    if (navigator.share) {
      await navigator.share({ title: input.partyName, text, url: 'https://karaokeparty.in' });
      return { ok: true, method: 'share' };
    }
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return { ok: false, method: 'none' };
  }

  try {
    await navigator.clipboard.writeText(text);
    return { ok: true, method: 'clipboard' };
  } catch {
    return { ok: false, method: 'none' };
  }
}
