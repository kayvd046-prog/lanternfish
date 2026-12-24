import { activeLine, formatTime, pickColors, spotifyIsDown } from '/util.js';

const SDK = 'https://sdk.scdn.co/spotify-player.js';
const API = 'https://api.spotify.com/v1';
const PAGE = 50;
const LYRIC_FONTS = ['Alfa Slab One', 'Black Ops One', 'Bowlby One', 'Anton'];

const $ = (id) => document.getElementById(id);
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const stored = await loadStored();
const prefs = { lyrics: true, cover: true, list: true, wallpaper: false, edge: true, compact: false, ...stored.prefs };
// Lyrics the listener picked, by song.
const lyricChoices = stored['lyric-choices'] ?? {};
// Spotify does not tell other apps what you pinned there, so pins are kept here.
let pins = stored.pins ?? [];
// Songs whose video was marked as wrong.
const wrongVideos = new Set(stored['wrong-videos']);
const now = { track: null, item: null, context: null, paused: true, position: 0, stamp: 0, shuffle: false, repeat: 0 };
let player;
let deviceId;
let queue = [];
let lyrics = null;
let shownLine = -1;
let lineTimer;
let progressTimer;
let clockTimer;
let seeking = false;
// A playlist opened in the list beside the player; null shows the queue.
let source = null;

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((child) => child != null));
  return node;
}

let noticeTimer;
function notify(message) {
  $('notice').textContent = message;
  $('notice').classList.add('shown');
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => $('notice').classList.remove('shown'), 6000);
}

const guard = (action) => async (...args) => {
  try {
    await action(...args);
  } catch (error) {
    if (error.status === 401) showSetup(await local('status').catch(() => ({})));
    notify(error instanceof TypeError ? 'No connection. Check your internet and try again.' : error.message);
  }
};
const on = (id, event, action) => $(id).addEventListener(event, guard(action));

// --- Requests ---

async function local(path, body) {
  const response = await fetch(`/api/${path}`, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
  return data;
}

// Settings live in the user folder. The browser keeps a copy, which also brings over settings from older versions.
async function loadStored() {
  const copy = {};
  for (const key of ['prefs', 'lyric-choices', 'pins', 'wrong-videos', 'volume']) {
    const text = localStorage.getItem(key);
    if (text !== null) copy[key] = JSON.parse(text);
  }
  try {
    const saved = await local('preferences');
    const missing = Object.fromEntries(Object.entries(copy).filter(([key]) => !(key in saved)));
    if (Object.keys(missing).length) await local('preferences', missing);
    return { ...copy, ...saved };
  } catch (error) {
    console.warn('Settings come from the browser copy:', error.message);
    return copy;
  }
}

function store(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
  local('preferences', { [key]: value }).catch((error) => {
    console.warn(error.message);
    notify('This setting could not be saved. It may be gone after a restart.');
  });
}

async function spotify(path, { method = 'GET', body } = {}, retry = true) {
  const { token } = await local('token');
  const response = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  if (response.status === 429 && retry) {
    const seconds = Number(response.headers.get('Retry-After')) || 2;
    if (seconds <= 10) {
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      return spotify(path, { method, body }, false);
    }
    throw new Error('Spotify asks you to wait a moment. Try again later.');
  }
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* Player commands can answer without JSON. */ }
  if (!response.ok) {
    throw Object.assign(new Error(`Spotify says: ${data?.error?.message || `error ${response.status}`}`), { status: response.status });
  }
  return data;
}

async function play(body) {
  if (!deviceId) throw new Error('The player is not connected to Spotify yet.');
  player.activateElement();
  await spotify(`/me/player/play?device_id=${encodeURIComponent(deviceId)}`, { method: 'PUT', body });
  // Once something plays, the list goes back to the queue.
  source = null;
  showList();
  refreshQueue();
}

// --- Pieces ---

const byline = (item) => item.artists?.map((artist) => artist.name).join(', ') ?? '';
const pickImage = (images, size) => {
  const sorted = [...(images ?? [])].sort((a, b) => (a.width ?? 999) - (b.width ?? 999));
  return (sorted.find((image) => (image.width ?? 999) >= size) ?? sorted.at(-1))?.url;
};
const picture = (images, size) => {
  const url = pickImage(images, size);
  return url ? el('img', { src: url, alt: '', loading: 'lazy', decoding: 'async' }) : el('div', { className: 'blank' });
};
const names = (title, detail) => el('div', { className: 'names' }, el('strong', { textContent: title }), el('span', { textContent: detail }));

function setImage(image, url) {
  if (url) image.src = url;
  else image.removeAttribute('src');
}

function row(track, images, action, end = el('span', { className: 'time', textContent: formatTime(track.duration_ms) })) {
  const node = el('button', { className: `row${track.uri === now.track?.uri ? ' current' : ''}` }, picture(images, 64), names(track.name, byline(track)), end);
  node.dataset.uri = track.uri;
  node.addEventListener('click', guard(action));
  return node;
}

async function addToQueue(track) {
  if (!now.track || !deviceId) throw new Error('Play a song first, then fill the queue.');
  await spotify(`/me/player/queue?${new URLSearchParams({ uri: track.uri, device_id: deviceId })}`, { method: 'POST' });
  notify(`Added to your queue: ${track.name}`);
  refreshQueue();
}

function queueable(node, track) {
  const button = el('button', { className: 'pin round', title: 'Add to queue' });
  button.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>';
  button.setAttribute('aria-label', `Add ${track.name} to queue`);
  button.addEventListener('click', guard(() => addToQueue(track)));
  return el('div', { className: 'pinnable' }, node, button);
}

function tile(item, detail, action, kind = '') {
  const node = el('button', { className: `tile ${kind}` }, picture(item.images, 200), names(item.name, detail));
  node.addEventListener('click', guard(action));
  return node;
}

const isPinned = (uri) => pins.some((item) => item.uri === uri);

function savePins(next) {
  pins = next;
  store('pins', pins);
}

