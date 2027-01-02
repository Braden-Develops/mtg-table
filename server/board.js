// The playing board: each player's library, hand, battlefield, graveyard, exile and command zone
// for a deck played digitally. Nothing here knows the rules of Magic: players move their own cards,
// as they would on a real table.
//
// The server holds everything and shuffles. A browser is sent only what its player may see: other
// players' hands and every library stay here (only the counts go out), and so do face-down cards.
// Browsers send card ids and zone names, never card data, so what is on the board always comes from
// a deck list the server looked up itself.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from '../scripts/lib.js';
import { boardMarks, cardSticker, say } from './game.js';
import { getDeck, roomDecks } from './decks.js';
import { curatedDeck, customCard } from './custom.js';
import { cardById, namedCard } from './scryfall.js';

const FILE = path.join(DATA_DIR, 'boards.json');
const ZONES = ['library', 'hand', 'battlefield', 'graveyard', 'exile', 'command'];
const HIDDEN = new Set(['library', 'hand']);
const MAX_DECK = 400;
const MAX_FIELD = 250;
const ZONE_WORDS = { hand: 'hand', battlefield: 'battlefield', graveyard: 'graveyard', exile: 'exile', command: 'command zone', library: 'library' };

let boards = load(); // room -> player -> board
const listeners = new Map(); // room -> Set<{ res, name }>
let saveTimer = null;

function load() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return {};
  }
}
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(FILE, JSON.stringify(boards), () => {}), 800);
}

