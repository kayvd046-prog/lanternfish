// Runs the real interface against invented songs, without Spotify: npm run demo
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.js';
import { createVideoStore } from '../server/media.js';
import { createPreferences } from '../server/preferences.js';

const PORT = 43872;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SONGS = [
  ['Laatste tram naar zee', 'Noor Verhage', 'Zoutwater', 28, 205],
  ['Glazen kas', 'Het Tussenuur', 'Broeikas', 150, 95],
  ['Nachtzwemmen', 'Mila Oord', 'Onder het ijs', 225, 265],
  ['Zwart-wit', 'Kwartet Ruis', 'Korrel', null, null],
  ['Een titel die zo lang is dat hij echt over meerdere regels moet lopen om te passen', 'Orkest van de Lange Adem', 'Uitgesponnen', 330, 45],
];
const tracks = SONGS.map(([name, artist, album], index) => ({
  id: String(index), uri: `spotify:track:${String(index).padStart(22, '0')}`, type: 'track', name, duration_ms: 48_000,
  artists: [{ name: artist, uri: `spotify:artist:${index}` }],
  album: { id: String(index), uri: `spotify:album:${index}`, name: album, images: [{ url: `${ORIGIN}/fake/cover/${index}.svg`, width: 640 }] },
}));
const albums = tracks.map((track) => ({ ...track.album, artists: track.artists }));
const playlists = ['Zondagochtend', 'Van iemand anders', 'Onderweg'].map((name, index) => ({
  id: `p${index}`, uri: `spotify:playlist:p${index}`, name, owner: { display_name: index === 1 ? 'Een ander' : 'Demo' }, images: index === 2 ? null : tracks[index].album.images, items: { total: 120 },
}));
const morePlaylists = Array.from({ length: 57 }, (_, index) => ({ ...playlists[0], id: `q${index}`, uri: `spotify:playlist:q${index}`, name: `Mix ${index + 1}`, images: tracks[index % 5].album.images }));
const page = (items) => ({ items, next: null });
// Long lists come in pages, like the real thing.
const paged = (all, path, query) => {
  const [offset, limit] = [Number(query.get('offset') ?? 0), Number(query.get('limit') ?? 50)];
  return { items: all.slice(offset, offset + limit), next: offset + limit < all.length ? `${ORIGIN}/fake/api${path}?offset=${offset + limit}&limit=${limit}` : null };
};
const many = (items, count) => Array.from({ length: count }, (_, index) => items[index % items.length]);
const LINES = ['De halte ligt verlaten', 'er waait wat zand voorbij', 'jij telt de losse lampen', 'en ik tel jou erbij', '', 'Nog even en we rijden', 'de ramen op een kier', 'de stad wordt langzaam kleiner', 'de zee begint al hier'];