function togglePin({ id, uri, name, images, owner, items, tracks }) {
  const pinned = !isPinned(uri);
  savePins(pinned ? [...pins, { id, uri, name, images, owner, items, tracks }] : pins.filter((item) => item.uri !== uri));
  for (const button of document.querySelectorAll('.pin')) {
    if (button.dataset.uri !== uri) continue;
    showPin(button, pinned);
    const holder = button.closest('[data-pins] > .pinnable');
    if (!holder) continue;
    // Pinned playlists stay together at the top.
    const list = holder.parentElement;
    const others = [...list.children].filter((node) => node !== holder);
    list.insertBefore(holder, others.find((node) => !isPinned(node.dataset.uri)) ?? null);
  }
}

function showPin(button, pinned) {
  button.setAttribute('aria-pressed', pinned);
  button.title = pinned ? 'Unpin' : 'Pin to top';
}

function pinButton(item) {
  const button = el('button', { className: 'pin round' });
  button.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 3.500h6l-.8 6.500 3.300 3.500v1.500h-11v-1.500L9.800 10zM12 15v6"/></svg>';
  button.dataset.uri = item.uri;
  button.setAttribute('aria-label', `Pin ${item.name}`);
  showPin(button, isPinned(item.uri));
  button.addEventListener('click', () => togglePin(item));
  return button;
}

function pinnable(node, item) {
  const holder = el('div', { className: 'pinnable' }, node, pinButton(item));
  holder.dataset.uri = item.uri;
  return holder;
}

// Your playlists with the pinned ones first.
function listPlaylists(list, make) {
  list.dataset.pins = '';
  list.append(...pins.map(make));
  return paged(list, `/me/playlists?limit=${PAGE}`, (item) => {
    if (!item) return null;
    const known = [...list.children].find((node) => node.dataset.uri === item.uri);
    if (!known) return make(item);
    // A pin can carry an old name or cover.
    known.replaceWith(make(item));
    if (isPinned(item.uri)) savePins(pins.map((pin) => (pin.uri === item.uri ? { ...pin, name: item.name, images: item.images, items: item.items, tracks: item.tracks } : pin)));
    return null;
  }, 'You have no playlists yet.');
}

// --- Now playing ---

const position = () => (now.track ? Math.min(now.track.duration, now.position + (now.paused ? 0 : performance.now() - now.stamp)) : 0);
const toggle = async () => {
  player.activateElement();
  await player.togglePlay();
};

async function paint(url) {
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.src = url;
  await image.decode();
  const context = new OffscreenCanvas(32, 32).getContext('2d');
  context.drawImage(image, 0, 0, 32, 32);
  return pickColors(context.getImageData(0, 0, 32, 32).data);
}

async function light(url, colors) {
  const css = (rgb) => `rgb(${rgb.join(' ')})`;
  const root = document.documentElement.style;
  root.setProperty('--edge-1', css(colors.edge[0]));
  root.setProperty('--edge-2', css(colors.edge[1]));
  const image = new Image();
  image.src = url;
  await image.decode();
  const old = document.querySelector('.scene.shown');
  const target = document.querySelector('.scene:not(.shown)');
  // Blurring once in a small drawing keeps the moving background cheap.
  const { width, height } = target;
  const context = target.getContext('2d');
  context.filter = 'blur(7px) saturate(1.3) brightness(.42)';
  context.drawImage(image, -20, -20 - (width - height) / 2, width + 40, width + 40);
  target.classList.add('shown');
  old.classList.remove('shown');
}

function onState(state) {
  if (!state) {
    Object.assign(now, { track: null, item: null, paused: true });
    queue = [];
    setFlow([]);
    render();
    showList();
    refreshQueue();
    return;
  }
  const item = state.track_window.current_track;
  const changed = now.track?.uri !== item.uri;
  const reordered = now.shuffle !== state.shuffle || now.repeat !== state.repeat_mode || now.context !== (state.context?.uri ?? null);
  if (Math.abs(position() - state.position) > 700) shownLine = -1;
  Object.assign(now, {
    item, paused: state.paused, position: state.position, stamp: performance.now(),
    shuffle: state.shuffle, repeat: state.repeat_mode, context: state.context?.uri ?? null,
  });
  if (changed) {
    now.track = {
      uri: item.uri, name: item.name, artists: item.artists.map((artist) => artist.name),
      album: item.album.name, images: item.album.images, duration: state.duration,
    };
    queue = state.track_window.next_tracks ?? [];
    loadTrack(now.track);
  } else if (reordered) refreshQueue();
  render();
}

function loadTrack(track) {
  const current = () => now.track === track;
  const small = pickImage(track.images, 64);
  setImage($('mini-cover'), small);
  if (small) paint(small).then((colors) => current() && light(small, colors)).catch((error) => console.warn('No colours from cover', error));

  showLyrics(null);
  if (prefs.lyrics) loadLyrics(track);

  loadWallpaper(track);
  showQueue();
  refreshQueue();

  $('save').hidden = true;
  spotify(`/me/library/contains?uris=${encodeURIComponent(track.uri)}`).then((result) => {
    if (!current()) return;
    $('save').hidden = false;
    setSaved(result[0]);
  }).catch((error) => console.warn('Saved state unknown', error.message));

  for (const node of document.querySelectorAll('#library .row, #up-next .row')) node.classList.toggle('current', node.dataset.uri === track.uri);
}

function setSaved(saved) {
  $('save').setAttribute('aria-pressed', saved);
}

