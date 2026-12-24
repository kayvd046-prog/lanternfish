import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { Auth } from '../server/auth.js';
import { createServer } from '../server/index.js';
import { createLyrics, createVideoStore, createWallpaper, parseLrc, pickVideo } from '../server/media.js';
import { createPreferences } from '../server/preferences.js';
import { activeLine, contrast, formatTime, hslToRgb, pickColors, spotifyIsDown } from '../web/util.js';

const CLIENT = '0123456789abcdef0123456789abcdef';
const REDIRECT = 'http://127.0.0.1:43871/callback';
const folders = [];
const folder = () => {
  const created = mkdtempSync(path.join(os.tmpdir(), 'player-test-'));
  folders.push(created);
  return created;
};
after(() => folders.forEach((item) => rmSync(item, { recursive: true })));

const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });

// Stands in for Windows encryption.
const vault = {
  protect: async (text) => `locked:${[...text].reverse().join('')}`,
  unprotect: async (secret) => [...secret.slice(7)].reverse().join(''),
};

async function loggedIn(fetchImpl, place = folder()) {
  const auth = new Auth({ redirectUri: REDIRECT, folder: place, fetchImpl, vault });
  const state = new URL(auth.startLogin(CLIENT)).searchParams.get('state');
  await auth.finishLogin(new URLSearchParams({ state, code: 'code' }));
  return auth;
}

test('login proves possession of the verifier and rejects a foreign state', async () => {
  let form;
  const auth = new Auth({
    redirectUri: REDIRECT, folder: folder(), vault,
    fetchImpl: async (_url, { body }) => { form = body; return reply(200, { access_token: 'a', refresh_token: 'r', expires_in: 3600 }); },
  });
  const query = new URL(auth.startLogin(CLIENT)).searchParams;
  await assert.rejects(auth.finishLogin(new URLSearchParams({ state: 'other', code: 'x' })), /expired/);
  await auth.finishLogin(new URLSearchParams({ state: query.get('state'), code: 'x' }));
  const challenge = crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url');
  assert.equal(challenge, query.get('code_challenge'));
  assert.equal(await auth.getAccessToken(), 'a');
});

test('parallel callers share one refresh, and a rotated token is stored', async () => {
  const place = folder();
  await loggedIn(async () => reply(200, { access_token: 'a', refresh_token: 'first', expires_in: 3600 }), place);
  const used = [];
  const fetchImpl = async (_url, { body }) => {
    used.push(body.get('refresh_token'));
    return reply(200, { access_token: 'b', refresh_token: 'second', expires_in: 30 });
  };
  const auth = new Auth({ redirectUri: REDIRECT, folder: place, fetchImpl, vault });
  assert.deepEqual(await Promise.all([auth.getAccessToken(), auth.getAccessToken()]), ['b', 'b']);
  await auth.getAccessToken();
  assert.deepEqual(used, ['first', 'second']);
});

test('a revoked login ends the session', async () => {
  const place = folder();
  await loggedIn(async () => reply(200, { access_token: 'a', refresh_token: 'r', expires_in: 3600 }), place);
  const auth = new Auth({ redirectUri: REDIRECT, folder: place, vault, fetchImpl: async () => reply(400, { error: 'invalid_grant' }) });
  await assert.rejects(auth.getAccessToken(), { status: 401 });
  assert.equal(auth.status().loggedIn, false);
});

test('the login is stored encrypted, also when an older version left it readable', async () => {
  const place = folder();
  const file = path.join(place, 'settings.json');
  writeFileSync(file, JSON.stringify({ clientId: CLIENT, refreshToken: 'readable' }));
  const used = [];
  const fetchImpl = async (_url, { body }) => { used.push(body.get('refresh_token')); return reply(200, { access_token: 'a', expires_in: 30 }); };
  await new Auth({ redirectUri: REDIRECT, folder: place, fetchImpl, vault }).getAccessToken();
  assert.ok(!readFileSync(file, 'utf8').includes('readable'));
  const later = new Auth({ redirectUri: REDIRECT, folder: place, fetchImpl, vault });
  assert.equal(later.status().loggedIn, true);
  await later.getAccessToken();
  assert.deepEqual(used, ['readable', 'readable']);
});