function cover(index) {
  const [, , , hue, second] = SONGS[index];
  const color = (h, s, l) => (h === null ? `hsl(0 0% ${l}%)` : `hsl(${h} ${s}% ${l}%)`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640"><rect width="640" height="640" fill="${color(hue, 70, 45)}"/><circle cx="430" cy="230" r="150" fill="${color(second, 65, 68)}"/><path d="M0 470 Q160 400 320 470 T640 470 V640 H0Z" fill="${color(hue, 60, 22)}"/></svg>`;
}

const FAKE_SDK = `
window.Spotify = { Player: class {
  constructor(){ this.on={}; this.i=0; this.at=0; this.paused=true; this.stamp=performance.now(); this.shuffle=false; this.repeat=0; window.demo=this; }
  addListener(n,f){ this.on[n]=f; }
  async connect(){ this.list=await (await fetch('/fake/tracks')).json(); setTimeout(()=>this.on.ready({device_id:'demo'})); return true; }
  disconnect(){} activateElement(){} async setVolume(){}
  pos(){ return this.at+(this.paused?0:performance.now()-this.stamp); }
  set(c){ this.at=this.pos(); this.stamp=performance.now(); Object.assign(this,c); const t=this.list[this.i];
    this.on.player_state_changed({paused:this.paused,position:this.at,duration:t.duration_ms,shuffle:this.shuffle,repeat_mode:this.repeat,context:{uri:null},track_window:{current_track:t,previous_tracks:this.list.slice(0,this.i).slice(-2),next_tracks:this.list.slice(this.i+1,this.i+3)}}); }
  start(uri){ this.i=Math.max(0,this.list.findIndex(t=>t.uri===uri)); this.set({at:0,paused:false}); }
  async togglePlay(){ this.set({paused:!this.paused}); }
  async nextTrack(){ this.i=(this.i+1)%this.list.length; this.set({at:0}); }
  async previousTrack(){ this.i=(this.i+this.list.length-1)%this.list.length; this.set({at:0}); }
  async seek(ms){ this.set({at:ms}); }
}};
const real = window.fetch;
window.fetch = async (url, options) => {
  const response = await real(url, options);
  if (String(url).includes('/fake/api/me/player')) {
    const query = new URL(url).searchParams;
    if (url.includes('/play?')) { const b = JSON.parse(options.body || '{}'); demo.start(b.uris?.[0] ?? b.offset?.uri); }
    else if (url.includes('/shuffle')) demo.set({ shuffle: query.get('state') === 'true' });
    else if (url.includes('/repeat')) demo.set({ repeat: ['off', 'context', 'track'].indexOf(query.get('state')) });
    else if (options?.method === 'PUT') demo.start();
  }
  return response;
};
window.onSpotifyWebPlaybackSDKReady();
// Example: /?play=0&at=11000&view=liked opens the demo in a fixed state for screenshots.
const wanted = new URLSearchParams(location.search);
setTimeout(() => {
  if (wanted.has('play')) { demo.start(demo.list[wanted.get('play')].uri); demo.seek(Number(wanted.get('at') ?? 0)); }
  if (wanted.has('click')) for (const selector of wanted.get('click').split(',')) document.querySelector(selector).click();
  if (wanted.has('search')) { document.querySelector('#search').value = wanted.get('search'); document.querySelector('#search-form').requestSubmit(); }
}, 400);`;

function fakeApi(path, method, query) {
  if (path === '/me/playlists') return paged([...playlists, ...morePlaylists], path, query);
  if (path === '/me/tracks') return paged(many(tracks, 120).map((track) => ({ track })), path, query);
  if (path === '/me/albums') return page(albums.map((album) => ({ album })));
  if (path === '/playlists/p1/items') return { status: 403, error: { message: 'Forbidden' } };
  if (path.startsWith('/playlists/')) return paged(many(tracks, 120).map((item) => ({ item })), path, query);
  if (/^\/artists\/\d+\/albums$/.test(path)) return page(albums.map((album) => ({ ...album, release_date: '2024-05-01' })));
  if (path.startsWith('/artists/')) return { uri: `spotify:artist:${path.slice(9)}`, name: SONGS[path.slice(9)][1], images: tracks[path.slice(9)].album.images };
  if (path.startsWith('/albums/')) return page(tracks.slice(0, 2));
  if (path === '/me/player/queue') return { currently_playing: null, queue: [...tracks.slice(1), ...tracks] };
  if (path === '/search') return { tracks: page(tracks), artists: page(tracks.map((track) => ({ name: track.artists[0].name, uri: `spotify:artist:${track.id}`, images: track.album.images }))), albums: page(albums), playlists: page([null, ...playlists]) };
  if (path === '/me/library/contains') return [false];
  return method === 'GET' ? { status: 404, error: { message: `The demo does not know ${path}` } } : {};
}

const state = () => ({ clientId: '', loggedIn: !process.argv.includes('--setup'), redirectUri: 'http://127.0.0.1:43871/callback' });
const app = createServer({
  port: PORT,
  auth: {
    status: state, getAccessToken: async () => 'demo', logout: () => ({ ...state(), loggedIn: false }),
    startLogin: () => { throw Object.assign(new Error('Login does not work in the demo.'), { status: 400 }); },
  },
  videos: createVideoStore({ folder: path.join(os.tmpdir(), 'lanternfish-demo-videos') }),
  preferences: createPreferences({ folder: path.join(os.tmpdir(), 'lanternfish-demo') }),
  lyrics: { options: async () => [{ id: 1, title: 'Demo', album: 'First', duration: 48, synced: true }, { id: 2, title: 'Demo', album: 'Live', duration: 52, synced: false }], find: async ({ title, id }) => {
    if (id === 2) return { id: 2, synced: false, lines: LINES.map((text) => ({ time: null, text })) };
    if (title === SONGS[3][0]) return null;
    if (title === SONGS[2][0]) return { synced: false, lines: LINES.map((text) => ({ time: null, text })) };
    return { id: 1, synced: true, lines: LINES.map((text, index) => ({ time: 2000 + index * 4000, text })) };
  } },
  // WALLPAPER=<Apple preview address> shows a music video behind the demo.
  wallpaper: async () => process.env.WALLPAPER ?? null,
  transform: (name, body) => (name === 'app.js'
    // An open event stream would keep headless screenshots waiting forever.
    ? body.replace("new EventSource('/api/alive');", '').replace('https://sdk.scdn.co/spotify-player.js', '/fake/sdk.js').replace('https://api.spotify.com/v1', `${ORIGIN}/fake/api`) : body),
});

http.createServer((request, response) => {
  const url = new URL(request.url, ORIGIN);
  if (!url.pathname.startsWith('/fake/')) return app.emit('request', request, response);
  const path = url.pathname.slice(5);
  if (path === '/sdk.js') return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(FAKE_SDK);
  if (path.startsWith('/cover/')) return response.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(cover(Number.parseInt(path.slice(7), 10)));
  const body = path === '/tracks' ? tracks : fakeApi(path.slice(4), request.method, url.searchParams);
  return response.writeHead(body.status ?? 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}).listen(PORT, '127.0.0.1', () => console.log(ORIGIN));