function render() {
  const { track } = now;
  const playing = Boolean(track) && !now.paused;
  const { classList } = document.body;
  classList.toggle('playing', playing);
  classList.toggle('singing', Boolean(track && prefs.lyrics && lyrics));
  classList.toggle('wants-lyrics', Boolean(track && prefs.lyrics));
  classList.toggle('no-cover', !prefs.cover);
  classList.toggle('no-edge', !prefs.edge);
  classList.toggle('compact', prefs.compact);
  for (const button of document.querySelectorAll('[data-pref]')) button.setAttribute('aria-pressed', prefs[button.dataset.pref]);

  const artists = track?.artists.join(', ') ?? '';
  $('mini-title').textContent = track?.name ?? 'Not Playing';
  $('mini-artist').textContent = track ? `${artists} — ${track.album}` : 'Play something from your library';
  document.title = track ? `${track.name} · ${artists}` : 'Lanternfish';
  $('toggle').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  for (const id of ['toggle', 'previous', 'next', 'shuffle', 'repeat', 'seek']) $(id).disabled = !track;
  $('shuffle').setAttribute('aria-pressed', now.shuffle);
  $('repeat').setAttribute('aria-pressed', now.repeat > 0);
  $('repeat').dataset.mode = now.repeat;
  $('repeat').setAttribute('aria-label', `Repeat: ${['off', 'all', 'this song'][now.repeat]}`);
  $('seek').max = track?.duration ?? 1;
  $('duration').textContent = formatTime(track?.duration ?? 0);

  $('queue-pane').hidden = !prefs.list;
  $('empty').hidden = Boolean(track);
  $('transfer').hidden = Boolean(track);
  $('open-album').hidden = !track;
  $('open-artist').hidden = !track;
  $('video-wrong').hidden = !track || now.ownVideo || !prefs.wallpaper || !(wrongVideos.has(track.uri) || $('wallpaper').src);
  $('video-wrong').textContent = track && wrongVideos.has(track.uri) ? 'Look for a video again' : 'Wrong video';
  if ($('video-note').textContent !== videoNote()) $('video-note').textContent = videoNote();
  drawMini();
  $('open-spotify').hidden = !track;
  $('video-choose').hidden = !track;
  $('video-remove').hidden = !track || !now.ownVideo;
  if (track) $('open-spotify').href = `https://open.spotify.com/track/${track.uri.split(':')[2]}`;
  syncTimers();
}

// Timers and video run only while someone can see them.
function syncTimers() {
  clearInterval(progressTimer);
  clearTimeout(lineTimer);
  clearTimeout(clockTimer);
  const visible = !document.hidden;
  const video = $('wallpaper');
  if (visible && !now.paused && video.src && !calm.matches) video.play().catch(() => {});
  else video.pause();
  if (!visible) return;
  showClock();
  showProgress();
  followLyrics();
  if (now.track && !now.paused) progressTimer = setInterval(showProgress, 1000);
}

function showClock() {
  const date = new Date();
  $('date').textContent = date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }).replace(',', '');
  $('time').textContent = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?[AP]M$/i, '');
  clockTimer = setTimeout(showClock, 60_050 - (date % 60_000));
}

function fill(input) {
  input.style.setProperty('--fill', `${(input.value / input.max) * 100}%`);
}

function showProgress() {
  if (seeking) return;
  const at = position();
  $('seek').value = at;
  fill($('seek'));
  $('seek').setAttribute('aria-valuetext', formatTime(at));
  $('elapsed').textContent = formatTime(at);
}

async function seek(ms) {
  shownLine = -1;
  Object.assign(now, { position: ms, stamp: performance.now() });
  syncTimers();
  await player.seek(ms);
}

// --- Covers and up next ---

let flow = [];
let flowAt = 0;

// Up to nine covers in a ring. Only the playing song shows, until its video runs behind it.
function setFlow(items) {
  const unique = items.filter((item, index) => items.findIndex((other) => other.uri === item.uri) === index).slice(0, 9);
  if (unique.map((item) => item.uri).join() === flow.map((item) => item.uri).join()) return;
  flow = unique;
  flowAt = 0;
  $('flow').replaceChildren(...flow.map((item, index) => {
    const card = el('button', { className: 'card' }, el('img', { src: pickImage(item.images, 300) ?? '', alt: '', decoding: 'async' }), names(item.name, item.detail));
    card.addEventListener('click', guard(async () => {
      if (index === flowAt) await item.action();
      else turnTo(index);
    }));
    return card;
  }));
  $('dots').replaceChildren(...flow.map((item, index) => {
    const dot = el('button');
    dot.setAttribute('aria-label', item.name);
    dot.addEventListener('click', () => turnTo(index));
    return dot;
  }));
  turnTo(0);
}

function turnTo(index) {
  flowAt = index;
  const half = Math.floor(flow.length / 2);
  [...$('flow').children].forEach((card, at) => {
    const place = ((at - index + half + flow.length) % flow.length) - half;
    const near = place === 0 || (Math.abs(place) <= 2 && document.body.classList.contains('filmed'));
    card.dataset.place = near ? place : 'far';
    card.inert = !near;
  });
  [...$('dots').children].forEach((dot, at) => (at === index ? dot.setAttribute('aria-current', 'true') : dot.removeAttribute('aria-current')));
}

function setFilmed(filmed) {
  document.body.classList.toggle('filmed', filmed);
  turnTo(filmed ? flowAt : 0);
}

const asCard = (track, action) => ({ uri: track.uri, name: track.name, detail: byline(track), images: track.album.images, action });

function showQueue() {
  const { item } = now;
  if (!item) return;
  $('current-row').replaceChildren(row(item, item.album.images, toggle, el('span', { className: 'bars' }, el('i'), el('i'), el('i'))));
  setFlow([asCard(item, toggle), ...queue.map((track, index) => asCard(track, () => playFrom(queue, index)))]);
  showList();
}

let listed;

