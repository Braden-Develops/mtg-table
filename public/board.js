/* The playing board: play a deck on screen, with a library, a hand, a battlefield, a graveyard,
   exile and a command zone. The server holds the cards and shuffles (server/board.js); this file
   draws what it sends and turns clicks and drags into "move this card there".
   Nothing here enforces the rules: you move your own cards as you would on a table. */
window.Board = (() => {
  let code = null;
  let me = null;
  let gameAct = null; // sends a game action (life, turn, table mode)
  let game = null; // the shared game state (game.js): players, turn, table mode
  const huds = new Map(); // player -> the element game.js draws their life and counters in
  let camOffByBoard = false;
  let state = {}; // player -> what I may see of their board
  let library = { sets: [], decks: [] }; // custom cards and curated decks on this server
  let tray = null; // { owner, zone }: a pile spread out to look through
  let menu = null;
  let drag = null;
  let dirty = false;
  let lastClick = { id: null, t: 0 };
  let opened = false;
  let choosing = false; // picking another deck while one is on the board
  let msgTimer = null;
  const manaOpen = new Set(); // other players whose mana row is unfolded on this screen
  let libFilter = ''; // what is typed in the library search box
  // Card size on this screen only (0.6 to 1.8 times the usual), kept for next time.
  let zoom = 1;
  const setZoom = (z) => {
    zoom = Math.round(Math.max(0.6, Math.min(1.8, z)) * 10) / 10;
    root().style.setProperty('--bd-zoom', String(zoom));
    try { localStorage.setItem('boardCardSize', String(zoom)); } catch { /* not kept */ }
  };
  const fields = new Map(); // player -> their battlefield element (kept between redraws: marks.js draws on it)

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const root = () => $('board');
  const mine = () => state[me] || null;
  const PILES = { library: 'Library', graveyard: 'Graveyard', exile: 'Exile', command: 'Command zone' };

  // A question in the app's own dialog (not the browser's). Resolves with true or false, or,
  // when `input` is given (the starting text), with what was typed or null.
  function ask({ title, text, ok = 'OK', input }) {
    let d = $('bd-ask');
    if (!d) {
      d = document.createElement('dialog');
      d.id = 'bd-ask';
      d.className = 'sticker-dialog';
      d.innerHTML = '<form method="dialog"><div class="dialog-head"><h2></h2></div><div class="deck-dialog-body"><p></p><input type="text" autocomplete="off"></div><div class="dialog-foot"><button value="cancel" type="submit">Cancel</button><button value="ok" type="submit" class="primary"></button></div></form>';
      document.body.appendChild(d);
    }
    const field = d.querySelector('input');
    d.querySelector('h2').textContent = title;
    d.querySelector('p').textContent = text;
    d.querySelector('.primary').textContent = ok;
    field.hidden = input === undefined;
    field.value = input ?? '';
    d.returnValue = 'cancel';
    d.showModal();
    if (input !== undefined) { field.focus(); field.select(); } else d.querySelector('.primary').focus();
    return new Promise((resolve) => {
      d.addEventListener('close', () => {
        const yes = d.returnValue === 'ok';
        resolve(input === undefined ? yes : (yes ? field.value : null));
      }, { once: true });
    });
  }

  function init(opts) {
    ({ code, me } = opts);
    root().addEventListener('input', (e) => { if (e.target.id === 'bd-lib-q') filterLibrary(); });
    gameAct = opts.act;
    try { setZoom(Number(localStorage.getItem('boardCardSize')) || 1); } catch { setZoom(1); }
    // The table is in one mode or the other, for everyone: webcams on real cards, or this board.
    $('board-btn').addEventListener('click', async () => {
      const toBoard = game?.surface !== 'board';
      const yes = await ask(toBoard
        ? { title: 'Switch to the playing board?', ok: 'Switch everyone', text: 'The whole table switches, for every player: decks are played on screen and cameras are turned off. Life, turns, decks and the log stay as they are.' }
        : { title: 'Switch back to webcams?', ok: 'Switch everyone', text: 'The whole table switches, for every player: everyone shares a camera on real cards again. Cards on the board are kept for later.' });
      if (yes) gameAct({ type: 'surface', value: toBoard ? 'board' : 'webcam' });
    });
    const el = root();
    el.addEventListener('click', onClick);
    el.addEventListener('contextmenu', onContext);
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointerover', onOver);
    el.addEventListener('pointerout', (e) => { if (e.target.closest('[data-large]')) hidePreview(); });
    el.addEventListener('change', (e) => { if (e.target.id === 'bd-deck') e.target.dataset.picked = '1'; });
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', (e) => onUp(e, false));
    document.addEventListener('pointercancel', (e) => onUp(e, true));
    document.addEventListener('pointerdown', (e) => { if (menu && !e.target.closest('.bd-menu')) closeMenu(); }, true);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
    loadLibrary();
    const source = new EventSource(`/api/board/stream?code=${encodeURIComponent(code)}`);
    source.onmessage = (e) => {
      state = JSON.parse(e.data);
      render();
    };
  }

  async function loadLibrary() {
    try {
      const res = await fetch(`/api/custom?code=${encodeURIComponent(code)}`);
      if (res.ok) library = await res.json();
    } catch { /* the board still works with a pasted deck list */ }
    render();
  }

  // From game.js, whenever the shared game state changes.
  function update(next) {
    const was = game?.surface;
    game = next;
    if (next.surface !== was) show(next.surface === 'board');
    else if (!root().hidden) render(); // a player joined or left: their seat appears or goes
  }

  function show(on) {
    opened = true;
    if (on === !root().hidden && document.body.classList.contains('board-on') === on) return;
    root().hidden = !on;
    document.body.classList.toggle('board-on', on);
    $('board-btn').classList.toggle('on', on);
    $('board-btn').querySelector('.lbl').textContent = on ? 'Webcams' : 'Board';
    $('board-btn').title = on ? 'Switch the table back to webcams on real cards' : 'Switch the table to the playing board: play decks on screen, with a library, a hand and a battlefield';
    // Board mode shares no camera. It goes back on with webcam mode, unless it was off before.
    const cam = $('cam-btn');
    if (on && !cam.classList.contains('off')) { cam.click(); camOffByBoard = true; }
    else if (!on && camOffByBoard) { camOffByBoard = false; if (cam.classList.contains('off')) cam.click(); }
    if (on) { loadLibrary(); render(); }
    // Identify and Zones are for cards in front of a camera; they leave the bar while the board is open.
    if (on && ['identify', 'zone'].includes(document.body.dataset.tool)) document.querySelector('[data-tool="select"]')?.click();
    hidePreview();
    window.dispatchEvent(new Event('resize')); // the videos come back at their full size
  }

  async function act(action) {
    try {
      const res = await fetch('/api/board/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, action }),
      });
      if (res.status === 204) return {};
      const data = await res.json().catch(() => ({}));
      if (!res.ok) say(data.error || 'That did not work.');
      return data;
    } catch {
      say('Could not reach the server.');
      return { error: true };
    }
  }

  function say(text) {
    clearTimeout(msgTimer);
    const el = root().querySelector('.bd-msg');
    if (el) el.textContent = text;
    root().dataset.msg = text;
    msgTimer = setTimeout(() => { delete root().dataset.msg; render(); }, 5000);
  }

  // ---------- drawing ----------
  const picture = (c) => (c.flipped && c.back ? c.back : c);

  // Whose battlefield a card lies on: its owner's, unless it was put on another player's.
  const seatOf = (c, owner) => (c.on && state[c.on] ? c.on : owner);

  function cardHtml(c, owner, zone, placed) {
    const own = owner === me;
    const guest = placed && seatOf(c, owner) !== owner; // on someone else's battlefield
    const face = picture(c);
    const hidden = c.down && !c.name; // someone else's face-down card
    const img = !c.down && face.image ? `<img src="${esc(face.image)}" alt="${esc(face.name)}" draggable="false">` : '';
    const words = !img && !c.down ? `<span class="bd-words"><b>${esc(c.name)}</b><i>${esc(c.typeLine || '')}</i>${c.power !== '' && c.power !== undefined ? `<em>${esc(c.power)}/${esc(c.toughness)}</em>` : ''}</span>` : '';
    const large = hidden ? '' : face.imageLarge || face.image || '';
    const title = (hidden ? 'Face-down card' : c.down ? `${c.name} (face down)` : face.name) + (guest ? ` (${own ? 'yours' : `${owner}'s`})` : '');
    const cls = ['bd-card', c.tapped ? 'tapped' : '', c.down ? 'down' : '', own ? 'own' : '', c.token ? 'token' : '', guest ? 'guest' : ''].filter(Boolean).join(' ');
    const pos = placed ? ` style="--x:${c.x};--y:${c.y}"` : '';
    return `<div class="${cls}" data-id="${esc(c.id)}" data-owner="${esc(owner)}" data-zone="${zone}"${large ? ` data-large="${esc(large)}"` : ''} title="${esc(title)}"${pos}>
      <span class="bd-face">${img}${words}${c.down && own ? `<span class="bd-peekname">${esc(c.name)}</span>` : ''}</span>
      ${c.token && img ? '<span class="bd-tok">Token</span>' : ''}${guest ? `<span class="bd-owner">${own ? 'Yours' : esc(`${owner}'s`)}</span>` : ''}
    </div>`;
  }

  function pileHtml(owner, zone, b) {
    const own = owner === me;
    const list = zone === 'library' ? null : b[zone];
    const count = zone === 'library' ? b.library : list.length;
    const top = list?.[list.length - 1];
    const topImg = top && !top.down && picture(top).image ? `<img src="${esc(picture(top).image)}" alt="" draggable="false">` : '';
    const look = zone === 'library' ? (own ? 'Click to draw a card. Right-click for more.' : '') : 'Click to look through it.';
    return `<button class="bd-pile ${zone} ${count ? '' : 'empty'}" data-pile="${zone}" data-owner="${esc(owner)}"${own ? ` data-drop="${zone}"` : ''} title="${PILES[zone]}: ${count}. ${look}">
      <span class="bd-pile-face">${zone === 'library' || !topImg ? '' : topImg}</span>
      <span class="bd-pile-name">${PILES[zone]} <b>${count}</b></span>
    </button>`;
  }

  // ---------- mana ----------
  // What a card can make: from Scryfall or the custom card's text, else from a land's basic types.
  const MANA = { W: 'White', U: 'Blue', B: 'Black', R: 'Red', G: 'Green', C: 'Colourless', M: 'Any of several colours' };
  function producesOf(c) {
    if (c.produces?.length) return c.produces.filter((x) => MANA[x] && x !== 'M');
    if (!/\bLand\b/.test(c.typeLine || '')) return [];
    return [['Plains', 'W'], ['Island', 'U'], ['Swamp', 'B'], ['Mountain', 'R'], ['Forest', 'G'], ['Wastes', 'C']].filter(([w]) => `${c.typeLine} ${c.name}`.includes(w)).map(([, x]) => x);
  }
  // Untapped and total mana sources of a player, by colour: lands, and anything else on their
  // battlefield that makes mana. A source of several colours counts once, under "several".
  function manaHtml(owner, b) {
    const own = owner === me;
    const tally = {};
    for (const c of b.battlefield) {
      if (c.down || seatOf(c, owner) !== owner) continue;
      const p = producesOf(c);
      if (!p.length) continue;
      const t = (tally[p.length > 1 ? 'M' : p[0]] ??= { open: 0, total: 0 });
      t.total += 1;
      if (!c.tapped) t.open += 1;
    }
    const chips = Object.keys(MANA).filter((k) => tally[k]).map((k) => {
      const icon = k === 'M' ? '<i class="bd-many"></i>' : `<img src="https://svgs.scryfall.io/card-symbols/${k}.svg" alt="${MANA[k]}">`;
      return `<span class="bd-mchip ${tally[k].open ? '' : 'spent'}" title="${MANA[k]}: ${tally[k].open} untapped of ${tally[k].total}">${icon}<b>${tally[k].open}</b>/${tally[k].total}</span>`;
    }).join('') || '<span class="muted">none yet</span>';
    const lands = b.battlefield.filter((c) => c.mana);
    const row = `<div class="bd-mana-row">${lands.map((c) => cardHtml(c, owner, 'battlefield')).join('') || (own ? '<span class="bd-hint">Lands you play line up here. Click one to tap it.</span>' : '<span class="muted small">No lands.</span>')}</div>`;
    if (own) return `<div class="bd-mana own" data-drop="mana"><span class="bd-mana-sum" title="Untapped / total, for your lands and anything else of yours that makes mana">Mana ${chips}</span>${row}</div>`;
    const open = manaOpen.has(owner);
    return `<div class="bd-mana"><button class="bd-mana-sum" data-bd="mana-toggle" data-seat="${esc(owner)}" aria-expanded="${open}" title="Untapped / total mana sources. Click to ${open ? 'hide' : 'show'} the lands.">${open ? '▾' : '▸'} Mana ${chips}</button>${open ? row : ''}</div>`;
  }

  function seatHtml(owner, b) {
    const own = owner === me;
    const piles = ['library', 'graveyard', 'exile', 'command'].filter((z) => z !== 'command' || b.command.length || b.battlefield.some((c) => c.cmdr))
      .map((z) => pileHtml(owner, z, b)).join('');
    return `<section class="bd-seat ${own ? 'mine' : ''}">
      <header class="bd-seat-head"><b>${esc(owner)}${own ? ' (you)' : ''}</b><span>${esc(b.deck?.name || '')}</span><span>Hand ${b.handCount}</span><div class="bd-hud-slot" data-seat="${esc(owner)}"></div></header>
      <div class="bd-slot" data-seat="${esc(owner)}"></div>
      <div class="bd-piles">${piles}</div>
      ${manaHtml(owner, b)}
    </section>`;
  }

  function deckPicker(current) {
    const options = [...library.decks.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`), '<option value="mine">The deck list I pasted (Decks button)</option>'].join('');
    return `<label class="bd-pick">Deck <select id="bd-deck">${options}</select></label>
      <button class="primary" data-bd="load">${current ? 'Start over with this deck' : 'Put on the board'}</button>
      ${current ? '<button data-bd="cancel-choose">Cancel</button>' : ''}`;
  }

  function barHtml(b) {
    const size = `<span class="bd-zoom" title="Card size on your screen only">Cards <button data-bd="smaller" title="Smaller cards">−</button><output>${Math.round(zoom * 100)}%</output><button data-bd="bigger" title="Bigger cards">+</button></span>`;
    const msg = `<span class="bd-msg" role="status">${esc(root().dataset.msg || '')}</span>${size}`;
    if (!b || choosing) {
      return `${deckPicker(b)}${b ? '' : '<span class="muted small">Your cards are dealt and shuffled by the server. Other players see your battlefield, never your hand.</span>'}${msg}`;
    }
    return `<button data-bd="draw" class="primary" title="Draw a card from your library">Draw</button>
      <button data-bd="untap" title="Untap all your cards">Untap all</button>
      <button data-bd="lib-menu" title="Shuffle, look at the top cards, or look through your library">Library…</button>
      <button data-bd="mulligan" title="Shuffle your hand into your library and draw a new one">Mulligan</button>
      <button data-bd="token-menu" title="Put a token on your battlefield">Token…</button>
      ${msg}
      <button data-bd="choose" class="ghost" title="Play another deck, or start this one over">Change deck</button>`;
  }

  function trayHtml() {
    const my = mine();
    if (my?.peek?.length && my.peek.length >= my.library) {
      // Searching the library (a tutor, a fetch land): every card, by name, with a filter box.
      // The order of the library isn't shown, since it is shuffled afterwards.
      const sorted = [...my.peek].sort((a, b) => a.name.localeCompare(b.name));
      return `<div class="bd-tray bd-search"><header><b>Search your library</b>
        <input id="bd-lib-q" type="search" placeholder="Filter by name or type: forest, land, dragon…" autocomplete="off" value="${esc(libFilter)}">
        <span class="muted small" id="bd-lib-n"></span>
        <button data-bd="peek-close">Close without shuffling</button><button data-bd="peek-shuffle" class="primary">Shuffle and close</button></header>
        <div class="bd-row" title="Drag a card to your hand or the battlefield, or right-click it. Only you see these; the log says you searched.">${sorted.map((c) => cardHtml(c, me, 'library')).join('')}</div></div>`;
    }
    if (my?.peek?.length) {
      const all = false;
      return `<div class="bd-tray"><header><b>${all ? 'Your library' : `Top ${my.peek.length} of your library`}</b><span class="muted small">Left is the top. Drag a card out, or right-click it. Only you see these.</span>
        <button data-bd="peek-shuffle">Shuffle and close</button><button data-bd="peek-close" class="primary">Close</button></header>
        <div class="bd-row">${my.peek.map((c) => cardHtml(c, me, 'library')).join('')}</div></div>`;
    }
    const b = tray && state[tray.owner];
    if (!b) return '';
    const list = [...b[tray.zone]].reverse();
    return `<div class="bd-tray"><header><b>${esc(tray.owner === me ? 'Your' : `${tray.owner}'s`)} ${PILES[tray.zone].toLowerCase()}</b><span class="muted small">${list.length} card${list.length === 1 ? '' : 's'}, newest first.</span>
      <button data-bd="tray-close" class="primary">Close</button></header>
      <div class="bd-row">${list.map((c) => cardHtml(c, tray.owner, tray.zone)).join('') || '<p class="bd-hint">Empty.</p>'}</div></div>`;
  }

  // Hide the library cards that don't match what is typed (every word, in the name or type line).
  function filterLibrary() {
    const box = $('bd-lib-q');
    if (!box) { libFilter = ''; return; }
    libFilter = box.value;
    const words = libFilter.toLowerCase().split(/\s+/).filter(Boolean);
    const byId = new Map((mine()?.peek || []).map((c) => [c.id, `${c.name} ${c.typeLine || ''} ${(c.keywords || []).join(' ')}`.toLowerCase()]));
    let shown = 0;
    for (const card of root().querySelectorAll('.bd-search .bd-card')) {
      const hay = byId.get(card.dataset.id) || '';
      card.hidden = !words.every((w) => hay.includes(w));
      if (!card.hidden) shown += 1;
    }
    $('bd-lib-n').textContent = words.length ? `${shown} of ${byId.size}` : `${byId.size} cards`;
  }

  function render() {
    const el = root();
    if (!el || el.hidden) return;
    if (drag?.started) { dirty = true; return; }
    const typing = document.activeElement?.id === 'bd-lib-q' ? document.activeElement.selectionStart : null;
    const picked = el.querySelector('#bd-deck')?.value;
    const my = mine();
    // Every player at the table has a seat, in turn order, whether or not their deck is out yet.
    const others = [...new Set([...(game?.order || []), ...Object.keys(state)])].filter((n) => n !== me);
    const empty = (n) => `<section class="bd-seat bare"><header class="bd-seat-head"><b>${esc(n)}</b><span>No deck on the board yet</span><div class="bd-hud-slot" data-seat="${esc(n)}"></div></header></section>`;
    el.innerHTML = `<div class="bd-bar">${barHtml(my)}</div>
      <div class="bd-table">
        ${others.map((n) => (state[n] ? seatHtml(n, state[n]) : empty(n))).join('')}
        ${my ? seatHtml(me, my) : `<section class="bd-seat mine"><header class="bd-seat-head"><b>${esc(me)} (you)</b><div class="bd-hud-slot" data-seat="${esc(me)}"></div></header><div class="bd-field"><p class="bd-hint">Pick a deck above to play it here.</p></div></section>`}
      </div>
      ${trayHtml()}
      ${my ? `<div class="bd-hand" data-drop="hand"><span class="bd-hand-label">Your hand <b>${my.hand.length}</b></span><div class="bd-row">${my.hand.map((c) => cardHtml(c, me, 'hand')).join('') || '<p class="bd-hint">Your hand is empty. Click your library to draw.</p>'}</div></div>` : ''}`;
    filterLibrary();
    if (typing !== null && $('bd-lib-q')) { $('bd-lib-q').focus(); $('bd-lib-q').setSelectionRange(typing, typing); }
    // The battlefields are kept from one redraw to the next, with the pen, arrow and sticker layer
    // of marks.js on each. Only their cards are drawn again.
    for (const slot of el.querySelectorAll('.bd-slot')) {
      const owner = slot.dataset.seat;
      let field = fields.get(owner);
      if (!field) {
        field = document.createElement('div');
        field.className = 'bd-field';
        field.dataset.drop = 'battlefield';
        field.dataset.seat = owner;
        field.innerHTML = '<video hidden></video><div class="bd-cards"></div>';
        fields.set(owner, field);
      }
      slot.replaceWith(field);
      window.Marks?.attachTile(field, `board:${owner}`);
      const html = Object.entries(state).flatMap(([o, ob]) => ob.battlefield.filter((c) => !c.mana && seatOf(c, o) === owner).map((c) => cardHtml(c, o, 'battlefield', true))).join('');
      field.querySelector('.bd-cards').innerHTML = html || (owner === me ? '<p class="bd-hint">Drag cards here from your hand. Click a card here to tap it; right-click for more. A card can also be dragged onto the battlefield of another player.</p>' : '');
    }
    for (const name of fields.keys()) if (!state[name]) fields.delete(name);
    // Life, poison, commander damage and counters: the same controls as on a video, drawn by game.js.
    for (const slot of el.querySelectorAll('.bd-hud-slot')) {
      const owner = slot.dataset.seat;
      let hud = huds.get(owner);
      if (!hud) {
        hud = document.createElement('div');
        hud.className = 'bd-hud';
        huds.set(owner, hud);
      }
      slot.replaceWith(hud);
      window.Game?.attachTile(hud, owner, { marks: false });
    }
    window.Marks?.refresh?.(); // stickers stuck to cards follow them
    const select = el.querySelector('#bd-deck');
    if (select && picked && [...select.options].some((o) => o.value === picked)) select.value = picked;
  }

  // ---------- large card on hover ----------
  function onOver(e) {
    const el = e.target.closest('[data-large]');
    if (!el || e.pointerType !== 'mouse' || drag?.started) return;
    const p = $('card-preview');
    p.querySelector('img').src = el.dataset.large;
    p.classList.add('big');
    p.hidden = false;
    // Beside the card, on whichever side has room, and always wholly on screen.
    const r = el.getBoundingClientRect();
    const w = Math.min(380, window.innerWidth * 0.3);
    const h = w * 1.4;
    const x = r.right + 12 + w < window.innerWidth ? r.right + 12 : Math.max(8, r.left - 12 - w);
    p.style.width = `${w}px`;
    p.style.left = `${x}px`;
    p.style.top = `${Math.max(8, Math.min(window.innerHeight - h - 8, r.top + r.height / 2 - h / 2))}px`;
  }
  function hidePreview() {
    const p = $('card-preview');
    p.hidden = true;
    p.classList.remove('big');
    p.style.width = '';
  }

  // ---------- clicks ----------
  const cardOf = (id) => {
    for (const [owner, b] of Object.entries(state)) {
      for (const zone of ['battlefield', 'graveyard', 'exile', 'command', 'hand', 'peek']) {
        const hit = (b[zone] || []).find((c) => c.id === id);
        if (hit) return { card: hit, owner, zone: zone === 'peek' ? 'library' : zone };
      }
    }
    return null;
  };

  // A free-looking spot for a card played without being dragged: lands in a row near the player.
  function spot(card) {
    const land = /\bLand\b/.test(card.typeLine || '');
    const row = (mine()?.battlefield || []).filter((c) => (c.y > 0.55) === land).length;
    return { x: 0.08 + (row % 9) * 0.105, y: (land ? 0.76 : 0.3) + (Math.floor(row / 9) % 2) * 0.1 };
  }
  const play = (id, card, down) => act({ type: 'move', id, to: 'battlefield', ...spot(card), down });

  function onClick(e) {
    const btn = e.target.closest('[data-bd]');
    if (btn) return onButton(btn.dataset.bd, btn);
    const pile = e.target.closest('.bd-pile');
    if (pile) {
      const { pile: zone, owner } = pile.dataset;
      if (zone === 'library') { if (owner === me) act({ type: 'draw' }); return; }
      tray = tray && tray.owner === owner && tray.zone === zone ? null : { owner, zone };
      return render();
    }
  }

  // A click on a card that wasn't a drag (from onUp).
  function clicked(el) {
    const { id, owner, zone } = el.dataset;
    if (owner !== me) return;
    if (zone === 'battlefield') return act({ type: 'tap', id });
    const now = Date.now();
    const twice = lastClick.id === id && now - lastClick.t < 450;
    lastClick = { id, t: now };
    if (!twice) return;
    const found = cardOf(id);
    if (found && zone === 'hand') play(id, found.card, false);
    else if (found) act({ type: 'move', id, to: 'hand' });
  }

  async function onButton(what, anchor) {
    const my = mine();
    switch (what) {
      case 'load': {
        const deck = root().querySelector('#bd-deck')?.value;
        if (!deck) return;
        if (my && !(await ask({ title: 'Start over with this deck?', text: 'Your cards on the board are put away and the deck is shuffled afresh.', ok: 'Start over' }))) return;
        say('Getting the deck ready…');
        const result = await act({ type: 'load', deck });
        choosing = false;
        if (!result.error) say(result.notFound?.length ? `Could not find: ${result.notFound.join(', ')}` : '');
        return render();
      }
      case 'mana-toggle': {
        const seat = anchor.dataset.seat;
        if (!manaOpen.delete(seat)) manaOpen.add(seat);
        return render();
      }
      case 'smaller': setZoom(zoom - 0.1); return render();
      case 'bigger': setZoom(zoom + 0.1); return render();
      case 'choose': choosing = true; return render();
      case 'cancel-choose': choosing = false; return render();
      case 'draw': return act({ type: 'draw' });
      case 'untap': return act({ type: 'untap' });
      case 'mulligan': {
        const n = await ask({ title: 'Mulligan', text: 'Your hand is shuffled into your library. Draw how many cards?', ok: 'Mulligan', input: String(Math.max(0, Math.min(7, my.hand.length - (my.hand.length < 7 ? 1 : 0)))) });
        if (n === null || !/^\d{1,2}$/.test(n.trim())) return;
        return act({ type: 'mulligan', n: Number(n) });
      }
      case 'lib-menu': return openMenu(anchor, [
        ['Draw 7', () => act({ type: 'draw', n: 7 })],
        ['Shuffle', () => act({ type: 'shuffle' })],
        ['Look at the top card', () => act({ type: 'peek', n: 1 })],
        ['Look at the top 3', () => act({ type: 'peek', n: 3 })],
        ['Look at the top…', async () => { const n = await ask({ title: 'Look at the top of your library', text: 'How many cards? Only you see them; the log says how many you looked at.', ok: 'Look', input: '5' }); if (/^\d{1,3}$/.test((n || '').trim())) act({ type: 'peek', n: Number(n) }); }],
        ['Search the library…', () => { libFilter = ''; act({ type: 'peek', n: my.library }); }],
      ]);
      case 'token-menu': return openTokens();
      case 'peek-close': return act({ type: 'peek', n: 0 });
      case 'peek-shuffle': return act({ type: 'shuffle' });
      case 'tray-close': tray = null; return render();
      default:
    }
  }

  // ---------- token picker ----------
  // Your own token cards, a search of Magic's real tokens, or a plain named one. Picking puts the
  // token on your battlefield (with its size as a sticker); the picker stays open for more.
  let tokenTimer = null;
  let tokenFound = [];
  function openTokens() {
    let d = $('bd-tokens');
    if (!d) {
      d = document.createElement('dialog');
      d.id = 'bd-tokens';
      d.className = 'sticker-dialog';
      d.innerHTML = `<div class="dialog-head"><h2>Make a token</h2>
          <div class="search-field"><svg class="ic"><use href="#i-search"/></svg><input id="bd-token-q" class="deck-search" type="search" placeholder="Search tokens: goblin, treasure, soldier…" autocomplete="off"></div></div>
        <div class="deck-dialog-body"><div id="bd-token-list" class="bd-token-list"></div>
          <form id="bd-token-plain" class="bd-token-plain"><span>Or a plain one:</span><input name="name" placeholder="Name, like Duck" maxlength="60" autocomplete="off"><input name="pt" placeholder="1/1" maxlength="9" autocomplete="off"><button>Make</button></form>
          <p id="bd-token-note" class="muted small"></p></div>
        <div class="dialog-foot"><span></span><button id="bd-token-done" class="primary">Done</button></div>`;
      document.body.appendChild(d);
      d.querySelector('#bd-token-done').addEventListener('click', () => d.close());
      d.querySelector('#bd-token-q').addEventListener('input', (e) => {
        clearTimeout(tokenTimer);
        tokenTimer = setTimeout(() => searchTokens(e.target.value), 350);
      });
      d.querySelector('#bd-token-list').addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-i]');
        if (!btn) return;
        const c = (btn.dataset.src === 'own' ? ownTokens() : tokenFound)[Number(btn.dataset.i)];
        if (c) makeToken(c.key ? { card: c.key } : { findId: c.scryfallId }, c);
      });
      d.querySelector('#bd-token-plain').addEventListener('submit', (e) => {
        e.preventDefault();
        const f = e.target;
        const m = /^\s*([-+]?\d{1,3}|\*)\s*\/\s*([-+]?\d{1,3}|\*)\s*$/.exec(f.pt.value);
        if (!f.name.value.trim()) return;
        makeToken({ name: f.name.value.trim(), power: m?.[1] ?? '', toughness: m?.[2] ?? '' }, { name: f.name.value.trim(), typeLine: 'Creature' });
      });
    }
    tokenFound = [];
    d.querySelector('#bd-token-q').value = '';
    d.querySelector('#bd-token-note').textContent = '';
    drawTokens();
    d.showModal();
    d.querySelector('#bd-token-q').focus();
  }
  // Every custom card, tokens first: any of them can be put on the battlefield from here.
  const ownTokens = () => library.sets.flatMap((s) => s.cards).sort((a, b) => (b.token ? 1 : 0) - (a.token ? 1 : 0));
  async function makeToken(what, card) {
    const result = await act({ type: 'token', ...what, ...spot(card) });
    $('bd-token-note').textContent = result.error ? (typeof result.error === 'string' ? result.error : 'That did not work.') : `${card.name} is on your battlefield.`;
  }
  async function searchTokens(q) {
    if (q.trim().length < 2) { tokenFound = []; return drawTokens(); }
    try {
      const res = await fetch(`/api/scryfall/tokens?code=${encodeURIComponent(code)}&q=${encodeURIComponent(q)}`);
      tokenFound = res.ok ? (await res.json()).cards : [];
    } catch { tokenFound = []; }
    if ($('bd-token-q').value === q) drawTokens(q);
  }
  function drawTokens(q) {
    const tile = (c, i, src) => `<button data-i="${i}" data-src="${src}" title="${esc(c.name)}${c.typeLine ? ` · ${esc(c.typeLine)}` : ''}">${c.image ? `<img src="${esc(c.image)}" alt="">` : ''}<span>${esc(c.name)}${c.power !== '' && c.power !== undefined ? ` ${esc(c.power)}/${esc(c.toughness)}` : ''}</span></button>`;
    const own = ownTokens();
    const nTok = own.filter((c) => c.token).length;
    const grid = (from, to) => `<div class="bd-token-grid">${own.slice(from, to).map((c, i) => tile(c, from + i, 'own')).join('')}</div>`;
    $('bd-token-list').innerHTML = `<h3>Your tokens</h3>${nTok ? grid(0, nTok) : '<p class="muted small">None of your custom cards is a token yet. A card counts as one when its type starts with \u201cToken\u201d or its layout is \u201ctoken\u201d.</p>'}`
      + (own.length > nTok ? `<h3>Your other custom cards</h3>${grid(nTok, own.length)}` : '')
      + (tokenFound.length ? `<h3>Magic tokens</h3><div class="bd-token-grid">${tokenFound.map((c, i) => tile(c, i, 'found')).join('')}</div>`
        : `<p class="muted small">${q ? 'No tokens with that name.' : 'Type a name above to search Magic\u2019s tokens.'}</p>`);
  }

  // ---------- right-click menu ----------
  function onContext(e) {
    const pile = e.target.closest('.bd-pile.library');
    if (pile && pile.dataset.owner === me) { e.preventDefault(); return onButton('lib-menu', pile); }
    const el = e.target.closest('.bd-card');
    if (!el) return;
    e.preventDefault();
    if (el.dataset.owner !== me) return;
    const { id, zone } = el.dataset;
    const found = cardOf(id);
    if (!found) return;
    const c = found.card;
    const to = (z, extra) => () => act({ type: 'move', id, to: z, ...extra });
    const items = [];
    if (zone === 'battlefield') {
      items.push([c.tapped ? 'Untap' : 'Tap', () => act({ type: 'tap', id })]);
      if (c.back) items.push(['Turn over (other side)', () => act({ type: 'flip', id })]);
      items.push([c.down ? 'Turn face up' : 'Turn face down', () => act({ type: 'down', id })]);
      // Size, counters and notes are stickers on the card, the same as on a video.
      items.push(['Sticker: size, counters, text…', () => window.Marks.editCardSticker(`board:${seatOf(c, me)}`, id)]);
      if (!c.down) items.push(['Make a token copy', () => act({ type: 'token', copy: id, x: Math.min(0.95, c.x + 0.05), y: Math.min(0.95, c.y + 0.05) })]);
      items.push(null);
    } else {
      items.push(['Play', () => play(id, c, false)], ['Play face down', () => play(id, c, true)], null);
    }
    if (zone !== 'hand') items.push(['To your hand', to('hand')]);
    if (zone !== 'graveyard') items.push([c.token ? 'Remove token' : 'To the graveyard', to('graveyard')]);
    if (!c.token) {
      if (zone !== 'exile') items.push(['Exile', to('exile')]);
      items.push(['To the top of your library', to('library')], ['To the bottom of your library', to('library', { bottom: true })]);
      if (c.cmdr && zone !== 'command') items.push(['To the command zone', to('command')]);
    }
    openMenu(e, items);
  }

  function openMenu(at, items) {
    closeMenu();
    hidePreview();
    menu = document.createElement('div');
    menu.className = 'bd-menu';
    items.forEach((it) => {
      if (!it) return menu.appendChild(Object.assign(document.createElement('div'), { className: 'menu-sep' }));
      const b = document.createElement('button');
      b.className = 'menu-item';
      b.textContent = it[0];
      b.addEventListener('click', () => { closeMenu(); it[1](); });
      menu.appendChild(b);
    });
    document.body.appendChild(menu);
    const r = at.getBoundingClientRect ? at.getBoundingClientRect() : null;
    const x = r ? r.left : at.clientX;
    const y = r ? r.bottom + 4 : at.clientY;
    menu.style.left = `${Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, x))}px`;
    menu.style.top = `${Math.max(8, Math.min(window.innerHeight - menu.offsetHeight - 8, y))}px`;
  }
  function closeMenu() {
    menu?.remove();
    menu = null;
  }

  // ---------- dragging cards ----------
  function onDown(e) {
    const el = e.target.closest('.bd-card');
    if (!el || e.button !== 0 || el.dataset.owner !== me) return;
    drag = { el, id: el.dataset.id, zone: el.dataset.zone, x: e.clientX, y: e.clientY, started: false, ghost: null, over: null };
  }

  const dropAt = (x, y) => document.elementFromPoint(x, y)?.closest('#board [data-drop]') || null;

  function onMove(e) {
    if (!drag) return;
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
      drag.started = true;
      hidePreview();
      const r = drag.el.getBoundingClientRect();
      const ghost = drag.el.cloneNode(true);
      ghost.classList.add('bd-ghost');
      ghost.classList.remove('tapped');
      ghost.style.width = `${drag.el.offsetWidth}px`;
      // Keep hold of the card where it was grabbed.
      drag.dx = drag.x - (r.left + r.width / 2);
      drag.dy = drag.y - (r.top + r.height / 2);
      document.body.appendChild(ghost);
      drag.ghost = ghost;
      drag.el.classList.add('lifting');
      document.body.classList.add('dragging-card');
    }
    drag.ghost.style.left = `${e.clientX - drag.dx}px`;
    drag.ghost.style.top = `${e.clientY - drag.dy}px`;
    const over = dropAt(e.clientX, e.clientY) || window.Marks?.tileAt?.(e.clientX, e.clientY) || null;
    if (over !== drag.over) {
      drag.over?.classList.remove('drop-target');
      over?.classList.add('drop-target');
      drag.over = over;
    }
  }

  function onUp(e, cancelled) {
    if (!drag) return;
    const d = drag;
    drag = null;
    d.over?.classList.remove('drop-target');
    d.ghost?.remove();
    d.el.classList.remove('lifting');
    document.body.classList.remove('dragging-card');
    if (!d.started) {
      if (!cancelled && e.target.closest?.('.bd-card') === d.el) clicked(d.el);
      return;
    }
    const target = cancelled ? null : dropAt(e.clientX, e.clientY);
    if (target) {
      let to = target.dataset.drop;
      const action = { type: 'move', id: d.id, to };
      // The mana row is part of the battlefield. A land dragged out of it onto the open battlefield stays out.
      if (to === 'mana') { to = 'battlefield'; action.to = to; action.mana = true; }
      else if (to === 'battlefield' && cardOf(d.id)?.card?.mana) action.mana = false;
      if (to === 'battlefield' && action.mana !== true) {
        const r = target.getBoundingClientRect();
        // The whole card stays inside the battlefield: 0 and 1 are the card touching an edge.
        const cw = d.el.offsetWidth;
        const ch = d.el.offsetHeight;
        if (target.dataset.seat !== me) action.on = target.dataset.seat; // onto another player's battlefield
        action.x = (e.clientX - d.dx - r.left - cw / 2) / Math.max(1, r.width - cw);
        action.y = (e.clientY - d.dy - r.top - ch / 2) / Math.max(1, r.height - ch);
        // A card dragged around the battlefield keeps its face; one played from elsewhere is face up.
      }
      if (to !== d.zone || to === 'battlefield') act(action);
    } else if (!cancelled && window.Marks?.tileAt?.(e.clientX, e.clientY)) {
      // Onto a video: a sticker of that card, as from a deck list.
      const c = cardOf(d.id)?.card;
      if (c?.image && !c.down) {
        const face = picture(c);
        window.Marks.dropCard(e.clientX, e.clientY, { type: 'card', name: face.name, image: face.image, imageLarge: face.imageLarge, typeLine: c.typeLine, power: c.power, toughness: c.toughness, custom: c.custom });
      }
    }
    if (dirty) { dirty = false; render(); }
  }

  // A card dragged from the Decks panel (a custom card, or one from a deck list) onto a
  // battlefield becomes a card there. Returns false when the spot is not a battlefield.
  function dropListCard(cx, cy, card) {
    const field = root().hidden ? null : document.elementFromPoint(cx, cy)?.closest('#board .bd-field[data-seat]');
    if (!field) return false;
    if (!mine()) { say('Put a deck on the board first.'); return true; }
    const r = field.getBoundingClientRect();
    const cw = field.querySelector('.bd-card')?.offsetWidth || 90;
    const action = {
      type: 'token',
      x: (cx - r.left - cw / 2) / Math.max(1, r.width - cw),
      y: (cy - r.top - cw * 0.7) / Math.max(1, r.height - cw * 1.4),
    };
    if (card.key) action.card = card.key;
    else action.deckCard = card.name;
    if (field.dataset.seat !== me) action.on = field.dataset.seat;
    act(action);
    return true;
  }

  // A card found with the card search (the sticker editor's "find a card"), clicked onto a
  // battlefield: the server looks it up again by name and puts the card there.
  function placeFound(tileName, x, y, card) {
    const seat = String(tileName).startsWith('board:') ? tileName.slice(6) : null;
    if (!seat || !card.name) return false;
    if (!mine()) { say('Put a deck on the board first.'); return true; }
    act({ type: 'token', find: card.name, x, y, on: seat === me ? undefined : seat });
    return true;
  }

  // For marks.js. Where a battlefield card is on its battlefield (0-1 across and down), for a
  // sticker stuck to it: at the bottom right, where a creature's size is printed.
  function anchor(id) {
    for (const field of fields.values()) {
      if (!field.isConnected) continue;
      const card = [...field.querySelectorAll('.bd-card')].find((c) => c.dataset.id === id);
      if (!card) continue;
      const f = field.getBoundingClientRect();
      // offsetLeft and offsetTop are the card's middle: it is placed by its middle.
      const x = (card.offsetLeft + card.offsetWidth * 0.16) / f.width;
      const y = (card.offsetTop + card.offsetHeight * 0.34) / f.height;
      return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
    }
    return null;
  }
  // The card at a spot on someone's battlefield ("board:Ann", 0-1 across and down), topmost first.
  function cardAt(tileName, x, y) {
    const field = fields.get(String(tileName).replace(/^board:/, ''));
    if (!field?.isConnected || !String(tileName).startsWith('board:')) return undefined;
    const f = field.getBoundingClientRect();
    const px = f.left + x * f.width;
    const py = f.top + y * f.height;
    const hit = document.elementsFromPoint(px, py).find((n) => n.closest?.('.bd-card'));
    return hit?.closest('.bd-card').dataset.id;
  }

  // Every card I can see on the boards (for the rules quick reference).
  const cards = () => Object.values(state).flatMap((b) => [...b.battlefield, ...b.graveyard, ...b.exile, ...b.command, ...(b.hand || [])]).filter((c) => c.name);

  const cardName = (id) => { const c = cardOf(id)?.card; return c ? (c.name || 'a face-down card') : null; };

  return { init, update, placeFound, cards, anchor, cardAt, cardName, dropListCard };
})();
