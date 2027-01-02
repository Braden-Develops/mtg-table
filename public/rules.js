/* Rules quick reference: the Comprehensive Rules and their glossary, searched in this browser.
   The server hands over the whole text once (server/rules.js); nothing is sent while you type.
   Keywords of the cards that have a tag on the table are offered as one-click searches. */
window.Rules = (() => {
  const $ = (id) => document.getElementById(id);
  const code = location.pathname.split('/').pop();
  const COMMON = ['Priority', 'The stack', 'State-based actions', 'Combat damage', 'Commander', 'Mulligan', 'Replacement effects', 'Layer'];
  const MAX = 80;

  let data = null; // { effective, rules: [{ n, t, x?, low }], glossary: [{ n, t, low }] }
  let loading = null;
  let failed = '';

  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const isTitle = (r) => /^\d{3}\.\d+$/.test(r.n) && r.t.length < 60 && !/[.:]$/.test(r.t);

  function load() {
    if (data) return Promise.resolve(data);
    loading ||= fetch(`/api/rules?code=${encodeURIComponent(code)}`)
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || 'The rules could not be loaded.');
        for (const r of body.rules) r.low = `${r.t} ${(r.x || []).join(' ')}`.toLowerCase();
        for (const g of body.glossary) g.low = `${g.n} ${g.t}`.toLowerCase();
        data = body;
        failed = '';
        return data;
      })
      .catch((err) => { failed = err.message; loading = null; return null; });
    return loading;
  }

  // What to show for a search: { glossary: [...], rules: [...], more }
  function find(q) {
    const query = q.trim().toLowerCase().replace(/^the\s+/, '');
    if (!query) return null;
    // A rule number: that rule and everything under it.
    if (/^\d{1,3}(\.\d*[a-z]?)?\.?$/.test(query)) {
      const n = query.replace(/\.$/, '');
      const whole = /^\d{3}\.\d+$/.test(n);
      const under = data.rules.filter((r) => r.n === n || (whole ? r.n.startsWith(n) && /^[a-z]$/.test(r.n.slice(n.length)) : r.n.startsWith(n.includes('.') ? n : `${n}.`)));
      return { glossary: [], rules: under.slice(0, MAX), more: Math.max(0, under.length - MAX) };
    }
    const words = query.split(/\s+/).filter(Boolean);
    // Words match from their start: "layers" is not found in "players".
    const tests = words.map((w) => new RegExp('(^|[^a-z0-9])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const has = (low) => tests.every((t) => t.test(low));
    const glossary = data.glossary.filter((g) => has(g.low)).map((g) => {
      const name = g.n.toLowerCase();
      return { g, rank: name === query ? 0 : name.startsWith(query) ? 1 : has(name) ? 2 : 3 };
    }).sort((a, b) => a.rank - b.rank || a.g.n.length - b.g.n.length);
    // A rule or section that is named after the search ("702.19. Trample", "704. State-Based
    // Actions") comes first, with all its parts.
    const section = (r) => /^\d{3}$/.test(r.n);
    const named = data.rules.filter((r) => (isTitle(r) || section(r)) && has(r.t.toLowerCase()))
      .sort((a, b) => (a.t.toLowerCase() === query ? 0 : 1) - (b.t.toLowerCase() === query ? 0 : 1) || a.t.length - b.t.length).slice(0, 3);
    const picked = new Set();
    const rules = [];
    for (const head of named) {
      let n = 0;
      for (const r of data.rules) {
        const part = section(head) ? r.n.startsWith(head.n + '.') : r.n.startsWith(head.n) && /^[a-z]$/.test(r.n.slice(head.n.length));
        if ((r === head || part) && !picked.has(r) && n++ < 45) { picked.add(r); rules.push(r); }
      }
    }
    const rest = data.rules.filter((r) => !picked.has(r) && has(r.low));
    const room = Math.max(0, MAX - rules.length);
    return {
      glossary: glossary.filter((o) => o.rank < 3).slice(0, 6).map((o) => o.g).concat(glossary.filter((o) => o.rank === 3).slice(0, 4).map((o) => o.g)),
      rules: rules.concat(rest.slice(0, room)),
      more: Math.max(0, rest.length - room),
      words,
    };
  }

  // Text with the searched words marked and rule numbers made into links.
  function rich(text, words = []) {
    let html = esc(text);
    html = html.replace(/\b(\d{3}(?:\.\d+[a-z]?)?)\b(?=[^<]*(?:<|$))/g, (m, n, at, all) => (/rules?\s+$|–$|-$|and\s+$|,\s+$/i.test(all.slice(Math.max(0, at - 8), at)) || n.includes('.') ? `<a href="#" data-rule="${n}">${n}</a>` : m));
    const marks = words.filter((w) => w.length > 1).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (marks.length) html = html.replace(new RegExp(`(${marks.join('|')})(?![^<]*>)`, 'gi'), '<mark>$1</mark>');
    return html;
  }

  function render() {
    const body = $('rules-body');
    const q = $('rules-search').value;
    if (!data) {
      body.innerHTML = `<p class="muted">${failed ? esc(failed) : 'Loading the rules…'}</p>`;
      return;
    }
    $('rules-note').textContent = `Comprehensive Rules of ${data.effective}`;
    const found = find(q);
    if (!found) {
      body.innerHTML = '<p class="muted">Type a keyword, a phrase or a rule number. Searching happens on this computer, as you type.</p>';
      return;
    }
    if (!found.glossary.length && !found.rules.length) {
      body.innerHTML = '<p class="muted">Nothing in the rules matches that.</p>';
      return;
    }
    const parts = [];
    for (const g of found.glossary) {
      parts.push(`<div class="rule gloss"><b>${rich(g.n, found.words)}</b><p>${rich(g.t, found.words).replace(/\n/g, '<br>')}</p></div>`);
    }
    for (const r of found.rules) {
      const head = !r.n.includes('.') || isTitle(r);
      parts.push(`<div class="rule${head ? ' head' : ''}"><a href="#" class="num" data-rule="${r.n}">${r.n}</a><div><p>${rich(r.t, found.words)}</p>${(r.x || []).map((x) => `<p class="ex">${rich(x, found.words)}</p>`).join('')}</div></div>`);
    }
    if (found.more) parts.push(`<p class="muted small">${found.more} more rules match. Add a word to narrow it down.</p>`);
    body.innerHTML = parts.join('');
    body.scrollTop = 0;
  }

  function chips() {
    const onTable = [...new Set([...(window.Marks?.taggedCards?.() || []), ...(window.Board?.cards?.() || [])].flatMap((c) => c.keywords || []))].sort();
    const chip = (k) => `<button type="button" class="chip" data-q="${esc(k)}">${esc(k)}</button>`;
    $('rules-chips').innerHTML = (onTable.length ? `<span class="muted small">On the table:</span>${onTable.map(chip).join('')}` : `<span class="muted small">Common:</span>${COMMON.map(chip).join('')}`);
  }

  function search(q) {
    $('rules-search').value = q;
    render();
  }

  function open(q) {
    const dlg = $('rules-dialog');
    chips();
    if (!dlg.open) dlg.showModal();
    if (q !== undefined) $('rules-search').value = q;
    render();
    load().then(render);
    $('rules-search').focus();
    $('rules-search').select();
  }

  let timer = null;
  $('rules-btn')?.addEventListener('click', () => open());
  $('rules-done')?.addEventListener('click', () => $('rules-dialog').close());
  $('rules-search')?.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(render, 80); });
  $('rules-chips')?.addEventListener('click', (e) => { const b = e.target.closest('[data-q]'); if (b) search(b.dataset.q); });
  $('rules-body')?.addEventListener('click', (e) => {
    const a = e.target.closest('[data-rule]');
    if (!a) return;
    e.preventDefault();
    // A part of a rule ("702.19b") opens the whole rule it belongs to.
    search(a.dataset.rule.replace(/[a-z]$/, ''));
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'r' && e.key !== 'R') return;
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
    if ($('room')?.hidden || document.querySelector('dialog[open], .menu.open')) return;
    e.preventDefault();
    open();
  });

  return { open, search };
})();
