// What's on: the lineup (stages → concerts → set lists) and what plays on each stage right now.
// Sources, first match wins:
//  1. a lineup shared by link (app/?lineup=…, made by the organizer portal), saved on this device;
//  2. one published from the organizer portal in this browser (localStorage);
//  3. app/stages.json, which may be a lineup the portal exported, or the old [{stage, song}] list.
// Songs made with the portal's haptic generator live only in this browser (localStorage, id "gen-…").

export const LINEUP_KEY = 'fts-lineup';
export const GEN_KEY = 'fts-gen-scores';

/** JSON ↔ compact URL-safe text (deflate + base64url), for share links. */
export async function encodeLineup(obj) {
  const stream = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function decodeLineup(text) {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return JSON.parse(await new Response(stream).text());
}

/** A generator-made score saved in this browser, or null. */
export function localScore(id) {
  try {
    return JSON.parse(localStorage.getItem(GEN_KEY) || '{}')[id] || null;
  } catch {
    return null;
  }
}

/** Old stages.json ([{stage, song}]) → lineup: one all-day concert per stage. */
function fromStageList(list, songs) {
  return {
    event: { name: '', date: '' },
    stages: list.map((st) => {
      const song = songs.find((s) => s.id === st.song);
      return {
        name: st.stage,
        concerts: song ? [{ artist: song.artist, start: '', setlist: [{ ...song, duration: 0 }] }] : [],
      };
    }),
  };
}

/**
 * The lineup to show, and whether it came from the organizer portal (not the official stages.json).
 * @returns {Promise<{lineup:object, custom:boolean}>}
 */
export async function loadLineup(songs) {
  const param = new URLSearchParams(location.search).get('lineup');
  if (param) {
    try {
      const lineup = await decodeLineup(param);
      localStorage.setItem(LINEUP_KEY, JSON.stringify(lineup));
    } catch (err) {
      console.warn('Bad lineup link', err);
    }
    const url = new URL(location.href);
    url.searchParams.delete('lineup');
    history.replaceState(null, '', url);
  }
  try {
    const saved = JSON.parse(localStorage.getItem(LINEUP_KEY) || 'null');
    if (saved?.stages) return { lineup: saved, custom: true };
  } catch { /* fall through to the official one */ }
  const data = await (await fetch('stages.json', { cache: 'no-cache' })).json();
  return { lineup: Array.isArray(data) ? fromStageList(data, songs) : data, custom: false };
}

export function clearCustomLineup() {
  localStorage.removeItem(LINEUP_KEY);
}

const pad = (n) => String(n).padStart(2, '0');

/** Concert start as a Date: start "HH:MM" on the event date (today if none). Null without a time. */
function startOf(concert, date) {
  if (!concert.start) return null;
  const now = new Date();
  const day = date || `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const d = new Date(`${day}T${concert.start}`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * What each stage plays at `now`.
 * status 'live': the song playing now and how far into it (offset s), plus the rest of the set;
 * 'next': the next concert's first song; 'ended': the last concert's first song (replay);
 * 'open': no times set, so the first song, any time.
 * @returns {{stage:string, artist:string, status:string, starts:Date|null, song:object, offset:number, queue:object[]}[]}
 */
export function nowPlaying(lineup, now = new Date()) {
  const out = [];
  for (const st of lineup.stages || []) {
    const concerts = (st.concerts || []).filter((c) => c.setlist?.length)
      .map((c) => ({ ...c, at: startOf(c, lineup.event?.date) }));
    if (!concerts.length) continue;
    concerts.sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0));
    let pick = null;
    for (const c of concerts) {
      if (!c.at) continue;
      let t = (now - c.at) / 1000;
      if (t < 0) continue;
      for (let k = 0; k < c.setlist.length; k++) {
        const d = c.setlist[k].duration || 0;
        if (t < d) { pick = { c, status: 'live', index: k, offset: t }; break; }
        t -= d;
      }
      if (pick) break;
    }
    if (!pick) {
      const next = concerts.find((c) => c.at && c.at > now);
      if (next) pick = { c: next, status: 'next', index: 0, offset: 0 };
    }
    if (!pick) {
      const timed = concerts.some((c) => c.at);
      pick = { c: timed ? concerts[concerts.length - 1] : concerts[0], status: timed ? 'ended' : 'open', index: 0, offset: 0 };
    }
    const { c, status, index, offset } = pick;
    out.push({
      stage: st.name,
      artist: c.artist,
      status,
      starts: c.at,
      song: c.setlist[index],
      offset,
      queue: c.setlist.slice(index + 1),
      position: `${index + 1} of ${c.setlist.length}`,
    });
  }
  return out;
}

export const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