// The list beside the player: up next, or a playlist picked from its menu.
function showList(again = false) {
  const { item } = now;
  if (!item) $('current-row').replaceChildren();
  $('list-title').textContent = source?.name ?? 'Continue Playing';
  $('list-detail').textContent = source ? source.detail : 'Your Spotify queue';
  const covers = source ? [pickImage(source.item?.images, 64)] : [item, ...queue].filter(Boolean).slice(0, 4).map((track) => pickImage(track.album.images, 64));
  $('mosaic').classList.toggle('single', Boolean(source));
  $('mosaic').replaceChildren(...covers.filter(Boolean).map((src) => el('img', { src, alt: '' })));
  if (!source) {
    listed = null;
    $('up-next').replaceChildren(...(queue.length ? queue.map((track, index) => row(track, track.album.images, () => playFrom(queue, index)))
      : [message('Your queue is empty. Choose a playlist above.')]));
    return;
  }
  const key = source.item?.uri ?? source.kind;
  if (key === listed && !again) return;
  listed = key;
  const list = el('div');
  $('up-next').replaceChildren(list);
  $('up-next').scrollTop = 0;
  guard(lists[source.kind])(list, source.item);
}

function pickSource(next) {
  $('sources').hidePopover();
  source = next;
  showList();
}

function openSources() {
  const button = (name, detail, images, next) => {
    const node = el('button', { className: 'row' }, picture(images, 64), names(name, detail));
    if ((next?.item?.uri ?? next?.kind) === (source?.item?.uri ?? source?.kind)) node.classList.add('current');
    node.addEventListener('click', () => pickSource(next));
    return node;
  };
  const list = el('div');
  $('sources').replaceChildren(
    button('Continue Playing', 'Your Spotify queue', now.item?.album.images, null),
    button('Songs', 'Saved by you', null, { kind: 'liked', name: 'Songs', detail: 'Saved by you' }),
    el('hr'), list,
  );
  return listPlaylists(list, (item) => {
    const detail = playlistDetail(item);
    return pinnable(button(item.name, detail, item.images, { kind: 'playlist', name: item.name, detail, item }), item);
  });
}

let queueTimer;

// Spotify needs a moment to update the queue after a change.
function refreshQueue(delay = 700) {
  clearTimeout(queueTimer);
  queueTimer = setTimeout(guard(loadQueue), delay);
}

async function loadQueue(tries = 3) {
  const { track } = now;
  try {
    const data = await spotify('/me/player/queue');
    if (now.track !== track) return;
    const current = data?.currently_playing;
    // Still the queue of the previous song: ask again.
    if (track && current && current.uri !== track.uri && current.name !== track.name && tries > 1) {
      clearTimeout(queueTimer);
      queueTimer = setTimeout(() => loadQueue(tries - 1), 1500);
      return;
    }
    queue = (data?.queue ?? []).filter((item) => item.type === 'track');
    if (track) showQueue();
    else showList();
  } catch (error) {
    console.warn('Queue not available', error.message);
  }
}

// Keeps the playlist or album going when there is one, so shuffle and what follows stay intact.
function playFrom(tracks, index) {
  const { uri } = tracks[index];
  if (/^spotify:(playlist|album):/.test(now.context ?? '')) return play({ context_uri: now.context, offset: { uri } });
  return play({ uris: tracks.slice(index).map((track) => track.uri) });
}


// --- Lyrics ---

const songQuery = (track) => new URLSearchParams({
  artist: track.artists[0], title: track.name, album: track.album, duration: Math.round(track.duration / 1000),
});

async function loadLyrics(track) {
  try {
    const query = songQuery(track);
    if (lyricChoices[track.uri]) query.set('id', lyricChoices[track.uri]);
    const result = await local(`lyrics?${query}`);
    if (now.track === track) showLyrics(result);
    return result;
  } catch (error) {
    console.warn(error.message);
    return null;
  }
}

async function listLyrics() {
  const { track } = now;
  const box = $('lyrics-box');
  box.replaceChildren(el('p', { textContent: 'Searching…' }));
  const options = await local(`lyrics/options?${songQuery(track)}`).catch(() => null);
  if (now.track !== track) return box.hidePopover();
  if (!options?.length) return box.replaceChildren(el('p', { textContent: options ? 'No other lyrics found.' : 'Lyrics cannot be reached. Try again later.' }));
  return box.replaceChildren(...options.map((option) => {
    const detail = [option.album, formatTime(option.duration * 1000), option.synced ? 'in time' : 'text only'].filter(Boolean).join(' · ');
    const button = el('button', {}, names(option.title, detail));
    if (option.id === lyrics?.id) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', guard(async () => {
      box.hidePopover();
      lyricChoices[track.uri] = option.id;
      store('lyric-choices', lyricChoices);
      if (!await loadLyrics(track)) throw new Error('These lyrics cannot be loaded.');
    }));
    return button;
  }));
}

function showLyrics(result) {
  lyrics = result;
  shownLine = -1;
  const box = $('lyrics');
  box.replaceChildren();
  if (now.track) {
    const seed = [...now.track.uri].reduce((sum, letter) => sum + letter.charCodeAt(0), 0);
    box.style.setProperty('--lyric-font', `'${LYRIC_FONTS[seed % LYRIC_FONTS.length]}'`);
  }
  if (result && !result.synced) box.append(el('div', { className: 'plain' }, ...result.lines.map((line) => el('p', { textContent: line.text }))));
  render();
}

// Lyrics carry a time per line only, so words share the line's time by length.
function drawLine(index) {
  const line = lyrics.lines[index];
  const words = (line.text || '♪').split(/\s+/);
  const length = words.join(' ').length;
  const end = lyrics.lines[index + 1]?.time ?? line.time + 4000;
  const speed = Math.min((end - line.time) * 0.75, length * 75) / length;
  let at = line.time - position();
  const node = el('div', { className: 'line' }, ...words.map((word) => {
    const span = el('span', { className: 'word', textContent: word });
    span.style.animationDelay = `${Math.round(at)}ms`;
    at += (word.length + 1) * speed;
    return span;
  }));
  const longest = Math.max(...words.map((word) => word.length));
  node.style.setProperty('--size', Math.min(17, 66 / Math.sqrt(length), 125 / longest).toFixed(2));
  return node;
}

