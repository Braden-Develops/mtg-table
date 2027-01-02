// Custom cards and curated decks. The host puts them in data/custom by hand (see
// scripts/add-set.js); there is deliberately no route that accepts files from a browser.
//
//   data/custom/sets/<set>/cards.json      { name, cards: [{ name, mana, type, text, power, ... }] }
//   data/custom/sets/<set>/pngs/<slug>.png one finished card picture per card
//   data/custom/decks/<deck>.txt           a deck list: "4 Grukk, Flower-Crowned", "20 Forest", ...
//
// A deck list may mix custom cards and real ones: names are looked for in the custom sets first,
// then on Scryfall.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { DATA_DIR } from '../scripts/lib.js';
import { parseDeck } from './decks.js';
import { lookupEntries } from './scryfall.js';

const DIR = path.join(DATA_DIR, 'custom');
const SETS_DIR = path.join(DIR, 'sets');
const DECKS_DIR = path.join(DIR, 'decks');
const THUMBS_DIR = path.join(DIR, '.thumbs');
const THUMB_WIDTH = 420;
const RESCAN_MS = 10_000;

// Card pictures are served at an address nobody can guess instead of behind the invite code: the
// address ends up in the table's shared state (stickers, the board), and an invite code must not.
let key = null;
function imageKey() {
  if (key) return key;
  const file = path.join(DIR, 'key.txt');
  try {
    key = fs.readFileSync(file, 'utf8').trim();
  } catch { /* made below */ }
  if (!/^[0-9a-f]{32}$/.test(key || '')) {
    key = crypto.randomBytes(16).toString('hex');
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(file, key);
  }
  return key;
}
export const CUSTOM_IMAGE = /^\/custom\/[0-9a-f]{32}\/[\w-]{1,60}\/[a-z0-9-]{1,120}(\.s\.webp|\.png)$/;

// The card generator's file names: lower case, every run of other characters becomes one "-".
// The colours of mana a custom card can make, read from its rules text ("{T}: Add {G}.") and,
// for lands, from basic land types in its type line.
function producesOf(typeLine, text) {
  const found = new Set();
  for (const line of text) {
    for (const m of String(line).matchAll(/\badds?\b([^.]*)/gi)) {
      if (/any (one )?color|any type/i.test(m[1])) 'WUBRG'.split('').forEach((c) => found.add(c));
      for (const s of m[1].matchAll(/\{([WUBRGC])\}/g)) found.add(s[1]);
    }
  }
  if (/\bLand\b/.test(typeLine)) {
    for (const [word, c] of [['Plains', 'W'], ['Island', 'U'], ['Swamp', 'B'], ['Mountain', 'R'], ['Forest', 'G']]) if (typeLine.includes(word)) found.add(c);
  }
  return [...found];
}

export const slug = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const lines = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String);

function cmcOf(mana) {
  let n = 0;
  for (const [, sym] of String(mana || '').matchAll(/\{([^}]+)\}/g)) {
    if (/^\d+$/.test(sym)) n += Number(sym);
    else if (!/^[XYZ]$/i.test(sym)) n += 1;
  }
  return n;
}

// Keyword lines ("Flying", "Vigilance, trample", "Crew 2") name keywords; sentences don't.
function keywordsOf(text) {
  const out = new Set();
  for (const para of text) {
    if (para.length > 60 || /[.:—]/.test(para.replace(/\{[^}]*\}/g, ''))) continue;
    for (const part of para.split(/[,;]/)) {
      const word = part.replace(/\{[^}]*\}/g, '').replace(/[\d\s—-]+$/g, '').trim();
      if (word && word.split(/\s+/).length <= 3) out.add(word[0].toUpperCase() + word.slice(1).toLowerCase());
    }
  }
  return [...out];
}

