import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const KNOWN = {
  prefs: isObject,
  'lyric-choices': isObject,
  pins: Array.isArray,
  'wrong-videos': Array.isArray,
  volume: (value) => typeof value === 'number' && value >= 0 && value <= 1,
};

// What the listener set in the player, kept in the user folder so it does not depend on an Edge profile.
export function createPreferences({ folder }) {
  const file = path.join(folder, 'preferences.json');

  function read() {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    }
    try {
      const saved = JSON.parse(text);
      if (isObject(saved)) return saved;
    } catch { /* Handled below, like any other damaged file. */ }
    // Set aside instead of overwritten, so nothing is lost for good.
    renameSync(file, path.join(folder, 'preferences.damaged.json'));
    return {};
  }

  return {
    read,
    save(change) {
      if (!isObject(change) || !Object.entries(change).every(([key, value]) => Object.hasOwn(KNOWN, key) && KNOWN[key](value))) {
        throw Object.assign(new Error('Unknown setting'), { status: 400 });
      }
      const next = { ...read(), ...change };
      mkdirSync(folder, { recursive: true });
      // Renaming replaces the file in one step, so a crash never leaves half a file.
      writeFileSync(`${file}.part`, JSON.stringify(next, null, 2));
      renameSync(`${file}.part`, file);
      return {};
    },
  };
}