function followLyrics() {
  clearTimeout(lineTimer);
  if (!lyrics?.synced || !prefs.lyrics || prefs.compact || document.hidden) return;
  const at = position();
  const index = activeLine(lyrics.lines, at);
  if (index !== shownLine) {
    shownLine = index;
    const past = lyrics.lines[index - 1]?.text;
    $('lyrics').replaceChildren(...(index < 0 ? [] : [past ? el('div', { className: 'line past', textContent: past }) : null, drawLine(index)].filter(Boolean)));
  }
  const next = lyrics.lines[index + 1];
  if (next && !now.paused) lineTimer = setTimeout(followLyrics, Math.max(50, next.time - at));
}

// --- Wallpaper ---

let wallpaperTimer;
let releaseTimer;
let released = false;
// What came of the search for this song: '', 'none', 'unreachable' or 'broken'.
let videoResult = '';

// Says why there is no video, so a missing one is not a riddle.
function videoNote() {
  if (!now.track || $('wallpaper').src) return '';
  if (calm.matches) return 'No video: Windows is set to less motion';
  if (videoResult === 'broken') return 'This video cannot be played';
  if (!prefs.wallpaper) return 'Music videos are off';
  if (wrongVideos.has(now.track.uri)) return 'Video removed for this song';
  return { none: 'No music video found', unreachable: 'Music videos cannot be reached' }[videoResult] ?? '';
}

function clearWallpaper() {
  clearTimeout(wallpaperTimer);
  setFilmed(false);
}

// Plays the song's own music video; without one, the moving cover stays visible.
function loadWallpaper(track) {
  clearWallpaper();
  now.ownVideo = false;
  videoResult = '';
  const wanted = track && !calm.matches;
  // Waiting lets the old video fade out and skips downloads while someone jumps through songs.
  wallpaperTimer = setTimeout(async () => {
    const video = $('wallpaper');
    video.removeAttribute('src');
    video.load();
    render();
    if (!wanted) return;
    released = document.hidden;
    if (released) return;
    try {
      const query = songQuery(track);
      query.set('uri', track.uri);
      // Your own video always plays; Apple is asked only when music videos are on.
      if (prefs.wallpaper && !wrongVideos.has(track.uri)) query.set('search', '1');
      const { url, own } = await local(`wallpaper?${query}`);
      if (now.track !== track) return;
      now.ownVideo = own;
      if (url) video.src = url;
      else videoResult = 'none';
      render();
    } catch (error) {
      console.warn(error.message);
      if (now.track !== track) return;
      videoResult = 'unreachable';
      render();
    }
  }, 900);
}

// --- Mini player: a small window that stays above other programs ---

let mini;

async function openMini() {
  if (mini) return mini.close();
  const opened = await window.documentPictureInPicture.requestWindow({ width: 380, height: 150 });
  mini = opened;
  const page = opened.document;
  page.title = 'Lanternfish';
  for (const file of ['fonts.css', 'style.css']) page.head.append(el('link', { rel: 'stylesheet', href: `${location.origin}/${file}` }));
  page.body.className = 'mini';
  const button = (name, id, action) => {
    const node = el('button', { className: 'icon' });
    node.setAttribute('aria-label', name);
    node.append($(id).querySelector('svg').cloneNode(true));
    node.addEventListener('click', guard(action));
    return node;
  };
  const playButton = button('Play or pause', 'toggle', toggle);
  playButton.id = 'toggle';
  page.body.append(
    el('img', { id: 'mini-art', alt: '' }),
    el('div', { className: 'mini-side' }, names('', ''),
      el('div', { className: 'mini-buttons' }, button('Previous', 'previous', () => player.previousTrack()), playButton, button('Next', 'next', () => player.nextTrack()))),
    el('p', { id: 'mini-line' }),
  );
  // This window keeps its own clock, because the big one may be minimised.
  opened.setInterval(drawMini, 400);
  opened.addEventListener('pagehide', () => { mini = undefined; });
  return drawMini();
}

function drawMini() {
  if (!mini) return;
  const page = mini.document;
  const { track } = now;
  const set = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  page.documentElement.style.cssText = document.documentElement.style.cssText;
  page.body.classList.toggle('playing', Boolean(track) && !now.paused);
  set(page.querySelector('.names strong'), track?.name ?? 'Not Playing');
  set(page.querySelector('.names span'), track?.artists.join(', ') ?? '');
  const art = track ? pickImage(track.images, 300) : undefined;
  if (page.getElementById('mini-art').getAttribute('src') !== (art ?? null)) setImage(page.getElementById('mini-art'), art);
  const line = prefs.lyrics && lyrics?.synced ? lyrics.lines[activeLine(lyrics.lines, position())]?.text : '';
  set(page.getElementById('mini-line'), line ?? '');
}

// --- Library ---

const message = (text) => el('p', { className: 'message', textContent: text });

const playlistDetail = (item) => {
  const total = item.items?.total ?? item.tracks?.total;
  return [item.owner?.display_name, total != null && `${total} ${total === 1 ? 'song' : 'songs'}`].filter(Boolean).join(' · ');
};

function pill(text, action) {
  const button = el('button', { className: 'pill', textContent: text });
  button.addEventListener('click', guard(action));
  return button;
}

async function shufflePlay(body, total) {
  await play({ ...body, ...(total && { offset: { position: Math.floor(Math.random() * total) } }) });
  await spotify(`/me/player/shuffle?state=true&device_id=${encodeURIComponent(deviceId)}`, { method: 'PUT' });
}

function heading(item, detail, total) {
  const art = picture(item.images, 200);
  art.classList.add('art');
  const body = { context_uri: item.uri };
  return el('div', { className: 'heading' }, art,
    el('div', { className: 'about' }, el('h1', { textContent: item.name }), el('p', { textContent: detail }),
      el('div', { className: 'actions' }, pill('Play', () => play(body)), pill('Shuffle', () => shufflePlay(body, total)))));
}

function filterBox(list, label) {
  const input = el('input', { className: 'filter', type: 'text', placeholder: label, autocomplete: 'off', spellcheck: false });
  input.setAttribute('aria-label', label);
  input.addEventListener('input', () => {
    list.dataset.filter = input.value.trim().toLowerCase();
    list.dispatchEvent(new Event('filter'));
  });
  return input;
}

