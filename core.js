// Odds board core: data fetching + math. Works in the browser and in Node 18+.
(function (root) {
  const GAMMA = 'https://gamma-api.polymarket.com';
  const ODDS = 'https://api.the-odds-api.com/v4';

  const SPORTS = [
    { id: 'nba', name: 'NBA', tag: 745, odds: 'basketball_nba', soccer: false },
    { id: 'nfl', name: 'NFL', tag: 450, odds: 'americanfootball_nfl', soccer: false },
    { id: 'cfb', name: 'NCAAF', tag: 100351, odds: 'americanfootball_ncaaf', soccer: false },
    { id: 'cbb', name: 'NCAAM', tag: 102114, odds: 'basketball_ncaab', soccer: false },
    { id: 'cwbb', name: 'NCAAW', tag: 102780, odds: 'basketball_wncaab', soccer: false },
    { id: 'epl', name: 'EPL', tag: 306, odds: 'soccer_epl', soccer: true },
    { id: 'lal', name: 'La Liga', tag: 780, odds: 'soccer_spain_la_liga', soccer: true },
    { id: 'sea', name: 'Serie A', tag: 101962, odds: 'soccer_italy_serie_a', soccer: true },
    { id: 'bun', name: 'Bundesliga', tag: 1494, odds: 'soccer_germany_bundesliga', soccer: true },
    { id: 'fl1', name: 'Ligue 1', tag: 102070, odds: 'soccer_france_ligue_one', soccer: true },
    { id: 'ucl', name: 'UCL', tag: 100977, odds: 'soccer_uefa_champs_league', soccer: true },
  ];

  // ---------- odds math ----------
  const amToDec = a => (a > 0 ? 1 + a / 100 : 1 + 100 / -a);
  const decToAm = d => (d >= 2 ? Math.round((d - 1) * 100) : Math.round(-100 / (d - 1)));
  const probToAm = p => (p > 0 && p < 1 ? decToAm(1 / p) : null);
  const fmtAm = a => (a == null || !isFinite(a) ? '—' : a > 0 ? '+' + a : String(a));
  const fmtPct = p => (p == null || !isFinite(p) ? '—' : (p * 100).toFixed(1) + '%');
  // boost multiplies profit: boosted dec = 1 + (dec-1)*(1+b)
  function boost(am, boostPct, fair, stake) {
    const d = amToDec(am);
    const bd = 1 + (d - 1) * (1 + (boostPct || 0) / 100);
    const out = { dec: bd, am: decToAm(bd), be: 1 / bd };
    if (fair != null) { out.ev = fair * bd - 1; if (stake) out.evUsd = out.ev * stake; }
    if (stake) out.toWin = stake * (bd - 1);
    return out;
  }

  // ---------- name matching ----------
  const STOP = new Set(['fc', 'cf', 'afc', 'sc', 'ac', 'ssc', 'the', 'de', 'cd', 'ud', 'rc', 'rcd', 'sv', 'vfb', 'vfl', 'tsg', 'bsc', '1', 'as', 'ogc', 'losc', 'stade', 'club', 'real', 'st', 'state', 'university']);
  function toks(name) {
    return String(name || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .replace(/\(w\)/g, ' ').replace(/&/g, ' and ').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).map(t => (t === 'st' ? 'state' : t));
  }
  function sameTeam(a, b) {
    const A = toks(a), B = toks(b);
    if (!A.length || !B.length) return false;
    if (A.join(' ') === B.join(' ')) return true;
    const sa = new Set(A), sb = new Set(B);
    const sub = (x, y) => [...x].every(t => y.has(t));
    if (sub(sa, sb) || sub(sb, sa)) return true;
    // loose: compare significant tokens only
    const ka = A.filter(t => !STOP.has(t)), kb = B.filter(t => !STOP.has(t));
    if (!ka.length || !kb.length) return false;
    const ska = new Set(ka), skb = new Set(kb);
    return sub(ska, skb) || sub(skb, ska);
  }

  // ---------- Polymarket ----------
  const parse = s => { try { return typeof s === 'string' ? JSON.parse(s) : s || []; } catch { return []; } };
  const baseSlug = s => String(s).replace(/-(more-markets|total-corners|halftime-result|exact-score|player-props)$/, '');

  async function pmMarkets(sport, fetchFn = fetch, hoursAhead = 24) {
    const now = Date.now();
    const min = new Date(now - 4.5 * 3600e3).toISOString();
    const max = new Date(now + hoursAhead * 3600e3).toISOString();
    const get = async (type, off) => {
      const u = `${GAMMA}/markets?sports_market_types=${type}&closed=false&tag_id=${sport.tag}` +
        `&end_date_min=${min}&end_date_max=${max}&limit=100&offset=${off}`;
      const r = await fetchFn(u);
      if (r.status === 422) return [];
      if (!r.ok) throw new Error('Polymarket HTTP ' + r.status);
      return r.json();
    };
    const one = async type => {
      const out = [];
      for (let off = 0; off <= 2000; off += 400) {
        const pages = await Promise.all([0, 1, 2, 3].map(i => off + i * 100 <= 2000 ? get(type, off + i * 100) : []));
        let done = false;
        for (const p of pages) { out.push(...p); if (p.length < 100) { done = true; break; } }
        if (done) break;
      }
      return out;
    };
    const parts = await Promise.all(['moneyline', 'spreads', 'totals'].map(one));
    return parts.flat();
  }

  function pmGames(markets, sport) {
    const games = new Map();
    for (const m of markets) {
      const ev = (m.events && m.events[0]) || {};
      const key = baseSlug(ev.slug || m.slug);
      let g = games.get(key);
      if (!g) {
        const title = String(ev.title || m.question || '').replace(/ - More Markets$/, '').replace(/\s*\(W\)$/, '');
        const teams = title.split(/\s+vs\.?\s+/i);
        g = { key, sport: sport.id, title, teams: teams.length === 2 ? teams : [title, ''], start: null,
          live: null, ml: null, mlRaw: [], spreads: [], totals: [], url: 'https://polymarket.com/event/' + key };
        games.set(key, g);
      }
      if (!ev.slug || !/-more-markets$/.test(ev.slug)) {
        if (ev.title && !g.titleFixed) { ev.title = ev.title.replace(/\s*\(W\)$/, ''); const t = ev.title.split(/\s+vs\.?\s+/i); if (t.length === 2) { g.teams = t; g.title = ev.title; g.titleFixed = true; } }
      }
      const st = m.gameStartTime ? new Date(m.gameStartTime.replace(' ', 'T').replace(/\+00$/, 'Z')) : new Date(ev.startTime || m.endDate);
      if (!g.start || st < g.start) g.start = st;
      if (ev.score || ev.period || ev.live) g.live = { score: ev.score || '', period: ev.period || '', elapsed: ev.elapsed || '', live: !!ev.live, ended: !!ev.ended };
      const bid = m.bestBid == null ? null : +m.bestBid, ask = m.bestAsk == null ? null : +m.bestAsk;
      const ok = bid != null && ask != null && bid > 0 && ask < 1 && ask > bid && m.acceptingOrders !== false;
      const mid = ok ? (bid + ask) / 2 : null;
      const outs = parse(m.outcomes);
      const rec = { bid: ok ? bid : null, ask: ok ? ask : null, mid, width: ok ? ask - bid : 1, liq: +m.liquidityNum || 0, tok: parse(m.clobTokenIds)[0] };
      const t = m.sportsMarketType;
      if (t === 'moneyline') g.mlRaw.push({ ...rec, outs, title: m.groupItemTitle || '' });
      else if (t === 'spreads') g.spreads.push({ ...rec, team: outs[0], other: outs[1], line: +m.line });
      else if (t === 'totals') g.totals.push({ ...rec, line: +m.line });
    }
    for (const g of games.values()) finalize(g, sport);
    return [...games.values()].filter(g => g.ml || g.spreads.length || g.totals.length).sort((a, b) => a.start - b.start);
  }

  function finalize(g, sport) {
    g.ml = null;
    if (sport.soccer && g.mlRaw.length >= 2) {
      const pick = name => g.mlRaw.find(x => name === 'draw' ? /^draw/i.test(x.title) : (!/^draw/i.test(x.title) && sameTeam(x.title, name)));
      const sides = [pick(g.teams[0]), pick('draw'), pick(g.teams[1])];
      if (sides.every(Boolean)) {
        const sum = sides.reduce((s, x) => s + (x.mid || 0), 0);
        g.ml = { names: [g.teams[0], 'Draw', g.teams[1]],
          fair: sides.map(x => (x.mid && sum ? x.mid / sum : null)),
          buy: sides.map(x => x.ask), thin: sides.map(x => !!x.thin), width: Math.max(...sides.map(x => x.width)) };
      }
    } else if (g.mlRaw.length) {
      const x = g.mlRaw[0];
      if (x.outs.length === 2) {
        g.teams = [x.outs[0], x.outs[1]];
        g.ml = { names: x.outs, fair: x.mid == null ? [null, null] : [x.mid, 1 - x.mid],
          buy: [x.ask, x.bid == null ? null : 1 - x.bid], thin: [!!x.thin, !!x.thin], width: x.width };
      }
    }
    g.mainSpread = pickMain(g.spreads);
    g.mainTotal = pickMain(g.totals);
  }

  // Walk the CLOB order book for a $usd order on each main-market token.
  // Replaces top-of-book bid/ask with the average fill price for that size; mid becomes the depth mid.
  function fillAvg(levels, usd, side) {
    // levels: best first. buy side spends usd; sell side receives usd
    let spent = 0, shares = 0;
    for (const l of levels) {
      const pr = +l.price, sz = +l.size;
      const cost = side === 'ask' ? pr * sz : pr * sz;
      if (spent + cost >= usd) { const need = (usd - spent) / pr; shares += need; spent = usd; break; }
      spent += cost; shares += sz;
    }
    return spent >= usd - 1e-6 && shares > 0 ? spent / shares : null;
  }
  async function pmDepth(games, sport, usd = 500, fetchFn = fetch) {
    const recs = [];
    for (const g of games) {
      for (const x of g.mlRaw) recs.push(x);
      const sp = pickMain(g.spreads), tt = pickMain(g.totals);
      if (sp) recs.push(sp); if (tt) recs.push(tt);
    }
    const want = recs.filter(r => r.tok && r.top == null && r.bid != null);
    const chunks = [];
    for (let i = 0; i < want.length; i += 100) chunks.push(want.slice(i, i + 100));
    const books = {};
    await Promise.all(chunks.map(async c => {
      const r = await fetchFn('https://clob.polymarket.com/books', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(c.map(x => ({ token_id: x.tok }))) });
      if (!r.ok) throw new Error('Polymarket book HTTP ' + r.status);
      for (const b of await r.json()) books[b.asset_id] = b;
    }));
    for (const x of want) {
      const b = books[x.tok]; if (!b) continue;
      const bids = [...b.bids].sort((p, q) => q.price - p.price), asks = [...b.asks].sort((p, q) => p.price - q.price);
      if (!bids.length || !asks.length) continue;
      const tb = +bids[0].price, ta = +asks[0].price;
      const ab = fillAvg(bids, usd), aa = fillAvg(asks, usd, 'ask');
      x.top = { bid: x.bid, ask: x.ask, mid: x.mid };
      x.touch = { bid: tb, ask: ta, bidUsd: tb * +bids[0].size, askUsd: ta * +asks[0].size };
      if (ab == null || aa == null) { x.thin = 'unfillable'; x.bid = ab ?? x.bid; x.ask = aa ?? x.ask; }
      else {
        x.bid = ab; x.ask = aa; x.mid = (ab + aa) / 2; x.width = aa - ab;
        x.thin = (aa - ta > 0.015 || tb - ab > 0.015) ? 'slips' : false;
      }
    }
    for (const g of games) finalize(g, sport);
    return games;
  }

  function pickMain(arr) {
    let best = null;
    const m = x => (x.top ? x.top.mid : x.mid), w = x => (x.top ? x.top.ask - x.top.bid : x.width);
    for (const x of arr) {
      if (m(x) == null || w(x) > 0.12) continue;
      if (!best || Math.abs(m(x) - 0.5) < Math.abs(m(best) - 0.5)) best = x;
    }
    return best;
  }

  // fair prob that `team` covers `line` (team +3.5 => line=3.5), from PM spreads.
  // Whole-number lines use the two neighbouring half-point lines: p = win/(1-push), push returned too.
  function pmSpreadExact(g, team, line) {
    for (const x of g.spreads) {
      if (x.mid == null) continue;
      if (sameTeam(x.team, team) && Math.abs(x.line - line) < 1e-9) return { p: x.mid, buy: x.ask, width: x.width, thin: x.thin };
      if (sameTeam(x.other, team) && Math.abs(-x.line - line) < 1e-9) return { p: 1 - x.mid, buy: x.bid == null ? null : 1 - x.bid, width: x.width, thin: x.thin };
    }
    return null;
  }
  function pmSpreadFair(g, team, line) {
    if (Number.isInteger(line)) {
      const lo = pmSpreadExact(g, team, line - 0.5), hi = pmSpreadExact(g, team, line + 0.5);
      if (!lo || !hi) return null;
      const w = lo.p, q = Math.max(0, hi.p - lo.p);
      return { p: q < 1 ? w / (1 - q) : null, push: q, buy: null, width: Math.max(lo.width, hi.width) };
    }
    return pmSpreadExact(g, team, line);
  }
  function pmTotalExact(g, side, line) {
    const x = g.totals.find(t => t.mid != null && Math.abs(t.line - line) < 1e-9);
    if (!x) return null;
    return side === 'Over' ? { p: x.mid, buy: x.ask, width: x.width, thin: x.thin } : { p: 1 - x.mid, buy: x.bid == null ? null : 1 - x.bid, width: x.width, thin: x.thin };
  }
  function pmTotalFair(g, side, line) {
    if (Number.isInteger(line)) {
      const a = pmTotalExact(g, side, side === 'Over' ? line + 0.5 : line - 0.5); // strict win
      const b = pmTotalExact(g, side, side === 'Over' ? line - 0.5 : line + 0.5); // win or push
      if (!a || !b) return null;
      const w = a.p, q = Math.max(0, b.p - a.p);
      return { p: q < 1 ? w / (1 - q) : null, push: q, buy: null, width: Math.max(a.width, b.width) };
    }
    return pmTotalExact(g, side, line);
  }

  // ---------- The Odds API ----------
  async function oddsPull(sport, key, books, fetchFn = fetch, markets = 'h2h,spreads,totals') {
    const u = `${ODDS}/sports/${sport.odds}/odds?apiKey=${encodeURIComponent(key)}&markets=${markets}&oddsFormat=american` +
      `&bookmakers=${encodeURIComponent(books.join(','))}`;
    const r = await fetchFn(u);
    const remaining = r.headers.get('x-requests-remaining'), used = r.headers.get('x-requests-used');
    if (!r.ok) {
      let msg = 'HTTP ' + r.status; try { const j = await r.json(); msg = j.message || msg; } catch {}
      if (r.status === 404) return { events: [], remaining, used, note: 'No ' + sport.name + ' odds listed right now' };
      throw new Error('Odds API: ' + msg);
    }
    return { events: await r.json(), remaining, used };
  }
  // free endpoint (0 credits): schedule only, used to see which leagues have games in progress
  async function oddsEvents(sport, key, fetchFn = fetch) {
    const r = await fetchFn(`${ODDS}/sports/${sport.odds}/events?apiKey=${encodeURIComponent(key)}`);
    if (r.status === 404) return [];
    if (!r.ok) { let msg = 'HTTP ' + r.status; try { const j = await r.json(); msg = j.message || msg; } catch {} throw new Error('Odds API: ' + msg); }
    return r.json();
  }
  const GAME_HOURS = { nfl: 4, cfb: 4.2, nba: 3, cbb: 2.6, cwbb: 2.6 };
  function isLive(sport, commence, now = Date.now()) {
    const t = new Date(commence).getTime();
    return t <= now && now < t + (GAME_HOURS[sport.id] || 2.3) * 3600e3;
  }
  // Stale-line scan: for every book price, compare to the median no-vig probability of the OTHER books
  // quoting the same market and line. Flag when the book's (fee-adjusted) price beats that consensus by thrPct.
  function staleScan(events, sport, thrPct = 4, liveOnly = true, now = Date.now()) {
    const alerts = [];
    const med = a => { const b = [...a].sort((x, y) => x - y), n = b.length; return n % 2 ? b[(n - 1) / 2] : (b[n / 2 - 1] + b[n / 2]) / 2; };
    for (const e of events || []) {
      const live = isLive(sport, e.commence_time, now);
      if (liveOnly && !live) continue;
      if (!live && new Date(e.commence_time) < now) continue;
      const g = merge([], [e], sport)[0];
      const seen = new Set();
      for (const o of g.offers) {
        const k = o.book + '|' + o.market + '|' + o.name + '|' + o.point;
        if (seen.has(k)) continue; seen.add(k);
        const others = devigList(g, o.market, o.market === 'totals' ? o.name : o.name, o.point, b => b !== o.book && b !== 'polymarket');
        if (others.length < 2) continue;
        const cons = med(others.map(x => x.p));
        const net = netDec(o.book, amToDec(o.price));
        const ev = cons * net - 1;
        if (ev * 100 < thrPct) continue;
        const ageS = o.at ? Math.round((now - new Date(o.at)) / 1000) : null;
        const label = o.market === 'h2h' ? (o.name === 'Draw' ? 'Draw' : shortName(o.name) + ' ML')
          : o.market === 'spreads' ? shortName(o.name) + ' ' + (o.point > 0 ? '+' : '') + o.point
          : o.name + ' ' + o.point;
        alerts.push({ id: e.id + '|' + k, eventId: e.id, sport: sport.id, title: e.away_team + ' @ ' + e.home_team, live,
          market: o.market, label, book: o.book, price: o.price, cons, consAm: probToAm(cons), ev, ageS,
          others: others.map(x => ({ book: x.book, am: probToAm(x.p) })) });
      }
    }
    return alerts.sort((a, b) => b.ev - a.ev);
  }

  // attach odds events to PM games (or create book-only games)
  function merge(pmList, oddsEvents, sport) {
    const games = pmList.map(g => ({ ...g, offers: [] }));
    for (const e of oddsEvents || []) {
      const t = new Date(e.commence_time);
      let g = games.find(x => Math.abs(x.start - t) < 6 * 3600e3 &&
        ((sameTeam(x.teams[0], e.home_team) && sameTeam(x.teams[1], e.away_team)) ||
         (sameTeam(x.teams[0], e.away_team) && sameTeam(x.teams[1], e.home_team))));
      if (!g) {
        g = { key: 'odds-' + e.id, oddsIds: [], sport: sport.id, title: e.away_team + ' @ ' + e.home_team,
          teams: sport.soccer ? [e.home_team, e.away_team] : [e.away_team, e.home_team], start: t, ml: null,
          spreads: [], totals: [], offers: [], bookOnly: true };
        games.push(g);
      }
      (g.oddsIds = g.oddsIds || []).push(e.id);
      for (const b of e.bookmakers || []) for (const mk of b.markets || []) for (const o of mk.outcomes || []) {
        g.offers.push({ book: b.key, title: b.title, market: mk.key, name: o.name, price: o.price, point: o.point, at: mk.last_update || b.last_update });
      }
    }
    games.sort((a, b) => a.start - b.start);
    return games;
  }

  // book-consensus devig for a 2/3-way market at the same line (fallback when PM lacks it)
  const SHARP = new Set(['pinnacle', 'kalshi', 'novig', 'prophetx', 'circasports', 'betopenly', 'polymarket_us', 'betfair_ex_eu', 'betfair_ex_uk', 'matchbook', 'lowvig']);
  function devigList(g, market, name, point, filter) {
    const byBook = {};
    for (const o of g.offers || []) {
      if (o.market !== market || (filter && !filter(o.book))) continue;
      if (market !== 'h2h' && o.point == null) continue;
      (byBook[o.book] = byBook[o.book] || []).push(o);
    }
    const ps = [];
    for (const [book, list] of Object.entries(byBook)) {
      let me, rest;
      if (market === 'totals') {
        me = list.find(o => o.name === name && o.point === point);
        rest = list.filter(o => o !== me && o.point === point);
      } else if (market === 'spreads') {
        me = list.find(o => sameTeam(o.name, name) && o.point === point);
        rest = list.filter(o => o !== me && o.point === -point);
      } else {
        me = list.find(o => (name === 'Draw' ? o.name === 'Draw' : o.name !== 'Draw' && sameTeam(o.name, name)));
        rest = list.filter(o => o !== me);
      }
      if (!me || !rest.length) continue;
      const imp = [me, ...rest].map(o => 1 / amToDec(o.price));
      const sum = imp.reduce((x, y) => x + y, 0);
      ps.push({ book, p: imp[0] / sum });
    }
    return ps;
  }
  function bookFair(g, market, name, point) {
    const ps = devigList(g, market, name, point);
    return ps.length ? ps.reduce((a, b) => a + b.p, 0) / ps.length : null;
  }
  // Fair = average of PM (depth mid) and every sharp source quoting the same line.
  function blend(g, market, name, point, pmP) {
    const parts = [];
    if (pmP != null) parts.push({ book: 'PM', p: pmP });
    if (root.OB.opts.blend) parts.push(...devigList(g, market, name, point, b => SHARP.has(b)));
    if (!parts.length) { const p = bookFair(g, market, name, point); return { p, src: p == null ? '' : 'books', parts: [] }; }
    return { p: parts.reduce((a, b) => a + b.p, 0) / parts.length, src: parts.map(x => x.book).join('+'), parts };
  }
  // confidence of a fair price: high = PM or Pinnacle plus at least one more source;
  // med = PM or Pinnacle alone; low = exchanges only or plain book consensus.
  function conf(b) {
    const ref = b.parts.some(x => x.book === 'PM' || x.book === 'pinnacle');
    if (!b.parts.length) return b.p == null ? 'none' : 'low';
    if (ref && b.parts.length >= 2) return 'high';
    return ref ? 'med' : 'low';
  }

  // exchange fees, as % of winnings (sportsbook prices already include their vig)
  function feePct(book) { const f = root.OB.opts.fees || {}; return +(f[book] ?? 0) || 0; }
  function netDec(book, dec) { return 1 + (dec - 1) * (1 - feePct(book) / 100); }
  // a book's hold (vig) on the market this offer belongs to: sum of implied probs - 1
  function holdOf(g, o) {
    const sib = (g.offers || []).filter(x => x.book === o.book && x.market === o.market &&
      (o.market === 'h2h' || (o.market === 'totals' ? x.point === o.point : x.point === -o.point || x === o)));
    if (sib.length < 2) return null;
    return sib.reduce((a, x) => a + 1 / amToDec(x.price), 0) - 1;
  }

  // build rows for one game: [{market,label,fair,fairSrc,pmBuy,best:{book,price,point,ev},offers:[...]}]
  function rows(g) {
    const out = [];
    const offersFor = (market, test) => g.offers ? g.offers.filter(o => o.market === market && test(o)) : [];
    const rank = list => list.map(o => ({ ...o, hold: holdOf(g, o), net: netDec(o.book, amToDec(o.price)), stale: !!o.at && Date.now() - new Date(o.at) > (Date.now() > g.start ? 3 : 20) * 60e3, ev: o.fair == null ? null : (1 - (o.push || 0)) * (o.fair * netDec(o.book, amToDec(o.price)) - 1) }))
      .sort((a, b) => (b.ev ?? -9) - (a.ev ?? -9) || b.net - a.net);
    // moneyline
    const mlNames = g.ml ? g.ml.names : (g.offers || []).some(o => o.market === 'h2h' && o.name === 'Draw') ? [g.teams[0], 'Draw', g.teams[1]] : g.teams;
    mlNames.forEach((name, i) => {
      const b = blend(g, 'h2h', name, null, g.ml ? g.ml.fair[i] : null), fair = b.p;
      const offers = rank(offersFor('h2h', o => (name === 'Draw' ? o.name === 'Draw' : o.name !== 'Draw' && sameTeam(o.name, name))).map(o => ({ ...o, fair })));
      out.push({ market: 'ML', label: name, fair, conf: conf(b), src: b.src, parts: b.parts, pmFair: g.ml ? g.ml.fair[i] : null, thin: g.ml ? g.ml.thin[i] : false, pmBuy: g.ml ? g.ml.buy[i] : null, offers });
    });
    // spreads: main PM line, plus any book lines
    const sp = g.mainSpread;
    const spreadSides = [];
    if (sp) spreadSides.push([sp.team, sp.line], [sp.other, -sp.line]);
    else {
      const bo = (g.offers || []).filter(o => o.market === 'spreads');
      for (const t of g.teams) { const o = bo.find(x => sameTeam(x.name, t)); if (o) spreadSides.push([t, o.point]); }
    }
    for (const [team, line] of spreadSides) {
      const pmf = pmSpreadFair(g, team, line);
      const fairAt = (pt) => { const f = pmSpreadFair(g, team, pt); return { p: blend(g, 'spreads', team, pt, f ? f.p : null).p, push: f ? f.push || 0 : 0 }; };
      const offers = rank(offersFor('spreads', o => sameTeam(o.name, team) && o.point != null && Math.sign(o.point || 0.0001) === Math.sign(line || 0.0001)).map(o => { const f = fairAt(o.point); return { ...o, fair: f.p, push: f.push || 0 }; }));
      const b = blend(g, 'spreads', team, line, pmf ? pmf.p : null), fair = b.p;
      out.push({ market: 'Spread', label: shortName(team) + ' ' + (line > 0 ? '+' : '') + line, team, line, fair, conf: conf(b), src: b.src, parts: b.parts, pmFair: pmf ? pmf.p : null, thin: pmf ? pmf.thin : false, pmBuy: pmf ? pmf.buy : null, offers });
    }
    // totals
    const tt = g.mainTotal;
    let tline = tt ? tt.line : ((g.offers || []).find(o => o.market === 'totals') || {}).point;
    if (tline != null) for (const side of ['Over', 'Under']) {
      const pmf = pmTotalFair(g, side, tline);
      const fairAt = pt => { const f = pmTotalFair(g, side, pt); return { p: blend(g, 'totals', side, pt, f ? f.p : null).p, push: f ? f.push || 0 : 0 }; };
      const offers = rank(offersFor('totals', o => o.name === side && o.point != null).map(o => { const f = fairAt(o.point); return { ...o, fair: f.p, push: f.push || 0 }; }));
      const b = blend(g, 'totals', side, tline, pmf ? pmf.p : null), fair = b.p;
      out.push({ market: 'Total', label: side + ' ' + tline, side, line: tline, fair, conf: conf(b), src: b.src, parts: b.parts, pmFair: pmf ? pmf.p : null, thin: pmf ? pmf.thin : false, pmBuy: pmf ? pmf.buy : null, offers });
    }
    return out;
  }

  // full PM ladders for the alt-lines view
  function ladders(g) {
    const sp = [];
    const seen = new Set();
    const a = g.teams[0];
    for (const x of g.spreads) {
      if (x.mid == null) continue;
      const fa = sameTeam(x.team, a) ? { line: x.line, p: x.mid } : { line: -x.line, p: 1 - x.mid };
      const k = fa.line; if (seen.has(k)) continue; seen.add(k);
      sp.push({ line: fa.line, pA: fa.p });
    }
    sp.sort((x, y) => x.line - y.line);
    const to = g.totals.filter(x => x.mid != null).map(x => ({ line: x.line, pOver: x.mid })).sort((x, y) => x.line - y.line);
    return { spreads: sp, totals: to };
  }

  function shortName(n) {
    const t = String(n || '').replace(/\s+(FC|CF|AFC)$/i, '');
    return t.length > 22 ? t.split(' ').slice(0, 2).join(' ') : t;
  }


  // ---------- futures ----------
  const FUTURES = [
    { id: 'sb', name: 'Super Bowl', pm: 'pro-football-2027-champion-20260729185915366', odds: 'americanfootball_nfl_super_bowl_winner' },
    { id: 'cfp', name: 'CFP title', pm: 'ncaa-football-2026-national-champion', odds: 'americanfootball_ncaaf_championship_winner' },
    { id: 'ncaam', name: 'NCAAM title', pm: '2027-mens-college-basketball-national-champion', odds: 'basketball_ncaab_championship_winner' },
    { id: 'nba', name: 'NBA title', pm: 'nba-2027-champion', odds: 'basketball_nba_championship_winner' },
  ];
  async function pmFuture(f, usd = 500, fetchFn = fetch) {
    const r = await fetchFn(`${GAMMA}/events?slug=${encodeURIComponent(f.pm)}`);
    if (!r.ok) throw new Error('Polymarket HTTP ' + r.status);
    const e = (await r.json())[0];
    if (!e) throw new Error('Polymarket market not found');
    const recs = [];
    for (const m of e.markets || []) {
      const name = m.groupItemTitle || '';
      if (m.closed || m.acceptingOrders === false || /^(other|team [a-z0-9]+)$/i.test(name)) continue;
      const bid = +m.bestBid || 0, ask = m.bestAsk == null ? null : +m.bestAsk;
      if (!(bid > 0) || ask == null || ask >= 1) continue;
      recs.push({ name, bid, ask, mid: (bid + ask) / 2, width: ask - bid, tok: parse(m.clobTokenIds)[0] });
    }
    if (usd > 1 && recs.length) {
      const books = {};
      for (let i = 0; i < recs.length; i += 100) {
        const c = recs.slice(i, i + 100);
        const rr = await fetchFn('https://clob.polymarket.com/books', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c.map(x => ({ token_id: x.tok }))) });
        if (rr.ok) for (const b of await rr.json()) books[b.asset_id] = b;
      }
      for (const x of recs) {
        const b = books[x.tok]; if (!b) continue;
        const bids = [...b.bids].sort((p, q) => q.price - p.price), asks = [...b.asks].sort((p, q) => p.price - q.price);
        if (!bids.length || !asks.length) continue;
        const ab = fillAvg(bids, usd), aa = fillAvg(asks, usd);
        x.thin = ab == null || aa == null || aa - +asks[0].price > 0.015 || +bids[0].price - ab > 0.015;
        // fair stays on top-of-book mids (depth on longshots inflates their mids and distorts the normalisation);
        // the $ size sets the buy price and the thin flag
        x.fillAsk = aa; // YES-book only; Polymarket's neg-risk matching adds liquidity this misses, so buy price stays top-of-book
      }
    }
    const sum = recs.reduce((a, x) => a + x.mid, 0);
    for (const x of recs) x.fair = sum > 0 ? x.mid / sum : null;
    return { title: e.title, outcomes: recs.sort((a, b) => b.fair - a.fair), url: 'https://polymarket.com/event/' + e.slug };
  }
  async function oddsOutrights(f, key, books, fetchFn = fetch) {
    const u = `${ODDS}/sports/${f.odds}/odds?apiKey=${encodeURIComponent(key)}&markets=outrights&oddsFormat=american&bookmakers=${encodeURIComponent(books.join(','))}`;
    const r = await fetchFn(u);
    const remaining = r.headers.get('x-requests-remaining');
    if (r.status === 404) return { offers: [], remaining, note: 'The Odds API has no ' + f.name + ' market right now' };
    if (!r.ok) { let msg = 'HTTP ' + r.status; try { const j = await r.json(); msg = j.message || msg; } catch {} throw new Error('Odds API: ' + msg); }
    const offers = [];
    for (const e of await r.json()) for (const b of e.bookmakers || []) for (const mk of b.markets || []) {
      const imp = (mk.outcomes || []).map(o => 1 / amToDec(o.price)), tot = imp.reduce((a, x) => a + x, 0);
      (mk.outcomes || []).forEach((o, i) => offers.push({ book: b.key, name: o.name, price: o.price, at: mk.last_update, devig: tot ? imp[i] / tot : null, hold: tot - 1 }));
    }
    return { offers, remaining };
  }
  // nets: "Team: +1234" per line; "other"/"field" applies to anyone unlisted
  function parseNets(txt) {
    const out = [];
    for (const line of String(txt || '').split(/\n/)) {
      const m = line.match(/^\s*(.+?)[\s:,=]+([+-]?)\$?([\d,]+(?:\.\d+)?)\s*$/);
      if (m) out.push({ name: m[1].trim(), net: (m[2] === '-' ? -1 : 1) * +m[3].replace(/,/g, '') });
    }
    return out;
  }
  // best name match: among sameTeam hits, the one with the most token overlap (so "Michigan" beats "Michigan State")
  function bestMatch(list, name, key = x => x.name) {
    const A = new Set(toks(name)); let best = null, bs = -1;
    for (const x of list) {
      if (!sameTeam(key(x), name)) continue;
      const B = new Set(toks(key(x))); const inter = [...A].filter(t => B.has(t)).length;
      const sc = inter / (A.size + B.size - inter);
      if (sc > bs) { bs = sc; best = x; }
    }
    return best;
  }
  function futureRows(pm, offers, nets) {
    const rows = (pm ? pm.outcomes : []).map(x => ({ name: x.name, pmFair: x.fair, fair: x.fair, buy: x.ask, thin: x.thin, offers: [] }));
    for (const o of offers || []) {
      let r = bestMatch(rows.filter(x => !x.bookOnly || true), o.name);
      if (!r) { r = { name: o.name, pmFair: null, fair: null, buy: null, offers: [], bookOnly: true }; rows.push(r); }
      r.offers.push(o);
    }
    for (const r of rows) {
      if (r.fair == null) {
        const ps = r.offers.map(o => o.devig).filter(x => x != null);
        r.fair = ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : null; r.low = true;
      }
      r.offers = r.offers.map(o => ({ ...o, ev: r.fair == null ? null : r.fair * netDec(o.book, amToDec(o.price)) - 1 }))
        .sort((a, b) => (b.ev ?? -9) - (a.ev ?? -9));
    }
    // drop book-only longshots the exchanges have already ruled out
    const live = rows.filter(r => !r.bookOnly || (r.fair != null && r.fair > 0.0005 && pm == null) || (pm && r.fair > 0.002));
    const other = (nets || []).find(n => /^(other|others|field|rest)$/i.test(n.name));
    let ev = 0, covered = 0;
    for (const r of live) {
      const n = bestMatch((nets || []).filter(x => !/^(other|others|field|rest)$/i.test(x.name)), r.name);
      r.net = n ? n.net : other ? other.net : null;
      if (r.net != null && r.fair != null) { ev += r.fair * r.net; covered += r.fair; }
    }
    if (other && covered < 1) ev += (1 - covered) * other.net;
    live.sort((a, b) => (b.fair ?? 0) - (a.fair ?? 0));
    return { rows: live, ev: (nets || []).length ? ev : null };
  }

  root.OB = { FUTURES, pmFuture, oddsOutrights, parseNets, futureRows, oddsEvents, isLive, staleScan, feePct, netDec, conf, opts: { blend: true, fees: { kalshi: 2, polymarket: 2, polymarket_us: 2, novig: 2, prophetx: 2 } }, SHARP, pmDepth, devigList, SPORTS, amToDec, decToAm, probToAm, fmtAm, fmtPct, boost, sameTeam, pmMarkets, pmGames, oddsPull, merge, rows, ladders, shortName, bookFair };
})(typeof window !== 'undefined' ? window : globalThis);
