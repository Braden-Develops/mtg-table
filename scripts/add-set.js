// Copy a set of custom cards onto this server's data folder, where the table can use them.
//   node scripts/add-set.js <folder with cards.json and out/pngs or pngs> [set-name]
// There is no upload page on purpose: the host curates the cards and runs this by hand.
// On the Oracle server, copy data/custom there (scp -r data/custom <server>:mtg-table/data/).
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './lib.js';

const [from, nameArg] = process.argv.slice(2);
if (!from) {
  console.log('Usage: node scripts/add-set.js <set folder> [set-name]');
  process.exit(1);
}
const name = (nameArg || path.basename(path.resolve(from))).toLowerCase().replace(/[^\w-]+/g, '-');
const cards = path.join(from, 'cards.json');
const pngs = [path.join(from, 'out', 'pngs'), path.join(from, 'pngs')].find((d) => fs.existsSync(d));
if (!fs.existsSync(cards) || !pngs) {
  console.error(`Expected ${cards} and a pngs folder (out/pngs or pngs) next to it.`);
  process.exit(1);
}
const to = path.join(DATA_DIR, 'custom', 'sets', name);
fs.mkdirSync(path.join(to, 'pngs'), { recursive: true });
fs.copyFileSync(cards, path.join(to, 'cards.json'));
let n = 0;
for (const f of fs.readdirSync(pngs)) {
  if (!/^[a-z0-9-]+\.png$/.test(f)) continue;
  fs.copyFileSync(path.join(pngs, f), path.join(to, 'pngs', f));
  n += 1;
}
fs.mkdirSync(path.join(DATA_DIR, 'custom', 'decks'), { recursive: true });
console.log(`Set "${name}": cards.json and ${n} pictures copied to ${to}`);
console.log('Deck lists go in data/custom/decks/<name>.txt, one card per line ("4 Card Name").');