test('a login that cannot be encrypted is never written down', async () => {
  const place = folder();
  const broken = { protect: async () => { throw new Error('no'); } };
  const auth = new Auth({ redirectUri: REDIRECT, folder: place, vault: broken, fetchImpl: async () => reply(200, { access_token: 'a', refresh_token: 'secret', expires_in: 3600 }) });
  await auth.finishLogin(new URLSearchParams({ state: new URL(auth.startLogin(CLIENT)).searchParams.get('state'), code: 'x' }));
  assert.equal(await auth.getAccessToken(), 'a');
  assert.ok(!readFileSync(path.join(place, 'settings.json'), 'utf8').includes('secret'));
});

test('own video is kept per song, replaced, limited and removed', async () => {
  const uri = `spotify:track:${'a'.repeat(22)}`;
  const store = createVideoStore({ folder: path.join(folder(), 'videos'), limit: 10 });
  assert.equal(await store.find(uri), null);
  await store.save(uri, 'video/webm', Readable.from([Buffer.from('one')]));
  await store.save(uri, 'video/mp4', Readable.from([Buffer.from('two')]));
  assert.match(await store.find(uri), /^\/videos\/a{22}\.mp4\?v=\d+$/);
  await assert.rejects(store.save(uri, 'video/mp4', Readable.from([Buffer.alloc(11)])), /too large/);
  await assert.rejects(store.save(uri, 'text/html', Readable.from([])), { status: 400 });
  await assert.rejects(store.save('spotify:track:../../x', 'video/mp4', Readable.from([])), { status: 400 });
  assert.equal(readFileSync(path.join(store.folder, `${'a'.repeat(22)}.mp4`), 'utf8'), 'two');
  await store.remove(uri);
  assert.equal(await store.find(uri), null);
});

test('lyrics options leave out doubles and put the closest length first', async () => {
  const { options } = createLyrics({
    fetchImpl: async () => reply(200, [
      { id: 1, trackName: 'B', duration: 260, plainLyrics: 'live' }, { id: 2, trackName: 'B', duration: 201, syncedLyrics: '[00:01] x' },
      { id: 3, trackName: 'B', duration: 201, syncedLyrics: '[00:01] x' }, { id: 4, trackName: 'B', duration: 200 },
    ]),
  });
  assert.deepEqual((await options({ artist: 'A', title: 'B', duration: 200 })).map((item) => item.id), [2, 1]);
});

test('a video needs the whole artist name, not a part of it', () => {
  const video = (artistName) => ({ artistName, trackName: 'Like That', previewUrl: 'https://video-ssl.itunes.apple.com/a.m4v' });
  const found = (artist, artistName) => Boolean(pickVideo([video(artistName)], { artist, title: 'Like That' }));
  assert.equal(found('Future', 'Chad Future'), false);
  assert.equal(found('Future', 'Future Islands'), false);
  for (const name of ['Future', 'Future, Metro Boomin & Kendrick Lamar', 'Drake feat. Future', 'Metro Boomin x Future']) assert.equal(found('Future', name), true, name);
  assert.equal(found('Tyler, The Creator', 'Tyler, The Creator'), true);
  assert.equal(found('Simon & Garfunkel', 'Simon and Garfunkel'), true);
  assert.equal(found('Lil Nas X', 'Lil Nas X & Jack Harlow'), true);
  assert.equal(found('Beyoncé', 'Beyonce'), true);
});

test('LRC text becomes sorted lines, repeats included', () => {
  assert.deepEqual(parseLrc('[ar:Someone]\n[00:10.50][00:02.00] Again\r\n[01:00] Last'), [
    { time: 2000, text: 'Again' }, { time: 10500, text: 'Again' }, { time: 60000, text: 'Last' },
  ]);
});

test('lyrics search skips versions with another length', async () => {
  const { find: lyrics } = createLyrics({
    fetchImpl: async (url) => (url.includes('/get?') ? reply(404) : reply(200, [
      { duration: 300, syncedLyrics: '[00:01] Live' }, { duration: 201, syncedLyrics: '[00:01] Studio' },
    ])),
  });
  assert.equal((await lyrics({ artist: 'A', title: 'B', duration: 200 })).lines[0].text, 'Studio');
});