// Loads the next page once the end of the list comes near. While filtering, this goes on until enough songs match.
async function paged(list, path, add, emptyText) {
  let next = path;
  let busy = false;
  const end = el('div', { className: 'message' });
  list.after(end);
  const watch = () => { observer.unobserve(end); observer.observe(end); };
  function sift() {
    const { filter = '' } = list.dataset;
    let shown = 0;
    for (const node of list.children) {
      node.hidden = !node.textContent.toLowerCase().includes(filter);
      if (!node.hidden) shown += 1;
    }
    if (next) watch();
    else end.textContent = shown ? '' : list.childElementCount ? 'Nothing matches.' : emptyText;
  }
  async function load() {
    if (busy || !next) return;
    busy = true;
    end.textContent = 'Loading…';
    try {
      const page = await spotify(next);
      if (!list.isConnected) return;
      list.append(...page.items.map(add).filter(Boolean));
      next = page.next?.replace(API, '') ?? null;
      end.textContent = '';
      if (!next) observer.disconnect();
      sift();
    } catch (error) {
      observer.disconnect();
      const again = el('button', { textContent: 'Loading failed. Try again' });
      again.addEventListener('click', () => observer.observe(end));
      end.replaceChildren(again);
      throw error;
    } finally {
      busy = false;
    }
  }
  const observer = new IntersectionObserver(([entry]) => {
    if (!list.isConnected) observer.disconnect();
    else if (entry.isIntersecting) guard(load)();
  }, { root: list.parentElement, rootMargin: '600px' });
  list.addEventListener('filter', sift);
  observer.observe(end);
}

// Fill a list with songs; used by the library and by the list beside the player.
const lists = {
  liked(list) {
    const uris = [];
    return paged(list, `/me/tracks?limit=${PAGE}`, ({ track }) => {
      const index = uris.push(track.uri) - 1;
      return queueable(row(track, track.album.images, () => play({ uris: uris.slice(index, index + 100) })), track);
    }, 'You have not saved any songs yet.');
  },
  album(list, album) {
    return paged(list, `/albums/${album.uri.split(':')[2]}/tracks?limit=${PAGE}`,
      (track) => queueable(row(track, album.images, () => play({ context_uri: album.uri, offset: { uri: track.uri } })), track), 'This album is empty.');
  },
  async playlist(list, playlist) {
    try {
      await spotify(`/playlists/${playlist.id}/items?limit=1`);
    } catch (error) {
      if (error.status !== 403 && error.status !== 404) throw error;
      list.append(message('Spotify does not show the songs of this playlist to other apps, but it can still play it.'), pill('Play', () => play({ context_uri: playlist.uri })));
      return;
    }
    if (!list.isConnected) return;
    await paged(list, `/playlists/${playlist.id}/items?limit=${PAGE}`, (entry) => {
      const track = entry.item ?? entry.track;
      return track?.type === 'track' && !track.is_local
        ? queueable(row(track, track.album.images, () => play({ context_uri: playlist.uri, offset: { uri: track.uri } })), track) : null;
    }, 'This playlist is empty.');
  },
};

const playlistTile = (item) => pinnable(tile(item, playlistDetail(item), () => show('playlist', item)), item);
const albumTile = (album) => tile(album, byline(album), () => show('album', album));

const views = {
  playlists(view) {
    const grid = el('div', { className: 'grid' });
    view.append(filterBox(grid, 'Filter playlists'), grid);
    return listPlaylists(grid, playlistTile);
  },
  liked(view) {
    const list = el('div');
    view.append(filterBox(list, 'Filter songs'), list);
    return lists.liked(list);
  },
  albums(view) {
    const grid = el('div', { className: 'grid' });
    view.append(filterBox(grid, 'Filter albums'), grid);
    return paged(grid, `/me/albums?limit=${PAGE}`, ({ album }) => albumTile(album), 'You have not saved any albums yet.');
  },
  album(view, album) {
    const list = el('div');
    view.append(heading(album, byline(album), album.total_tracks), list);
    return lists.album(list, album);
  },
  playlist(view, playlist) {
    const list = el('div');
    const top = heading(playlist, playlistDetail(playlist), playlist.items?.total ?? playlist.tracks?.total);
    top.querySelector('.actions').append(pinButton(playlist));
    view.append(top, filterBox(list, 'Filter this playlist'), list);
    return lists.playlist(list, playlist);
  },
  async artist(view, { uri, name }) {
    const id = uri.split(':')[2];
    const [artist, found] = await Promise.all([
      spotify(`/artists/${id}`),
      spotify(`/search?${new URLSearchParams({ q: `artist:"${name}"`, type: 'track', limit: 10 })}`),
    ]);
    if (!view.isConnected) return;
    const top = heading(artist, 'Artist');
    top.querySelector('.art').classList.add('circle');
    view.append(top);
    const songs = (found.tracks?.items ?? []).filter((track) => track?.artists.some((other) => other.uri === uri));
    if (songs.length) {
      view.append(el('h2', { textContent: 'Songs' }), el('div', {}, ...songs.map((track, index) => queueable(
        row(track, track.album.images, () => play({ uris: songs.slice(index).map((song) => song.uri) })), track))));
    }
    const grid = el('div', { className: 'grid' });
    view.append(el('h2', { textContent: 'Albums and singles' }), grid);
    await paged(grid, `/artists/${id}/albums?include_groups=album,single`, (album) => tile(album, (album.release_date ?? '').slice(0, 4), () => show('album', album)), 'No albums found.');
  },
  async search(view, query) {
    const result = await spotify(`/search?${new URLSearchParams({ q: query, type: 'track,artist,album,playlist', limit: 10 })}`);
    if (!view.isConnected) return;
    const clean = (group) => (result[group]?.items ?? []).filter(Boolean);
    const songs = clean('tracks');
    const tiles = {
      Songs: songs.map((track, index) => queueable(tile({ name: track.name, images: track.album.images }, byline(track), () => play({ uris: songs.slice(index).map((song) => song.uri) })), track)),
      Artists: clean('artists').map((artist) => tile(artist, 'Artist', () => show('artist', artist), 'artist')),
      Albums: clean('albums').map(albumTile),
      Playlists: clean('playlists').map(playlistTile),
    };
    for (const [title, nodes] of Object.entries(tiles)) if (nodes.length) view.append(el('h2', { textContent: title }), el('div', { className: 'grid' }, ...nodes));
    if (!view.childElementCount) view.append(message('Nothing found. Try another spelling.'));
  },
};

