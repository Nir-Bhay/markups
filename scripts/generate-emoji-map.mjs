import { gemoji } from 'gemoji';
import fs from 'fs';

const map = {};
for (const entry of gemoji) {
  if (!entry || !Array.isArray(entry.names)) continue;
  for (const name of entry.names) {
    const key = String(name || '').trim();
    if (key && entry.emoji && !Object.prototype.hasOwnProperty.call(map, key)) map[key] = entry.emoji;
  }
}

const out = '// Generated from gemoji (GitHub emoji data). Do not edit by hand.\n// Regenerate with: node scripts/generate-emoji-map.mjs\nexport const emojiMap = ' + JSON.stringify(map) + ';\n';
fs.writeFileSync('src/utils/emoji-shortcodes-data.js', out);
console.log('emoji shortcodes:', Object.keys(map).length, 'bytes:', out.length);

