import { spawn } from 'node:child_process';
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Auth } from './auth.js';
import { createLyrics, createVideoStore, createWallpaper } from './media.js';
import { createPreferences } from './preferences.js';

export const PORT = 43871;
const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/fonts.css': ['fonts.css', 'text/css; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/util.js': ['util.js', 'text/javascript; charset=utf-8'],
};
const FONTS = new Set(readdirSync(path.join(WEB, 'fonts')).filter((name) => name.endsWith('.woff2')));
const CSP = [
  "default-src 'none'",
  "script-src 'self' https://sdk.scdn.co",
  'frame-src https://sdk.scdn.co',
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' https: data:",
  "media-src 'self' blob: https://*.itunes.apple.com",
  "connect-src 'self' https://*.spotify.com wss://*.spotify.com https://*.scdn.co https://*.spotifycdn.com",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

async function readBody(request) {
  if (request.headers['content-type'] !== 'application/json') throw new Error('Expected JSON');
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 1_000_000) throw new Error('Request too large');
  }
  return JSON.parse(text);
}

// Video players ask for pieces of a file, so ranges are needed.
async function sendVideo(request, response, file) {
  const { size } = await stat(file);
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end) return response.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
  response.writeHead(range ? 206 : 200, {
    'Content-Type': file.endsWith('.webm') ? 'video/webm' : 'video/mp4',
    'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes',
    ...(range && { 'Content-Range': `bytes ${start}-${end}/${size}` }),
  });
  const stream = createReadStream(file, { start, end });
  stream.on('error', () => response.destroy());
  response.on('close', () => stream.destroy());
  return stream.pipe(response);
}

export function createServer({ port = PORT, auth, lyrics, videos, wallpaper, preferences, transform = (_name, body) => body, onIdle }) {
  const host = `127.0.0.1:${port}`;
  let windows = 0;
  let idleTimer;

  function trackWindow(response) {
    windows += 1;
    clearTimeout(idleTimer);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(': open\n\n');
    response.on('close', () => {
      windows -= 1;
      if (windows > 0 || !onIdle) return;
      // The window leaves this page while Spotify shows its login screen.
      idleTimer = setTimeout(onIdle, auth.loginPending ? 10 * 60_000 : 15_000);
    });
  }

  const song = (query) => ({
    artist: query.get('artist'), title: query.get('title'), album: query.get('album'), duration: Number(query.get('duration')),
  });
  const routes = {
    'GET /api/status': () => auth.status(),
    'GET /api/preferences': () => preferences.read(),
    'POST /api/preferences': (_query, body) => preferences.save(body),
    'GET /api/token': async () => ({ token: await auth.getAccessToken() }),
    'GET /api/lyrics': (query) => lyrics.find({ ...song(query), id: Number(query.get('id')) || undefined }),
    'GET /api/lyrics/options': (query) => lyrics.options(song(query)),
    'GET /api/wallpaper': async (query) => {
      const own = await videos.find(query.get('uri'));
      return { own: Boolean(own), url: own ?? (query.get('search') === '1' ? await wallpaper(song(query)) : null) };
    },
    'POST /api/video/remove': (_query, body) => videos.remove(body.uri),
    'POST /api/login': (_query, body) => ({ url: auth.startLogin(body.clientId) }),
    'POST /api/logout': () => auth.logout(),
  };

  return http.createServer(async (request, response) => {
    const url = new URL(request.url, `http://${host}`);
    response.setHeader('Content-Security-Policy', CSP);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    const json = (status, body) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body ?? null));

    // Host check stops DNS rebinding; fetch metadata stops other sites from reading tokens.
    if (request.headers.host !== host) return json(403, { error: 'No access' });
    try {
      if (url.pathname === '/callback') {
        let target = '/';
        try {
          await auth.finishLogin(url.searchParams);
        } catch (error) {
          target = `/?error=${encodeURIComponent(error.message)}`;
        }
        return response.writeHead(302, { Location: target }).end();
      }
      if (url.pathname.startsWith('/api/')) {
        if (request.headers['sec-fetch-site'] !== 'same-origin') return json(403, { error: 'No access' });
        if (url.pathname === '/api/alive') return trackWindow(response);
        if (request.method === 'PUT' && url.pathname === '/api/video') {
          await videos.save(url.searchParams.get('uri'), request.headers['content-type'], request);
          return json(200, {});
        }
        const route = routes[`${request.method} ${url.pathname}`];
        if (!route) return json(404, { error: 'Unknown' });
        return json(200, await route(url.searchParams, request.method === 'POST' ? await readBody(request) : undefined));
      }
      const video = /^\/videos\/([A-Za-z0-9]{22}\.(?:mp4|webm))$/.exec(url.pathname)?.[1];
      if (video) {
        if (request.headers['sec-fetch-site'] !== 'same-origin') return json(403, { error: 'No access' });
        return await sendVideo(request, response, path.join(videos.folder, video));
      }
      const font = url.pathname.replace('/fonts/', '');
      if (FONTS.has(font)) return response.writeHead(200, { 'Content-Type': 'font/woff2' }).end(await readFile(path.join(WEB, 'fonts', font)));
      const file = FILES[url.pathname];
      if (!file) return json(404, { error: 'Unknown' });
      const body = transform(file[0], await readFile(path.join(WEB, file[0]), 'utf8'));
      return response.writeHead(200, { 'Content-Type': file[1] }).end(body);
    } catch (error) {
      if (response.headersSent) return response.destroy();
      return json(error.status || (error.code === 'ENOENT' ? 404 : 500), { error: error.message });
    }
  });
}

function serve() {
  const folder = path.join(os.homedir(), '.spotify-player');
  const auth = new Auth({ redirectUri: `http://127.0.0.1:${PORT}/callback` });
  const server = createServer({
    auth,
    lyrics: createLyrics(),
    videos: createVideoStore({ folder: path.join(folder, 'videos') }),
    wallpaper: createWallpaper(),
    preferences: createPreferences({ folder }),
    onIdle: () => process.exit(0),
  });
  server.on('error', (error) => {
    console.error(error.message);
    process.exit(1);
  });
  server.listen(PORT, '127.0.0.1');
}

async function isRunning() {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/`, { signal: AbortSignal.timeout(1000) });
    return (await response.text()).includes('name="application-name" content="Lanternfish"');
  } catch {
    return false;
  }
}

async function launch() {
  if (!await isRunning()) {
    spawn(process.execPath, [fileURLToPath(import.meta.url)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    let tries = 0;
    while (!await isRunning()) {
      if (++tries > 25) throw new Error(`The player does not start. Is port ${PORT} already in use?`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
    .filter(Boolean)
    .map((folder) => path.join(folder, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    .find(existsSync);
  if (!edge) throw new Error('Microsoft Edge not found');
  spawn(edge, [`--app=http://127.0.0.1:${PORT}/`], { detached: true, stdio: 'ignore' }).unref();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--launch')) {
    launch().catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  } else {
    serve();
  }
}