test('active line follows the position', () => {
  const lines = [{ time: 1000 }, { time: 2000 }, { time: 3000 }];
  assert.deepEqual([0, 1000, 2500, 9000].map((at) => activeLine(lines, at)), [-1, 0, 1, 2]);
  assert.equal(formatTime(125_900), '2:05');
});

test('wallpaper is a music video of this very song', () => {
  const video = (artistName, trackName, id) => ({ artistName, trackName, previewUrl: `https://video-ssl.itunes.apple.com/${id}.m4v` });
  const pick = (artist, title, ...results) => pickVideo(results, { artist, title })?.match(/(\w+)\.m4v/)[1];
  assert.equal(pick('Dua Lipa', 'Levitating (feat. DaBaby)', video('Dua Lipa', 'Levitating (Remix)', 'remix'), video('Dua Lipa', 'Levitating (Lyric Video)', 'lyric'), video('Dua Lipa', 'Levitating (feat. DaBaby)', 'right')), 'right');
  assert.equal(pick('Beyoncé', 'Halo - 2011 Remaster', video('Beyonce', 'Halo', 'halo')), 'halo');
  assert.equal(pick('Drake', 'Passionfruit', video('Prudence', 'Passionfruit (Drake Cover)', 'cover')), undefined);
  assert.equal(pick('Mobb Deep', 'Shook Ones, Pt. II', video('Mobb Deep', 'Shook Ones, Pt. I', 'one'), video('Mobb Deep', 'Shook Ones', 'two')), 'two');
  assert.equal(pick('Radiohead', 'No Surprises', video('Radiohead', 'Creep', 'creep')), undefined);
  assert.equal(pickVideo([{ artistName: 'A', trackName: 'B', previewUrl: 'https://itunes.apple.com.example/a.m4v' }], { artist: 'A', title: 'B' }), null);
});

test('wallpaper comes from the artist\'s own videos, and answers are remembered', async () => {
  const calls = [];
  const get = createWallpaper({
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.includes('/lookup')) return reply(200, { results: [{ artistId: 7 }, { artistName: 'A', trackName: 'B', previewUrl: 'https://video-ssl.itunes.apple.com/b.m4v' }] });
      return reply(200, { results: url.includes('entity=song') ? [{ artistName: 'A', artistId: 7 }] : [] });
    },
  });
  assert.equal(await get({ artist: 'A', title: 'B' }), 'https://video-ssl.itunes.apple.com/b.m4v');
  assert.equal(calls.length, 2);
  assert.equal(await get({ artist: 'A', title: 'Other' }), null);
  assert.equal(await get({ artist: 'A', title: 'Other' }), null);
  assert.equal(calls.length, 5);
});

test('wallpaper finds the artist when Apple does not know the song', async () => {
  const get = createWallpaper({
    fetchImpl: async (address) => {
      const url = new URL(address);
      if (url.pathname === '/lookup') {
        assert.equal(url.searchParams.get('id'), '7,9');
        return reply(200, { results: [{ artistName: 'Dave', trackName: 'Verdansk (Survival Mode)', previewUrl: 'https://video-ssl.itunes.apple.com/v.m4v' }] });
      }
      const artists = [{ artistName: 'Dave East', artistId: 3 }, { artistName: 'Dave', artistId: 7 }, { artistName: 'DAVE', artistId: 9 }];
      return reply(200, { results: url.searchParams.get('entity') === 'musicArtist' ? artists : [] });
    },
  });
  assert.equal(await get({ artist: 'Dave', title: 'Verdansk' }), 'https://video-ssl.itunes.apple.com/v.m4v');
});

