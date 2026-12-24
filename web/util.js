export function formatTime(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

// Index of the last line that has started, or -1 before the first line.
export function activeLine(lines, position) {
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (lines[middle].time <= position) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

export function hslToRgb(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const channel = (n) => {
    const k = (n + h * 12) % 12;
    return Math.round((l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255);
  };
  return [channel(0), channel(8), channel(4)];
}

function rgbToHsl(r, g, b) {
  const [red, green, blue] = [r / 255, g / 255, b / 255];
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const l = (max + min) / 2;
  const delta = max - min;
  if (!delta) return [0, 0, l];
  const s = delta / (1 - Math.abs(2 * l - 1));
  let h;
  if (max === red) h = ((green - blue) / delta + 6) % 6;
  else if (max === green) h = (blue - red) / delta + 2;
  else h = (red - green) / delta + 4;
  return [h / 6, s, l];
}

export function luminance(rgb) {
  const [r, g, b] = rgb.map((value) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

function shade(h, s, start, step, accept) {
  let l = start;
  while (l > 0.02 && l < 0.98 && !accept(hslToRgb(h, s, l))) l += step;
  return hslToRgb(h, s, l);
}

// Turns RGBA cover pixels into dark backgrounds, a readable accent, and two vivid colours for the edge light.
export function pickColors(pixels) {
  const bins = Array.from({ length: 18 }, () => ({ weight: 0, x: 0, y: 0, s: 0 }));
  let grey = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const [h, s, l] = rgbToHsl(pixels[i], pixels[i + 1], pixels[i + 2]);
    const strength = s * (1 - Math.abs(2 * l - 1));
    if (strength < 0.08) { grey += 1; continue; }
    const bin = bins[Math.min(17, Math.floor(h * 18))];
    bin.weight += strength;
    bin.x += Math.cos(h * 2 * Math.PI) * strength;
    bin.y += Math.sin(h * 2 * Math.PI) * strength;
    bin.s += s * strength;
  }
  const ranked = bins.filter((bin) => bin.weight).sort((a, b) => b.weight - a.weight);
  const colorless = !ranked.length || grey / (pixels.length / 4) > 0.97;
  const tone = (bin) => ({ h: (Math.atan2(bin.y, bin.x) / (2 * Math.PI) + 1) % 1, s: bin.s / bin.weight });
  const first = colorless ? { h: 0, s: 0 } : tone(ranked[0]);
  const second = colorless || !ranked[1] || ranked[1].weight < ranked[0].weight * 0.08 ? first : tone(ranked[1]);

  const white = [255, 255, 255];
  const base = shade(first.h, Math.min(first.s, 0.6), 0.26, -0.01, (rgb) => contrast(rgb, white) >= 10);
  const glow = shade(second.h, Math.min(second.s, 0.65), 0.4, -0.01, (rgb) => contrast(rgb, white) >= 7.5);
  const accent = shade(second.h, Math.min(second.s, 0.85), 0.7, 0.01, (rgb) => contrast(rgb, base) >= 4.5 && contrast(rgb, glow) >= 4.5);
  const vivid = ({ h, s }) => hslToRgb(h, colorless ? 0 : Math.max(0.75, s), colorless ? 0.8 : 0.58);
  return { base, glow, accent, edge: [vivid(first), vivid(second)] };
}

// Spotify only says "Playback error". One song failing is about that song; several songs, or one song
// again and again, point to Spotify itself. Failures are { uri, at }, with at in milliseconds.
export function spotifyIsDown(failures, at) {
  const recent = failures.filter((failure) => at - failure.at < 2 * 60_000);
  return recent.length >= 3 || new Set(recent.map((failure) => failure.uri)).size >= 2;
}
