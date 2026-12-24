import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const CACHE_LIMIT = 200;

function remember(cache, key, value) {
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return value;
}

export function parseLrc(text) {
  const lines = [];
  for (const row of text.split(/\r?\n/)) {
    const stamps = [...row.matchAll(/\[(\d+):(\d{1,2}(?:[.:]\d+)?)\]/g)];
    if (!stamps.length) continue;
    const words = row.replace(/\[[^\]]*\]/g, '').trim();
    for (const [, minutes, seconds] of stamps) {
      lines.push({ time: Math.round((Number(minutes) * 60 + Number(seconds.replace(':', '.'))) * 1000), text: words });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

// Open, community-run lyrics database. Receives artist, title, album and duration.
export function createLyrics({ fetchImpl = fetch } = {}) {
  const cache = new Map();

  async function request(path, params) {
    const response = await fetchImpl(`https://lrclib.net/api/${path}?${new URLSearchParams(params)}`, {
      headers: { 'User-Agent': 'personal-desktop-player/0.1' },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Lyrics unavailable (${response.status})`);
    return response.json();
  }

  function readable(match) {
    const synced = match?.syncedLyrics ? parseLrc(match.syncedLyrics) : [];
    const plain = match?.plainLyrics?.split(/\r?\n/).map((text) => ({ time: null, text })) ?? [];
    const lines = synced.length ? synced : plain;
    return lines.length ? { id: match.id, synced: synced.length > 0, lines } : null;
  }

  async function find({ artist, title, album, duration, id }) {
    if (!artist || !title) return null;
    const key = JSON.stringify([artist, title, album, duration, id]);
    if (cache.has(key)) return cache.get(key);
    if (id) return remember(cache, key, readable(await request(`get/${id}`, {})));
    let match = await request('get', { artist_name: artist, track_name: title, album_name: album || '', duration });
    if (!match) {
      const results = await request('search', { artist_name: artist, track_name: title }) ?? [];
      // Another version of the song would run out of step with the music.
      match = results.filter((item) => Math.abs(item.duration - duration) <= 3)
        .sort((a, b) => Boolean(b.syncedLyrics) - Boolean(a.syncedLyrics))[0];
    }
    return remember(cache, key, readable(match));
  }

  // Everything the listener can choose from, closest in length first.
  async function options({ artist, title, duration }) {
    if (!artist || !title) return [];
    const results = await request('search', { artist_name: artist, track_name: title }) ?? [];
    const seen = new Set();
    return results
      .filter((item) => {
        const text = item.syncedLyrics || item.plainLyrics;
        if (!text || seen.has(text)) return false;
        return seen.add(text);
      })
      .sort((a, b) => Math.abs(a.duration - duration) - Math.abs(b.duration - duration))
      .slice(0, 8)
      .map((item) => ({ id: item.id, title: item.trackName, album: item.albumName, duration: item.duration, synced: Boolean(item.syncedLyrics) }));
  }

  return { find, options };
}

const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/webm': 'webm' };
const VIDEO_LIMIT = 500 * 1024 * 1024;
const invalid = (message) => Object.assign(new Error(message), { status: 400 });

// Videos the listener picked for a song, kept on this computer.
export function createVideoStore({ folder, limit = VIDEO_LIMIT }) {
  const idOf = (uri) => {
    const id = /^spotify:track:([A-Za-z0-9]{22})$/.exec(uri ?? '')?.[1];
    if (!id) throw invalid('Unknown song');
    return id;
  };
  const filesOf = async (id) => (await readdir(folder).catch(() => [])).filter((name) => name === `${id}.mp4` || name === `${id}.webm`);

  async function remove(uri) {
    for (const name of await filesOf(idOf(uri))) await rm(path.join(folder, name));
  }

  return {
    folder,
    remove,
    async find(uri) {
      const [name] = await filesOf(idOf(uri));
      return name ? `/videos/${name}?v=${Math.round((await stat(path.join(folder, name))).mtimeMs)}` : null;
    },
    async save(uri, type, stream) {
      const id = idOf(uri);
      const extension = VIDEO_TYPES[type];
      if (!extension) throw invalid('Choose an MP4 or WebM video.');
      await mkdir(folder, { recursive: true });
      const partial = path.join(folder, `${id}.part`);
      let size = 0;
      const guard = new Transform({
        transform(chunk, _encoding, done) {
          size += chunk.length;
          done(size > limit ? invalid('This video is too large. The limit is 500 MB.') : null, chunk);
        },
      });
      try {
        await pipeline(stream, guard, createWriteStream(partial));
        await remove(uri);
        await rename(partial, path.join(folder, `${id}.${extension}`));
      } catch (error) {
        await rm(partial, { force: true });
        throw error;
      }
    },
  };
}

const plainText = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// "Song (feat. X) [Live]" and "Song - 2011 Remaster" are both "Song".
const baseTitle = (text) => plainText(text.replace(/\s+-\s.*$/, '').replace(/[([].*$/, '')) || plainText(text);
const OTHER_VERSION = /\b(live|remix|lyrics?|making|behind|acoustic|karaoke|cover|teaser|visuali[sz]er)\b/;

function previewUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname.endsWith('.itunes.apple.com') ? url.href : null;
  } catch {
    return null;
  }
}

// "Future, Metro Boomin & Kendrick Lamar" becomes "|future|metro boomin|kendrick lamar|", so only whole names match:
// a video by Chad Future is not one by Future.
const credits = (text) => `|${text.split(/[,&+;/()[\]]|\s(?:feat|ft|featuring|with|and|x|vs)\.?\s(?=[\p{L}\p{N}])/iu).map(plainText).filter(Boolean).join('|')}|`;

export function pickVideo(results, { artist, title }) {
  const wantedArtist = credits(artist);
  const wantedTitle = baseTitle(title);
  // Apple lists the video of "Shook Ones, Pt. II" as "Shook Ones". A video that names another part never matches.
  const titles = [wantedTitle, wantedTitle.replace(/ (?:pt|part) (?:\d+|[ivx]+)$/, '')];
  const rank = (item) => {
    const name = plainText(item.trackName);
    if (name === plainText(title)) return 0;
    return OTHER_VERSION.test(name) && !OTHER_VERSION.test(plainText(title)) ? 2 : 1;
  };
  return results
    .filter((item) => previewUrl(item.previewUrl) && titles.includes(baseTitle(item.trackName ?? ''))
      && credits(item.artistName ?? '').includes(wantedArtist))
    .sort((a, b) => rank(a) - rank(b))[0]?.previewUrl ?? null;
}

// Some previews exist in one store only.
const STORES = ['US', 'GB'];
const HOUR = 60 * 60_000;

// Apple's public search returns short previews of music videos. Receives artist and title.
export function createWallpaper({ fetchImpl = fetch, clock = Date.now } = {}) {
  const songs = new Map();
  const artists = new Map();
  const lists = new Map();

  async function request(path, params) {
    const response = await fetchImpl(`https://itunes.apple.com/${path}?${new URLSearchParams({ country: 'US', ...params })}`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Wallpaper unavailable (${response.status})`);
    return (await response.json()).results;
  }

  async function artistIds(artist, term) {
    const name = plainText(artist);
    if (artists.has(name)) return artists.get(name);
    const sameName = (item) => plainText(item.artistName ?? '') === name;
    const song = (await request('search', { term, entity: 'song', limit: 10 })).find(sameName);
    // Apple does not find every song. Then search by name alone; several artists can share it.
    const ids = song ? [song.artistId]
      : (await request('search', { term: artist, entity: 'musicArtist', limit: 50 })).filter(sameName).slice(0, 5).map((item) => item.artistId);
    return ids.length ? remember(artists, name, ids.join(',')) : null;
  }

  // The search misses many videos that are in the artist's own list.
  async function artistVideos(id, country) {
    const key = `${country} ${id}`;
    const known = lists.get(key);
    if (known && clock() < known.until) return known.videos;
    const videos = (await request('lookup', { id, entity: 'musicVideo', limit: 200, country })).filter((item) => item.previewUrl)
      .map(({ artistName, trackName, previewUrl: url }) => ({ artistName, trackName, previewUrl: url }));
    return remember(lists, key, { videos, until: clock() + HOUR }).videos;
  }

  async function find(artist, title) {
    const term = `${artist} ${baseTitle(title)}`;
    const id = await artistIds(artist, term);
    if (id) {
      for (const country of STORES) {
        const url = pickVideo(await artistVideos(id, country), { artist, title });
        if (url) return url;
      }
    }
    for (const country of STORES) {
      const url = pickVideo(await request('search', { term, entity: 'musicVideo', limit: 25, country }), { artist, title });
      if (url) return url;
    }
    return null;
  }

  return async ({ artist, title }) => {
    if (!artist || !title) return null;
    const key = JSON.stringify([artist, title]);
    const known = songs.get(key);
    // "No video" is asked again after an hour: Apple sometimes misses one, or adds it later.
    if (known && (known.url || clock() < known.until)) return known.url;
    const url = await find(artist, title);
    return remember(songs, key, { url, until: clock() + HOUR }).url;
  };
}