// Open views stay in the page, so going back returns to the same spot.
const TABS = ['playlists', 'liked', 'albums'];
let trail = [];

const show = guard(async (name, argument) => {
  const top = trail.at(-1);
  if (top) top.scroll = top.node.scrollTop;
  if (TABS.includes(name) || name === 'search') {
    for (const { node } of trail) node.remove();
    trail = [];
  }
  const node = el('div', { className: 'view' });
  trail.push({ name, node, scroll: 0 });
  $('library-body').append(node);
  syncLibrary();
  await views[name](node, argument);
});

function syncLibrary() {
  const top = trail.at(-1);
  for (const view of trail) view.node.hidden = view !== top;
  if (top) top.node.scrollTop = top.scroll;
  $('library').hidden = !top;
  $('library-back').hidden = trail.length < 2;
  $('library-head').hidden = top?.name === 'search';
  for (const tab of document.querySelectorAll('#library [data-view]')) {
    if (tab.dataset.view === trail[0]?.name) tab.setAttribute('aria-current', 'true');
    else tab.removeAttribute('aria-current');
  }
  setSearching(top?.name === 'search');
}

function goBack() {
  trail.pop().node.remove();
  syncLibrary();
}

function closeLibrary() {
  for (const { node } of trail) node.remove();
  trail = [];
  $('search').value = '';
  syncLibrary();
}

function setSearching(searching) {
  document.body.classList.toggle('searching', searching);
  $('search-form').hidden = !searching;
}

function openSearch() {
  closeLibrary();
  setSearching(true);
  $('search').focus();
}

// --- Controls ---

for (const button of document.querySelectorAll('[data-view]')) {
  button.addEventListener('click', () => {
    show(button.dataset.view);
  });
}
for (const button of document.querySelectorAll('[data-pref]')) {
  button.addEventListener('click', () => {
    const { pref } = button.dataset;
    prefs[pref] = !prefs[pref];
    if (prefs[pref] && ['lyrics', 'list'].includes(pref)) prefs.compact = false;
    store('prefs', prefs);
    shownLine = -1;
    render();
    if (pref === 'wallpaper') loadWallpaper(now.track);
    if (pref === 'wallpaper' && prefs.wallpaper && calm.matches) notify('Windows is set to less motion, so the wallpaper stays still.');
    if (pref === 'lyrics' && prefs.lyrics && now.track && !lyrics) {
      loadLyrics(now.track).then((result) => result ?? notify('No lyrics found for this song.'));
    }
  });
}

on('toggle', 'click', toggle);
on('previous', 'click', () => player.previousTrack());
on('next', 'click', () => player.nextTrack());
on('shuffle', 'click', () => spotify(`/me/player/shuffle?state=${!now.shuffle}&device_id=${encodeURIComponent(deviceId)}`, { method: 'PUT' }));
on('repeat', 'click', () => spotify(`/me/player/repeat?state=${['context', 'track', 'off'][now.repeat]}&device_id=${encodeURIComponent(deviceId)}`, { method: 'PUT' }));
on('reload', 'click', () => (source ? showList(true) : loadQueue()));
$('sources').addEventListener('toggle', (event) => event.newState === 'open' && openSources());
$('library-open').addEventListener('click', () => ($('library').hidden ? show('playlists') : closeLibrary()));
$('library-back').addEventListener('click', goBack);
on('mini-open', 'click', openMini);
$('mini-open').hidden = !('documentPictureInPicture' in window);
on('transfer', 'click', () => {
  player.activateElement();
  return spotify('/me/player', { method: 'PUT', body: { device_ids: [deviceId], play: true } });
});
on('open-album', 'click', () => {
  $('menu').hidePopover();
  return show('album', now.item.album);
});
$('lyrics-box').addEventListener('toggle', (event) => event.newState === 'open' && listLyrics());
$('video-choose').addEventListener('click', () => {
  $('menu').hidePopover();
  $('video-file').click();
});
async function canPlay(file) {
  const video = el('video', { muted: true, preload: 'auto' });
  const url = URL.createObjectURL(file);
  const playable = await new Promise((resolve) => {
    video.oncanplay = () => resolve(video.videoWidth > 0);
    video.onerror = () => resolve(false);
    video.src = url;
  });
  video.removeAttribute('src');
  URL.revokeObjectURL(url);
  return playable;
}
on('video-file', 'change', async () => {
  const { track } = now;
  const [file] = $('video-file').files;
  $('video-file').value = '';
  if (!file || !track) return;
  if (!await canPlay(file)) throw new Error('Edge cannot play this video. Choose another MP4 or WebM file.');
  notify('Saving your video…');
  const response = await fetch(`/api/video?uri=${encodeURIComponent(track.uri)}`, { method: 'PUT', headers: { 'Content-Type': file.type }, body: file });
  if (!response.ok) throw new Error((await response.json()).error);
  notify(calm.matches ? 'Video saved. Windows is set to less motion, so it stays hidden.' : 'Your video now belongs to this song.');
  if (now.track === track) loadWallpaper(track);
});
$('open-artist').addEventListener('click', () => {
  $('menu').hidePopover();
  show('artist', now.item.artists[0]);
});
$('video-wrong').addEventListener('click', () => {
  $('menu').hidePopover();
  const { uri } = now.track;
  if (!wrongVideos.delete(uri)) wrongVideos.add(uri);
  store('wrong-videos', [...wrongVideos]);
  notify(wrongVideos.has(uri) ? 'This video will not return for this song.' : 'Looking for a video…');
  loadWallpaper(now.track);
});
on('video-remove', 'click', async () => {
  $('menu').hidePopover();
  // The file must be let go before it can be deleted.
  $('wallpaper').removeAttribute('src');
  $('wallpaper').load();
  await local('video/remove', { uri: now.track.uri });
  loadWallpaper(now.track);
});
on('save', 'click', async () => {
  const { track } = now;
  const saved = $('save').getAttribute('aria-pressed') === 'true';
  setSaved(!saved);
  try {
    await spotify(`/me/library?uris=${encodeURIComponent(track.uri)}`, { method: saved ? 'DELETE' : 'PUT' });
  } catch (error) {
    if (now.track === track) setSaved(saved);
    throw error;
  }
});