const newId = () => crypto.randomBytes(6).toString('base64url');
const unit = (n) => Math.round(Math.max(0, Math.min(1, Number(n) || 0)) * 1000) / 1000;
const clampInt = (n, min, max) => Math.max(min, Math.min(max, Math.trunc(Number(n) || 0)));
const str = (v, max) => String(v ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

// What the board keeps of a card (from Scryfall or a custom set).
function slim(card) {
  const out = {
    name: card.name, image: card.image, imageLarge: card.imageLarge, typeLine: card.typeLine || '',
    power: card.power ?? '', toughness: card.toughness ?? '', keywords: card.keywords || [],
  };
  if (card.produces?.length) out.produces = card.produces;
  if (card.custom) out.custom = true;
  if (card.token) out.token = true;
  if (card.back) out.back = { name: card.back.name, image: card.back.image, imageLarge: card.back.imageLarge };
  return out;
}

function emptyBoard() {
  return { deck: null, cards: {}, zones: Object.fromEntries(ZONES.map((z) => [z, []])), st: {}, peek: 0 };
}

// ---------- what each player is sent ----------
function faceOf(board, id, zone, mine) {
  const st = board.st[id] || {};
  const card = board.cards[id];
  const base = { id };
  if (zone === 'battlefield') Object.assign(base, { x: st.x ?? 0.5, y: st.y ?? 0.5, tapped: !!st.tapped });
  if (st.down) base.down = true;
  if (st.mana) base.mana = true; // a land in its owner's mana row, not out on the battlefield
  if (st.on) base.on = st.on; // lying on that player's battlefield (an aura on their creature, say); still its owner's card
  if (st.back && card.back) base.flipped = true;
  if (st.down && !mine) return base; // a face-down card is only its owner's to look at
  return { ...base, ...card };
}

function viewOf(room, viewer) {
  const out = {};
  for (const [name, board] of Object.entries(boards[room] || {})) {
    const mine = name === viewer;
    const list = (zone) => board.zones[zone].map((id) => faceOf(board, id, zone, mine));
    out[name] = {
      deck: board.deck,
      library: board.zones.library.length,
      handCount: board.zones.hand.length,
      battlefield: list('battlefield'),
      graveyard: list('graveyard'),
      exile: list('exile'),
      command: list('command'),
    };
    if (mine) {
      out[name].hand = list('hand');
      out[name].peek = board.zones.library.slice(0, board.peek).map((id) => faceOf(board, id, 'library', true));
    }
  }
  return out;
}

function push(room) {
  scheduleSave();
  for (const l of listeners.get(room) || []) l.res.write(`data: ${JSON.stringify(viewOf(room, l.name))}\n\n`);
}

export function subscribeBoard(room, name, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.write(`data: ${JSON.stringify(viewOf(room, name))}\n\n`);
  const l = { res, name };
  if (!listeners.has(room)) listeners.set(room, new Set());
  listeners.get(room).add(l);
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  res.on('close', () => {
    clearInterval(ping);
    listeners.get(room)?.delete(l);
  });
}

// ---------- loading a deck ----------
// deckId 'mine' is the deck list the player pasted at this table; anything else is a curated deck.
async function cardsFor(room, name, deckId) {
  if (deckId === 'mine') {
    const deck = getDeck(room, name);
    if (!deck) return null;
    return { id: 'mine', name: 'My deck list', cards: deck.cards.map((card) => ({ card, qty: card.qty, section: card.section })), notFound: deck.notFound || [] };
  }
  return curatedDeck(deckId);
}

export async function loadBoard(room, name, deckId) {
  const deck = await cardsFor(room, name, deckId);
  if (!deck) return { error: deckId === 'mine' ? 'Paste a deck list first (Decks button).' : 'That deck is not on this server.' };
  const board = emptyBoard();
  for (const { card, qty, section } of deck.cards) {
    if (section === 'side' || section === 'skip' || card.token) continue;
    for (let i = 0; i < qty && Object.keys(board.cards).length < MAX_DECK; i++) {
      const id = newId();
      board.cards[id] = slim(card);
      if (section === 'commander') board.cards[id].cmdr = true;
      board.zones[section === 'commander' || section === 'companion' ? 'command' : 'library'].push(id);
    }
  }
  const count = Object.keys(board.cards).length;
  if (!count) return { error: 'That deck has no cards.' };
  shuffle(board.zones.library);
  board.deck = { id: deck.id, name: deck.name, count };
  if (boards[room]?.[name]) boardMarks(room, { wipe: `board:${name}`, gone: boards[room][name].zones.battlefield });
  (boards[room] ??= {})[name] = board;
  say(room, name, `${name} put a deck on the board: ${deck.name} (${count} cards), shuffled`);
  push(room);
  return { count, notFound: deck.notFound };
}

// ---------- actions ----------
// A creature's printed size as a sticker on it (only sizes that are plain numbers).
function sizeSticker(room, by, board, id) {
  const card = board.cards[id];
  const st = board.st[id] || {};
  if (st.down || !/^-?\d+$/.test(card.power) || !/^-?\d+$/.test(card.toughness)) return;
  cardSticker(room, by, `board:${st.on || by}`, id, { type: 'pt', mode: 'set', power: Number(card.power), toughness: Number(card.toughness), label: '' });
}

function zoneOf(board, id) {
  return ZONES.find((z) => board.zones[z].includes(id)) || null;
}

// A card that goes into the library or a hand gets a new id, so nobody can follow it by the id it
// had while everyone could see it.
function rename(board, id) {
  const fresh = newId();
  board.cards[fresh] = board.cards[id];
  delete board.cards[id];
  delete board.st[id];
  return fresh;
}

function draw(board, n) {
  const take = board.zones.library.splice(0, n);
  board.zones.hand.push(...take);
  board.peek = Math.max(0, board.peek - take.length);
  return take.length;
}

// A card found by name on Scryfall, put on the battlefield (the card search in the browser found it
// first; the server looks it up itself so that card data never comes from a browser).
export async function boardFind(room, by, action) {
  const card = action.findId ? await cardById(action.findId) : await namedCard(action.find);
  if (!card) return 'Could not find that card.';
  return boardAction(room, by, { type: 'token', x: action.x, y: action.y, on: action.on }, card);
}

// Returns an error string, or null. `found` is only ever passed by boardFind.
export function boardAction(room, by, action, found = null) {
  const board = boards[room]?.[by];
  if (!board) return 'Put a deck on the board first.';
  const lib = board.zones.library;
  const cards = (n) => `${n} card${n === 1 ? '' : 's'}`;

  switch (action.type) {
    case 'draw': {
      const n = draw(board, clampInt(action.n || 1, 1, 20));
      if (!n) return 'Your library is empty.';
      say(room, by, `${by} drew ${n === 1 ? 'a card' : cards(n)}`);
      break;
    }
    case 'shuffle': {
      shuffle(lib);
      board.peek = 0;
      say(room, by, `${by} shuffled their library`);
      break;
    }
    case 'mulligan': {
      const size = clampInt(action.n ?? 7, 0, 20);
      lib.push(...board.zones.hand.splice(0).map((id) => rename(board, id)));
      shuffle(lib);
      board.peek = 0;
      draw(board, size);
      say(room, by, `${by} shuffled their hand into their library and drew ${cards(size)}`);
      break;
    }
    case 'peek': {
      const n = clampInt(action.n, 0, lib.length);
      if (n === board.peek) return null;
      if (n > board.peek) say(room, by, n >= lib.length ? `${by} is searching their library` : `${by} is looking at the top ${cards(n)} of their library`);
      board.peek = n;
      break;
    }
    case 'move': {
      const from = zoneOf(board, action.id);
      const to = action.to;
      if (!from || !ZONES.includes(to)) return 'That card is gone.';
      let id = action.id;
      // Only cards being looked at can be taken out of the library by name.
      if (from === 'library' && lib.indexOf(id) >= board.peek) return 'Look at those cards first.';
      const card = board.cards[id];
      const wasDown = !!board.st[id]?.down;
      // A card can be put on another player's battlefield. It stays its owner's: only they move it.
      // Lands sit in their owner's mana row, beside the battlefield. A land played from anywhere goes
      // there by itself; it can be dragged out onto the battlefield (an animated land) and back.
      const land = /\bLand\b/.test(card.typeLine || '') && !action.down;
      if (action.mana === true && !land) return 'Only lands go in the mana row.';
      const mana = to === 'battlefield' && land && (action.mana === true || (action.mana === undefined && from !== 'battlefield' && !action.on));
      const on = !mana && to === 'battlefield' && action.on !== by && boards[room][action.on] ? String(action.on) : undefined;
      if (from === to && to === 'battlefield') {
        const st = (board.st[id] ??= {});
        const was = st.on;
        const wasMana = !!st.mana;
        Object.assign(st, { x: unit(action.x ?? 0.5), y: unit(action.y ?? 0.5), on });
        if (!on) delete st.on;
        if (mana) st.mana = true; else delete st.mana;
        if (mana && !wasMana) boardMarks(room, { gone: [id] }); // no stickers in the mana row
        if (was === on) break; // sliding a card around isn't logged
        boardMarks(room, { moved: { [id]: `board:${on || by}` } });
        say(room, by, `${by} moved ${wasDown ? 'a face-down card' : card.name} to ${on ? `${on}'s` : 'their own'} battlefield`);
        push(room);
        return null;
      }
      if (to === 'battlefield' && board.zones.battlefield.length >= MAX_FIELD) return 'The battlefield is full.';
      board.zones[from].splice(board.zones[from].indexOf(id), 1);
      if (from === 'battlefield') boardMarks(room, { gone: [id] }); // its stickers go with it
      if (from === 'library') board.peek = Math.max(0, board.peek - 1);
      if (card.token && to !== 'battlefield') {
        // A token that leaves the battlefield is gone.
        delete board.cards[id];
        delete board.st[id];
        say(room, by, `${by}'s ${card.name} token left the battlefield`);
        break;
      }
      const down = to === 'battlefield' || to === 'exile' ? !!action.down : false;
      if (HIDDEN.has(to)) id = rename(board, id);
      else board.st[id] = to === 'battlefield' ? { x: unit(action.x ?? 0.5), y: unit(action.y ?? 0.5), down, ...(on ? { on } : {}), ...(mana ? { mana: true } : {}) } : (down ? { down } : {});
      if (!board.st[id] || !Object.keys(board.st[id]).length) delete board.st[id];
      if (to === 'library' && !action.bottom) {
        lib.unshift(id);
        if (board.peek) board.peek += 1; // still looking: the card put back on top is one of them
      } else board.zones[to].push(id);
      if (to === 'battlefield' && !mana) sizeSticker(room, by, board, id);
      // The log names a card only when it is, or just was, somewhere everyone can see it face up.
      const shown = (!HIDDEN.has(from) && !wasDown) || (!HIDDEN.has(to) && !down);
      const what = shown ? card.name : 'a card';
      const where = to === 'library' ? `the ${action.bottom ? 'bottom' : 'top'} of their library` : on ? `${on}'s battlefield` : `${to === 'battlefield' ? 'the' : 'their'} ${ZONE_WORDS[to]}`;
      const text = to === 'battlefield' && from === 'hand' ? `${by} played ${down ? 'a card face down' : what}${on ? ` on ${on}'s battlefield` : ''}`
        : `${by} moved ${what} from their ${ZONE_WORDS[from]} to ${where}${down ? ' face down' : ''}`;
      if (from !== to) say(room, by, text);
      break;
    }
    case 'tap': {
      const st = board.zones.battlefield.includes(action.id) ? (board.st[action.id] ??= {}) : null;
      if (!st) return 'That card is gone.';
      st.tapped = !st.tapped;
      break;
    }
    case 'untap': {
      for (const id of board.zones.battlefield) if (board.st[id]) board.st[id].tapped = false;
      say(room, by, `${by} untapped`);
      break;
    }
    case 'down': {
      const st = board.zones.battlefield.includes(action.id) ? (board.st[action.id] ??= {}) : null;
      if (!st) return 'That card is gone.';
      st.down = !st.down;
      say(room, by, st.down ? `${by} turned ${board.cards[action.id].name} face down` : `${by} turned ${board.cards[action.id].name} face up`);
      break;
    }
    case 'flip': {
      const st = board.zones.battlefield.includes(action.id) && board.cards[action.id].back ? (board.st[action.id] ??= {}) : null;
      if (!st) return 'That card has no other side.';
      st.back = !st.back;
      const c = board.cards[action.id];
      say(room, by, `${by} turned ${c.name} over${st.back ? ` (${c.back.name})` : ''}`);
      break;
    }
    case 'token': {
      if (board.zones.battlefield.length >= MAX_FIELD) return 'The battlefield is full.';
      // A custom card, a card from a deck list at this table, a copy of a card on the battlefield,
      // or a plain named token. Only tokens are marked as tokens: a real card brought in from a
      // list can go to the hand or the graveyard like any other.
      let card = null;
      let real = false;
      if (found) {
        card = slim(found);
        real = !/^Token\b/.test(found.typeLine || '');
      } else if (action.card) {
        const c = customCard(String(action.card));
        if (c) { card = slim(c); real = !c.token; }
      } else if (action.deckCard) {
        const c = roomDecks(room).flatMap((d) => d.cards).find((x) => x.name === String(action.deckCard));
        if (c) { card = slim(c); real = true; }
      } else if (action.copy && board.zones.battlefield.includes(action.copy) && !board.st[action.copy]?.down) {
        card = { ...board.cards[action.copy] };
        delete card.cmdr;
      } else if (str(action.name, 60)) {
        const pt = (v) => (/^[-+]?(\d{1,3}|\*)$/.test(str(v, 4)) ? str(v, 4) : '');
        card = { name: str(action.name, 60), image: '', imageLarge: '', typeLine: 'Token', power: pt(action.power), toughness: pt(action.toughness), keywords: [] };
      }
      if (!card) return 'No such card.';
      if (!real) card.token = true;
      const id = newId();
      const on = action.on !== by && boards[room][action.on] ? String(action.on) : undefined;
      board.cards[id] = card;
      board.st[id] = { x: unit(action.x ?? 0.5), y: unit(action.y ?? 0.5), ...(on ? { on } : {}) };
      board.zones.battlefield.push(id);
      sizeSticker(room, by, board, id);
      say(room, by, real ? `${by} put ${card.name} onto ${on ? `${on}'s` : 'the'} battlefield from outside the game` : `${by} made a ${card.name} token`);
      break;
    }
    case 'clear': {
      boardMarks(room, { wipe: `board:${by}`, gone: board.zones.battlefield });
      delete boards[room][by];
      say(room, by, `${by} took their deck off the board`);
      break;
    }
    default:
      return 'Unknown action';
  }
  push(room);
  return null;
}
