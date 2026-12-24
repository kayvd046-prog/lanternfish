import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCOPES = [
  'streaming', 'user-read-email', 'user-read-private',
  'user-read-playback-state', 'user-modify-playback-state',
  'user-library-read', 'user-library-modify',
  'playlist-read-private', 'playlist-read-collaborative',
].join(' ');

const failure = (message, status) => Object.assign(new Error(message), { status });

// Windows encrypts for the current user, so a copied settings file is useless elsewhere.
function windowsCrypt(verb, base64) {
  return new Promise((resolve, reject) => {
    const script = `$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security
      $data = [Convert]::FromBase64String([Console]::In.ReadToEnd())
      [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${verb}($data, $null, 'CurrentUser')))`;
    const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 20_000 });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 && output ? resolve(output) : reject(new Error(`Windows encryption failed (${code})`))));
    child.stdin.on('error', reject);
    child.stdin.end(base64);
  });
}

const windowsVault = {
  protect: (text) => windowsCrypt('Protect', Buffer.from(text).toString('base64')),
  unprotect: async (secret) => Buffer.from(await windowsCrypt('Unprotect', secret), 'base64').toString(),
};

export class Auth {
  #file;
  #settings = {};
  #redirectUri;
  #fetch;
  #login;
  #access;
  #refreshing;
  #refreshToken;
  #vault;

  constructor({ redirectUri, folder = path.join(os.homedir(), '.spotify-player'), fetchImpl = fetch, vault = windowsVault }) {
    this.#vault = vault;
    this.#redirectUri = redirectUri;
    this.#fetch = fetchImpl;
    this.#file = path.join(folder, 'settings.json');
    mkdirSync(folder, { recursive: true });
    try {
      this.#settings = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('Settings cannot be read:', error.message);
    }
  }

  get loginPending() { return Boolean(this.#login); }

  status() {
    const { clientId = '', refreshToken, protectedToken } = this.#settings;
    return { clientId, loggedIn: Boolean(this.#refreshToken || protectedToken || refreshToken), redirectUri: this.#redirectUri };
  }

  logout() {
    this.#access = undefined;
    this.#refreshToken = undefined;
    this.#save({ refreshToken: undefined, protectedToken: undefined });
    return this.status();
  }

  startLogin(clientId) {
    if (!/^[0-9a-f]{32}$/i.test(clientId ?? '')) throw failure('A Client ID has 32 characters: digits and the letters a to f.', 400);
    const verifier = crypto.randomBytes(64).toString('base64url');
    const state = crypto.randomBytes(24).toString('base64url');
    this.#login = { clientId, verifier, state };
    const url = new URL('https://accounts.spotify.com/authorize');
    url.search = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: this.#redirectUri,
      scope: SCOPES,
      state,
      code_challenge_method: 'S256',
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    });
    return url.toString();
  }

  async finishLogin(query) {
    const login = this.#login;
    if (!login || query.get('state') !== login.state) throw failure('This login attempt has expired. Try again.', 400);
    this.#login = undefined;
    if (!query.get('code')) throw failure('Login was cancelled.', 400);
    this.logout();
    this.#save({ clientId: login.clientId });
    await this.#requestToken({
      grant_type: 'authorization_code',
      code: query.get('code'),
      redirect_uri: this.#redirectUri,
      client_id: login.clientId,
      code_verifier: login.verifier,
    });
  }

  async getAccessToken() {
    if (this.#access && this.#access.expiresAt - Date.now() > 60_000) return this.#access.token;
    // Refresh tokens can rotate, so parallel callers must share one request.
    this.#refreshing ??= this.#loadToken()
      .then((token) => this.#requestToken({ grant_type: 'refresh_token', refresh_token: token, client_id: this.#settings.clientId }))
      .finally(() => { this.#refreshing = undefined; });
    await this.#refreshing;
    return this.#access.token;
  }

  async #requestToken(form) {
    const response = await this.#fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (body.error === 'invalid_grant') {
        this.logout();
        throw failure('Your Spotify login has expired. Log in again.', 401);
      }
      throw failure(`Spotify refused access (${response.status}): ${body.error_description || body.error || 'unknown'}`, 502);
    }
    this.#access = { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    if (body.refresh_token) await this.#storeToken(body.refresh_token);
  }

  async #loadToken() {
    if (this.#refreshToken) return this.#refreshToken;
    const { refreshToken, protectedToken } = this.#settings;
    if (refreshToken) {
      // Saved by a version that did not encrypt yet.
      await this.#storeToken(refreshToken);
      return refreshToken;
    }
    if (!protectedToken) throw failure('Not logged in', 401);
    try {
      this.#refreshToken = await this.#vault.unprotect(protectedToken);
    } catch (error) {
      console.error(error.message);
      throw failure('Your saved login cannot be read. Log in again.', 401);
    }
    return this.#refreshToken;
  }

  async #storeToken(token) {
    this.#refreshToken = token;
    try {
      const protectedToken = await this.#vault.protect(token);
      // A logout may have happened in the meantime.
      if (this.#refreshToken === token) this.#save({ protectedToken, refreshToken: undefined });
    } catch (error) {
      console.error('Login is kept for this session only:', error.message);
    }
  }

  #save(change) {
    this.#settings = { ...this.#settings, ...change };
    writeFileSync(this.#file, JSON.stringify(this.#settings, null, 2), { mode: 0o600 });
  }
}