function findPng(setDir, file) {
  for (const sub of ['pngs', path.join('out', 'pngs')]) {
    const full = path.join(setDir, sub, file);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

function readSet(id) {
  const setDir = path.join(SETS_DIR, id);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(path.join(setDir, 'cards.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  const base = `/custom/${imageKey()}/${id}`;
  const cards = [];
  for (const raw of Array.isArray(data.cards) ? data.cards : []) {
    if (!raw?.name) continue;
    const s = slug(raw.name);
    if (!findPng(setDir, `${s}.png`)) {
      console.warn(`Custom set ${id}: no picture for "${raw.name}" (${s}.png), card skipped`);
      continue;
    }
    const text = lines(raw.text);
    const typeLine = String(raw.type || '');
    const card = {
      type: 'card',
      custom: true,
      key: `${id}/${s}`,
      name: String(raw.name),
      set: id,
      typeLine,
      manaCost: String(raw.mana || ''),
      cmc: cmcOf(raw.mana),
      text: text.join('\n'),
      power: String(raw.power ?? ''),
      toughness: String(raw.toughness ?? ''),
      token: raw.layout === 'token' || /^Token\b/i.test(typeLine),
      copies: Math.max(1, Math.min(99, Number(raw.copies) || 1)),
      canCommand: /Legendary.*Creature/.test(typeLine) || text.some((t) => /can be your commander/i.test(t)),
      canBrawl: /Legendary.*(Creature|Planeswalker)/.test(typeLine),
      image: `${base}/${s}.s.webp`,
      imageLarge: `${base}/${s}.png`,
      keywords: keywordsOf(text),
      produces: producesOf(typeLine, text),
    };
    if (raw.back && findPng(setDir, `${s}-back.png`)) {
      card.back = { name: String(raw.back.name || `${raw.name} (back)`), image: `${base}/${s}-back.s.webp`, imageLarge: `${base}/${s}-back.png` };
    }
    cards.push(card);
  }
  return { id, name: String(data.name || id), cards };
}

let scanned = 0;
let sets = [];
function allSets() {
  if (Date.now() - scanned < RESCAN_MS) return sets;
  scanned = Date.now();
  let ids = [];
  try {
    ids = fs.readdirSync(SETS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && /^[\w-]{1,60}$/.test(d.name)).map((d) => d.name);
  } catch { /* no custom sets on this server */ }
  sets = ids.map(readSet).filter((s) => s && s.cards.length);
  return sets;
}

export function customSets() {
  return allSets();
}

export function customCard(cardKey) {
  for (const set of allSets()) {
    const hit = set.cards.find((c) => c.key === cardKey);
    if (hit) return hit;
  }
  return null;
}

function customByName(name) {
  const want = String(name).toLowerCase();
  for (const set of allSets()) {
    const hit = set.cards.find((c) => c.name.toLowerCase() === want);
    if (hit) return hit;
  }
  return null;
}

// ---------- curated decks ----------
const deckName = (id) => id.replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase());

export function curatedDecks() {
  let files = [];
  try {
    files = fs.readdirSync(DECKS_DIR).filter((f) => /^[\w-]{1,60}\.txt$/.test(f));
  } catch { /* none */ }
  return files.map((f) => ({ id: f.slice(0, -4), name: deckName(f.slice(0, -4)) }));
}

// Turn deck-list entries into cards: custom ones by name, the rest from Scryfall.
// Returns { cards: [{ card, qty, section }], notFound: [names] }.
export async function resolveEntries(entries) {
  const found = entries.map((e) => customByName(e.name));
  const rest = entries.map((_, k) => k).filter((k) => !found[k]);
  let notFound = [];
  if (rest.length) {
    const looked = await lookupEntries(rest.map((k) => entries[k]));
    rest.forEach((k, i) => { found[k] = looked.cards[i]; });
    notFound = looked.notFound;
  }
  const cards = entries.map((e, k) => (found[k] ? { card: found[k], qty: e.qty, section: e.section } : null)).filter(Boolean);
  return { cards, notFound };
}

const resolved = new Map(); // deck id -> { mtime, deck }
export async function curatedDeck(id) {
  if (!/^[\w-]{1,60}$/.test(String(id))) return null;
  const file = path.join(DECKS_DIR, `${id}.txt`);
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  const hit = resolved.get(id);
  if (hit && hit.mtime === st.mtimeMs) return hit.deck;
  const entries = parseDeck(fs.readFileSync(file, 'utf8'));
  const deck = { id, name: deckName(id), ...(await resolveEntries(entries)) };
  // A deck with cards missing (Scryfall was unreachable, say) is looked up again next time.
  if (!deck.notFound.length) resolved.set(id, { mtime: st.mtimeMs, deck });
  return deck;
}

// ---------- pictures ----------
// GET /custom/<key>/<set>/<slug>.png (the finished card) or <slug>.s.webp (a small copy, made once).
export function handleCustom(req, res, p, headers) {
  if (!p.startsWith('/custom/')) return false;
  const fail = () => { res.writeHead(404, { ...headers, 'Content-Type': 'text/plain' }); res.end('Not found'); };
  const m = CUSTOM_IMAGE.test(p) ? p.split('/') : null;
  if (req.method !== 'GET' || !m) { fail(); return true; }
  const [, , given, set, file] = m;
  const want = Buffer.from(imageKey());
  const got = Buffer.from(given);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) { fail(); return true; }
  const small = file.endsWith('.s.webp');
  const png = findPng(path.join(SETS_DIR, set), `${small ? file.slice(0, -7) : file.slice(0, -4)}.png`);
  if (!png) { fail(); return true; }
  const send = (full, type) => fs.readFile(full, (err, data) => {
    if (err) return fail();
    // Short cache: rebuilding a card keeps its address, and a new picture should show soon.
    res.writeHead(200, { ...headers, 'Content-Type': type, 'Cache-Control': 'private, max-age=600' });
    res.end(data);
  });
  if (!small) { send(png, 'image/png'); return true; }
  const stamp = Math.round(fs.statSync(png).mtimeMs);
  const thumb = path.join(THUMBS_DIR, set, `${file.slice(0, -7)}-${stamp}.webp`);
  if (fs.existsSync(thumb)) { send(thumb, 'image/webp'); return true; }
  fs.mkdirSync(path.dirname(thumb), { recursive: true });
  sharp(png).resize({ width: THUMB_WIDTH }).webp({ quality: 84 }).toFile(thumb)
    .then(() => send(thumb, 'image/webp'), () => send(png, 'image/png'));
  return true;
}
