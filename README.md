# Lanternfish

An unofficial player for Spotify.

A small Windows player for your own Spotify Premium account. It opens in an Edge app window and plays the music itself, so the Spotify app can stay closed.

- The cover, out of focus, as a slowly moving background; or your own video per song, or the song's music video (off by default)
- The cover in the middle, with the next covers around it once a video plays, and a large clock in the colour of the cover
- A tilted "Continue Playing" list with your Spotify queue; open a playlist in it to pick a song
- Lyrics that appear word by word, with a choice when the first match is wrong
- Edge light that travels around the window and rests when you pause
- A library with playlists, songs and albums, a filter in every list, and search
- No packages to install and no build step: plain JavaScript on Node.js

This project is not affiliated with or endorsed by Spotify or Apple. The look is inspired by [iBaila](https://yomilly.com/ibaila); no code or artwork from it is used.

## Start

You need Windows 11, Microsoft Edge, [Node.js](https://nodejs.org) 22 or newer, and Spotify Premium.

1. Download this repository.
2. Double-click `Start player.cmd`. With `Create shortcut.cmd` you also get Lanternfish in the Start menu, without a command window.
3. The first time, the window explains how to make your own app in the [Spotify dashboard](https://developer.spotify.com/dashboard). Set its Redirect URI to `http://127.0.0.1:43871/callback` and paste the Client ID in the player.
4. Log in with Spotify.

The background process stops 15 seconds after you close the window.

## Controls

| Control | Action |
|---|---|
| Space | Play or pause |
| `/` | Search |
| Esc | Go back, or close search or library |
| Side cover, dot | Bring that song to the middle; click it again to play |
| "Continue Playing" | Open a playlist in the list. Once you play a song, your queue returns |
| Library button above the bar | Browse playlists, songs and albums |
| `+` on a song | Add it to your Spotify queue |
| Mini player button | Small window that stays above other programs, with cover, buttons and the current lyric |
| `…` | Artist, album, wrong video, own video, open in Spotify, log out |

"Choose own video" in the `…` menu links an MP4 or WebM file (up to 500 MB) to the current song. It is copied to `.spotify-player\videos` in your user folder and always plays with that song.

"Wrong video" in the `…` menu keeps a music video from returning for that song.

The round buttons above the bar switch music videos, the edge light and the compact view. When a song has no video, the text beside them says why.

## What goes where

| Service | Receives |
|---|---|
| Spotify | Your login and playback, as with any Spotify app |
| [LRCLIB](https://lrclib.net) | Artist, title, album and length, to find lyrics. Only while lyrics are on |
| Apple's public iTunes search | Artist and title, to find a music video preview. Only when you switch music videos on |

Your Spotify login is encrypted by Windows for your own account and stored in `.spotify-player\settings.json` in your user folder. Programs you run under the same account can still read it. The page itself only gets short-lived tokens, and the local server refuses other websites.

## Limits and terms

- Spotify limits apps in development mode to five users, so everyone needs their own Client ID.
- Spotify's [Developer Policy](https://developer.spotify.com/policy) does not allow syncing its music with video, or combining its streams with content from other services, lyrics included. Apple offers its previews [to promote its store, not for entertainment](https://developer.apple.com/library/archive/documentation/AudioVideo/Conceptual/iTuneSearchAPI/index.html). The video wallpaper and lyrics therefore do not fit these terms. Music videos are off until you switch them on; lyrics are on, and the lyrics button switches them off. Using them is your own decision.
- Not every song has a video or lyrics.
- Spotify does not tell other apps which playlists you pinned there. Pin them again in the player with the pin on a playlist; pins stay on this computer.
- Your settings, pins, lyrics choices and removed videos are in `.spotify-player\preferences.json` in your user folder.
- Spotify does not show other apps the songs in playlists made by other people.

## Development

```
npm test
npm run demo
```

The demo runs the real interface on `http://127.0.0.1:43872` with invented songs, without Spotify.

## Licence

The code is available under the [MIT licence](LICENSE). The typefaces in `web/fonts` have their own licences, listed in [LICENSES.txt](web/fonts/LICENSES.txt).