$('seek').addEventListener('input', () => {
  seeking = true;
  fill($('seek'));
  $('elapsed').textContent = formatTime($('seek').value);
});
on('seek', 'change', () => {
  seeking = false;
  return seek(Number($('seek').value));
});
$('volume').value = stored.volume ?? 0.6;
fill($('volume'));
on('volume', 'input', () => {
  fill($('volume'));
  return player?.setVolume(Number($('volume').value));
});
$('volume').addEventListener('change', () => store('volume', Number($('volume').value)));

$('wallpaper').addEventListener('canplay', () => setFilmed(true));
$('wallpaper').addEventListener('error', () => {
  setFilmed(false);
  $('wallpaper').removeAttribute('src');
  videoResult = 'broken';
  render();
});

let searchTimer;
function search() {
  clearTimeout(searchTimer);
  const query = $('search').value.trim();
  if (query) return show('search', query);
  closeLibrary();
  return setSearching(true);
}
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(search, 400);
});
$('search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  search();
});
$('search-open').addEventListener('click', openSearch);
for (const id of ['search-close', 'library-close']) {
  $(id).addEventListener('click', () => {
    clearTimeout(searchTimer);
    closeLibrary();
  });
}
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !document.querySelector(':popover-open')) {
    if (trail.length > 1) goBack();
    else $('library-close').click();
  }
  if (event.target.closest('button, input, a') || $('player').hidden) return;
  if (event.key === '/') {
    event.preventDefault();
    openSearch();
  }
  if (event.code === 'Space' && now.track) {
    event.preventDefault();
    guard(toggle)();
  }
});
document.addEventListener('visibilitychange', () => {
  shownLine = -1;
  syncTimers();
  // A video nobody sees still takes memory, so it goes after a moment and returns with the window.
  clearTimeout(releaseTimer);
  if (document.hidden) {
    releaseTimer = setTimeout(() => {
      if (!$('wallpaper').src) return;
      released = true;
      setFilmed(false);
      $('wallpaper').removeAttribute('src');
      $('wallpaper').load();
    }, 5000);
  } else if (released) {
    released = false;
    loadWallpaper(now.track);
  }
  // Songs may have been queued elsewhere in the meantime.
  if (!document.hidden && !$('player').hidden) refreshQueue(0);
});
calm.addEventListener('change', () => {
  loadWallpaper(now.track);
  syncTimers();
});

// --- Start ---

function showSetup(status) {
  player?.disconnect();
  $('player').hidden = true;
  $('setup').hidden = false;
  $('redirect').textContent = status.redirectUri ?? '';
  $('client-id').value = status.clientId ?? '';
}

on('login-form', 'submit', async (event) => {
  event.preventDefault();
  location.href = (await local('login', { clientId: $('client-id').value.trim() })).url;
});
on('logout', 'click', async () => {
  $('menu').hidePopover();
  showSetup(await local('logout', {}));
});

let failures = [];
function onPlaybackError({ message }) {
  console.warn('Spotify:', message);
  failures = [...failures, { uri: now.track?.uri, at: Date.now() }].slice(-5);
  if (spotifyIsDown(failures, Date.now())) notify('Spotify seems unable to deliver songs right now. Try again later.');
  else notify(now.track ? `Spotify could not play “${now.track.name}”. Try it again or pick another song.` : 'Spotify could not play this song.');
}

async function connect() {
  await new Promise((resolve, reject) => {
    window.onSpotifyWebPlaybackSDKReady = resolve;
    document.head.append(el('script', { src: SDK, onerror: () => reject(new Error('Spotify cannot be reached. Check your internet and restart the player.')) }));
  });
  player = new window.Spotify.Player({
    name: 'Lanternfish',
    volume: Number($('volume').value),
    enableMediaSession: true,
    getOAuthToken: guard(async (callback) => callback((await local('token')).token)),
  });
  player.addListener('ready', ({ device_id: id }) => {
    deviceId = id;
    $('transfer').disabled = false;
  });
  player.addListener('not_ready', () => {
    deviceId = undefined;
    $('transfer').disabled = true;
    notify('Connection to Spotify lost. The player is trying again.');
  });
  player.addListener('player_state_changed', onState);
  player.addListener('initialization_error', () => notify('Edge cannot play protected music on this computer.'));
  player.addListener('authentication_error', () => notify('Spotify does not accept your login. Log out and in again.'));
  player.addListener('account_error', () => notify('Playback needs Spotify Premium.'));
  player.addListener('playback_error', onPlaybackError);
  player.addListener('autoplay_failed', () => notify('Edge blocked automatic playback. Press play.'));
  if (!await player.connect()) throw new Error('Connecting to Spotify failed.');
}

guard(async () => {
  const problem = new URLSearchParams(location.search).get('error');
  if (problem) {
    notify(problem);
    history.replaceState(null, '', '/');
  }
  new EventSource('/api/alive');
  const status = await local('status');
  if (!status.loggedIn) {
    showSetup(status);
    return;
  }
  $('player').hidden = false;
  render();
  showList();
  refreshQueue(0);
  await connect();
})();