test('wallpaper falls back to the British store, and asks again after an hour', async () => {
  let time = 0;
  let available = false;
  const calls = [];
  const get = createWallpaper({
    clock: () => time,
    fetchImpl: async (address) => {
      const url = new URL(address);
      const country = url.searchParams.get('country');
      calls.push(country);
      if (url.searchParams.get('entity') === 'song') return reply(200, { results: [{ artistName: 'A', artistId: 7 }] });
      if (url.pathname !== '/lookup') return reply(200, { results: [] });
      return reply(200, { results: [{ artistName: 'A', trackName: 'B', previewUrl: country === 'GB' && available ? 'https://video-ssl.itunes.apple.com/b.m4v' : undefined }] });
    },
  });
  assert.equal(await get({ artist: 'A', title: 'B' }), null);
  available = true;
  const before = calls.length;
  assert.equal(await get({ artist: 'A', title: 'B' }), null);
  assert.equal(calls.length, before);
  time = 61 * 60_000;
  assert.equal(await get({ artist: 'A', title: 'B' }), 'https://video-ssl.itunes.apple.com/b.m4v');
  assert.equal(calls.at(-1), 'GB');
});

test('a failed video search is not remembered as "no video"', async () => {
  let status = 503;
  const get = createWallpaper({ fetchImpl: async () => reply(status, { results: [{ artistName: 'A', artistId: 7, trackName: 'B', previewUrl: 'https://video-ssl.itunes.apple.com/b.m4v' }] }) });
  await assert.rejects(get({ artist: 'A', title: 'B' }), /503/);
  status = 200;
  assert.ok(await get({ artist: 'A', title: 'B' }));
});

test('settings are merged, checked, and a damaged file is set aside', () => {
  const place = folder();
  const file = path.join(place, 'preferences.json');
  const { read, save } = createPreferences({ folder: place });
  assert.deepEqual(read(), {});
  save({ volume: 0.4, pins: [{ uri: 'x' }] });
  save({ volume: 0.5 });
  assert.deepEqual(createPreferences({ folder: place }).read(), { volume: 0.5, pins: [{ uri: 'x' }] });
  for (const wrong of [{ other: 1 }, { volume: 'loud' }, { pins: {} }, { constructor: {} }, [], null]) assert.throws(() => save(wrong), { status: 400 });
  writeFileSync(file, '{"volume":');
  assert.deepEqual(read(), {});
  assert.equal(readFileSync(path.join(place, 'preferences.damaged.json'), 'utf8'), '{"volume":');
});

test('one failing song is not an outage, several are', () => {
  const failed = (...list) => list.map(([uri, at]) => ({ uri, at }));
  assert.equal(spotifyIsDown(failed(['a', 0]), 0), false);
  assert.equal(spotifyIsDown(failed(['a', 0], ['a', 3000]), 3000), false);
  assert.equal(spotifyIsDown(failed(['a', 0], ['b', 3000]), 3000), true);
  assert.equal(spotifyIsDown(failed(['a', 0], ['a', 3000], ['a', 6000]), 6000), true);
  assert.equal(spotifyIsDown(failed(['a', 0], ['b', 180_000]), 180_000), false);
});

test('every cover colour keeps text readable', () => {
  const white = [255, 255, 255];
  for (let h = 0; h < 1; h += 0.05) {
    for (const [s, l] of [[1, 0.5], [0.5, 0.8], [0.9, 0.15], [0, 0.5]]) {
      const pixels = [...hslToRgb(h, s, l), 255, ...hslToRgb((h + 0.4) % 1, s, l), 255];
      const { base, glow, accent } = pickColors(pixels);
      assert.ok(contrast(white, base) >= 7 && contrast(white, glow) >= 7, `text on hue ${h}`);
      assert.ok(contrast(accent, base) >= 4.5 && contrast(accent, glow) >= 4.5, `accent on hue ${h}`);
    }
  }
});

test('server refuses other sites and other host names', async (t) => {
  const auth = { getAccessToken: async () => 'secret' };
  const port = 43879;
  const server = createServer({ port, auth });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  t.after(() => server.close());
  const get = (headers) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/token', agent: false, headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(await get({ 'sec-fetch-site': 'same-origin' }), 200);
  assert.equal(await get({ 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await get({}), 403);
  assert.equal(await get({ 'sec-fetch-site': 'same-origin', host: `evil.example:${port}` }), 403);
});
