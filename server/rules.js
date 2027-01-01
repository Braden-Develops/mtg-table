// The game's Comprehensive Rules, for the quick reference at the table (public/rules.js).
//
// The rules are Wizards of the Coast's text, so they are not kept in this repository: the server
// downloads the current text file from Wizards (the link is on their rules page and changes with
// every release), cuts it into rules and glossary entries, and keeps that in data/rules.json. It
// looks for a newer release once a week. Players get the whole lot once and search it in their
// own browser.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DATA_DIR } from '../scripts/lib.js';

const FILE = path.join(DATA_DIR, 'rules.json');
const PAGE = 'https://magic.wizards.com/en/rules';
const UA = 'Mozilla/5.0 (compatible; mtg-table rules reference)';
const WEEK = 7 * 24 * 3600_000;
const RETRY = 6 * 3600_000;

let current = null; // { url, effective, fetchedAt, rules: [{ n, t, x? }], glossary: [{ n, t }] }
let packed = null; // { gzip, etag }
let tried = 0;
let loading = null;

async function get(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).host}`);
  return res.text();
}

// The rules page names the current text file, e.g. ".../downloads/MagicCompRules 20261106.txt".
async function findUrl() {
  const page = (await get(PAGE)).replace(/\\u002F/gi, '/');
  const m = page.match(/https:\/\/media\.wizards\.com\/[^"'<>\\]*?MagicCompRules[^"'<>\\]*?\.txt/i);
  if (!m) throw new Error('no link to the rules text on the rules page');
  return m[0].replace(/ /g, '%20');
}

// The file: a title, "These rules are effective as of ...", a contents list, the numbered rules,
// the glossary and the credits. "Glossary" and "Credits" each stand alone on a line twice: in the
// contents and where the part starts.
export function parseRules(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim());
  const effective = (lines.find((l) => /^These rules are effective as of/i.test(l)) || '').replace(/^These rules are effective as of\s*/i, '').replace(/\.$/, '');
  const at = (word) => lines.reduce((found, l, i) => (l === word ? [...found, i] : found), []);
  const glossaryAt = at('Glossary');
  const creditsAt = at('Credits');
  if (glossaryAt.length < 2 || creditsAt.length < 2) throw new Error('the rules text is not laid out as expected');
  const rules = [];
  for (const line of lines.slice(creditsAt[0] + 1, glossaryAt[1])) {
    if (!line) continue;
    // "1. Game Concepts", "100. General", "100.1. These rules ...", "100.1a A two-player game ..."
    const m = line.match(/^(\d{1,3}(?:\.\d+[a-z]?)?)\.? +(.+)$/);
    if (m && (/^\d{1,3}\.$/.test(line.split(' ')[0]) || m[1].includes('.'))) rules.push({ n: m[1], t: m[2] });
    else if (rules.length) (rules.at(-1).x ??= []).push(line); // an example, or a list under the rule
  }
  const glossary = [];
  let entry = null;
  for (const line of lines.slice(glossaryAt[1] + 1, creditsAt[1])) {
    if (!line) { entry = null; continue; }
    if (!entry) { entry = { n: line, t: '' }; glossary.push(entry); } else entry.t += (entry.t ? '\n' : '') + line;
  }
  if (rules.length < 1000 || glossary.length < 100) throw new Error('the rules text is not laid out as expected');
  return { effective, rules, glossary: glossary.filter((g) => g.t) };
}

function use(data) {
  current = data;
  const body = Buffer.from(JSON.stringify({ effective: data.effective, rules: data.rules, glossary: data.glossary }));
  packed = { gzip: zlib.gzipSync(body), etag: `"${data.url.replace(/[^0-9]/g, '').slice(-8)}-${body.length}"` };
}

async function refresh() {
  tried = Date.now();
  const url = await findUrl();
  if (current?.url === url) {
    current.fetchedAt = Date.now();
  } else {
    const parsed = parseRules(await get(url));
    use({ url, fetchedAt: Date.now(), ...parsed });
    console.log(`Rules: loaded the Comprehensive Rules of ${parsed.effective} (${parsed.rules.length} rules, ${parsed.glossary.length} glossary entries)`);
  }
  fs.writeFile(FILE, JSON.stringify(current), () => {});
}

// The rules as gzipped JSON, or null when they could not be had. Downloads them the first time,
// and looks for a newer release in the background when the copy is a week old.
export async function rulesPack() {
  if (!current) {
    try { use(JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch { /* none yet */ }
  }
  const stale = !current || Date.now() - current.fetchedAt > WEEK;
  if (stale && !loading && Date.now() - tried > (current ? RETRY : 60_000)) {
    loading = refresh().catch((err) => console.warn(`Rules: could not get the rules: ${err.message}`)).finally(() => { loading = null; });
  }
  if (!current && loading) await loading;
  return packed;
}
