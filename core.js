// Odds board core: data fetching + math. Works in the browser and in Node 18+.
(function (root) {
  const GAMMA = 'https://gamma-api.polymarket.com';
  const ODDS = 'https://api.the-odds-api.com/v4';

  const SPORTS = [
    { id: 'nba', name: 'NBA', tag: 745, odds: 'basketball_nba', soccer: false },
    { id: 'nfl', name: 'NFL', tag: 450, odds: 'americanfootball_nfl', soccer: false },
    { id: 'cfb', name: 'NCAAF', tag: 100351, odds: 'americanfootball_ncaaf', soccer: false },
    { id: 'cbb', name: 'NCAAM', tag: 102114, odds: 'basketball_ncaab', soccer: false },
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
      .replace(/&/g, ' and ').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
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
        const title = String(ev.title || m.question || '').replace(/ - More Markets$/, '');
        const teams = title.split(/\s+vs\.?\s+/i);
        g = { key, sport: sport.id, title, teams: teams.length === 2 ? teams : [title, ''], start: null,
          live: null, ml: null, mlRaw: [], spreads: [], totals: [], url: 'https://polymarket.com/event/' + key };
        games.set(key, g);
      }
      if (!ev.slug || !/-more-markets$/.test(ev.slug)) {
        if (ev.title && !g.titleFixed) { const t = ev.title.split(/\s+vs\.?\s+/i); if (t.length === 2) { g.teams = t; g.title = ev.title; g.titleFixed = true; } }
      }
      const st = m.gameStartTime ? new Date(m.gameStartTime.replace(' ', 'T').replace(/\+00$/, 'Z')) : new Date(ev.startTime || m.endDate);
      if (!g.start || st < g.start) g.start = st;
      if (ev.score || ev.period || ev.live) g.live = { score: ev.score || '', period: ev.period || '', elapsed: ev.elapsed || '', live: !!ev.live, ended: !!ev.ended };
      const bid = m.bestBid == null ? null : +m.bestBid, ask = m.bestAsk == null ? null : +m.bestAsk;
      const ok = bid != null && ask != null && bid > 0 && ask < 1 && ask > bid && m.acceptingOrders !== false;
      const mid = ok ? (bid + ask) / 2 : null;
      const outs = parse(m.outcomes);
      const rec = { bid: ok ? bid : null, ask: ok ? ask : null, mid, width: ok ? ask - bid : 1, liq: +m.liquidityNum || 0 };
      const t = m.sportsMarketType;
      if (t === 'moneyline') g.mlRaw.push({ ...rec, outs, title: m.groupItemTitle || '' });
      else if (t === 'spreads') g.spreads.push({ ...rec, team: outs[0], other: outs[1], line: +m.line });
      else if (t === 'totals') g.totals.push({ ...rec, line: +m.line });
    }
    for (const g of games.values()) {
      // moneyline
      if (sport.soccer && g.mlRaw.length >= 2) {
        const pick = name => g.mlRaw.find(x => name === 'draw' ? /^draw/i.test(x.title) : (!/^draw/i.test(x.title) && sameTeam(x.title, name)));
        const sides = [pick(g.teams[0]), pick('draw'), pick(g.teams[1])];
        if (sides.every(Boolean)) {
          const sum = sides.reduce((s, x) => s + (x.mid || 0), 0);
          g.ml = { names: [g.teams[0], 'Draw', g.teams[1]],
            fair: sides.map(x => (x.mid && sum ? x.mid / sum : null)),
            buy: sides.map(x => x.ask), width: Math.max(...sides.map(x => x.width)) };
        }
      } else if (g.mlRaw.length) {
        const x = g.mlRaw[0];
        if (x.outs.length === 2) {
          g.teams = [x.outs[0], x.outs[1]];
          g.ml = { names: x.outs, fair: x.mid == null ? [null, null] : [x.mid, 1 - x.mid],
            buy: [x.ask, x.bid == null ? null : 1 - x.bid], width: x.width };
        }
      }
      delete g.mlRaw;
      g.mainSpread = pickMain(g.spreads);
      g.mainTotal = pickMain(g.totals);
    }
    return [...games.values()].filter(g => g.ml || g.spreads.length || g.totals.length).sort((a, b) => a.start - b.start);
  }

  function pickMain(arr) {
    let best = null;
    for (const x of arr) {
      if (x.mid == null || x.width > 0.12) continue;
      if (!best || Math.abs(x.mid - 0.5) < Math.abs(best.mid - 0.5)) best = x;
    }
    return best;
  }

  // fair prob that `team` covers `line` (team +3.5 => line=3.5), from PM spreads.
  // Whole-number lines use the two neighbouring half-point lines: p = win/(1-push), push returned too.
  function pmSpreadExact(g, team, line) {
    for (const x of g.spreads) {
      if (x.mid == null) continue;
      if (sameTeam(x.team, team) && Math.abs(x.line - line) < 1e-9) return { p: x.mid, buy: x.ask, width: x.width };
      if (sameTeam(x.other, team) && Math.abs(-x.line - line) < 1e-9) return { p: 1 - x.mid, buy: x.bid == null ? null : 1 - x.bid, width: x.width };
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
    return side === 'Over' ? { p: x.mid, buy: x.ask, width: x.width } : { p: 1 - x.mid, buy: x.bid == null ? null : 1 - x.bid, width: x.width };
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
  async function oddsPull(sport, key, books, fetchFn = fetch) {
    const u = `${ODDS}/sports/${sport.odds}/odds?apiKey=${encodeURIComponent(key)}&markets=h2h,spreads,totals&oddsFormat=american` +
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

  // attach odds events to PM games (or create book-only games)
  function merge(pmList, oddsEvents, sport) {
    const games = pmList.map(g => ({ ...g, offers: [] }));
    for (const e of oddsEvents || []) {
      const t = new Date(e.commence_time);
      let g = games.find(x => Math.abs(x.start - t) < 6 * 3600e3 &&
        ((sameTeam(x.teams[0], e.home_team) && sameTeam(x.teams[1], e.away_team)) ||
         (sameTeam(x.teams[0], e.away_team) && sameTeam(x.teams[1], e.home_team))));
      if (!g) {
        g = { key: 'odds-' + e.id, sport: sport.id, title: e.away_team + ' @ ' + e.home_team,
          teams: sport.soccer ? [e.home_team, e.away_team] : [e.away_team, e.home_team], start: t, ml: null,
          spreads: [], totals: [], offers: [], bookOnly: true };
        games.push(g);
      }
      for (const b of e.bookmakers || []) for (const mk of b.markets || []) for (const o of mk.outcomes || []) {
        g.offers.push({ book: b.key, title: b.title, market: mk.key, name: o.name, price: o.price, point: o.point, at: mk.last_update || b.last_update });
      }
    }
    games.sort((a, b) => a.start - b.start);
    return games;
  }

  // book-consensus devig for a 2/3-way market at the same line (fallback when PM lacks it)
  function bookFair(g, market, name, point) {
    const byBook = {};
    for (const o of g.offers) {
      if (o.market !== market) continue;
      if (market !== 'h2h' && o.point == null) continue;
      (byBook[o.book] = byBook[o.book] || []).push(o);
    }
    const ps = [];
    for (const list of Object.values(byBook)) {
      let me, rest;
      if (market === 'totals') {
        me = list.find(o => o.name === name && o.point === point);
        rest = list.filter(o => o !== me && o.point === point);
      } else if (market === 'spreads') {
        me = list.find(o => sameTeam(o.name, name) && o.point === point);
        rest = list.filter(o => o !== me && o.point === -point);
      } else {
        me = list.find(o => (name === 'Draw' ? o.name === 'Draw' : sameTeam(o.name, name)));
        rest = list.filter(o => o !== me);
      }
      if (!me || !rest.length) continue;
      const imp = [me, ...rest].map(o => 1 / amToDec(o.price));
      const s = imp.reduce((a, b) => a + b, 0);
      ps.push(imp[0] / s);
    }
    return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : null;
  }

  // build rows for one game: [{market,label,fair,fairSrc,pmBuy,best:{book,price,point,ev},offers:[...]}]
  function rows(g) {
    const out = [];
    const offersFor = (market, test) => g.offers ? g.offers.filter(o => o.market === market && test(o)) : [];
    const rank = list => list.map(o => ({ ...o, ev: o.fair == null ? null : (1 - (o.push || 0)) * (o.fair * amToDec(o.price) - 1) }))
      .sort((a, b) => (b.ev ?? -9) - (a.ev ?? -9) || amToDec(b.price) - amToDec(a.price));
    // moneyline
    const mlNames = g.ml ? g.ml.names : (g.offers || []).some(o => o.market === 'h2h' && o.name === 'Draw') ? [g.teams[0], 'Draw', g.teams[1]] : g.teams;
    mlNames.forEach((name, i) => {
      let fair = g.ml ? g.ml.fair[i] : null, src = 'PM';
      if (fair == null) { fair = bookFair(g, 'h2h', name); src = fair == null ? '' : 'books'; }
      const offers = rank(offersFor('h2h', o => (name === 'Draw' ? o.name === 'Draw' : o.name !== 'Draw' && sameTeam(o.name, name))).map(o => ({ ...o, fair })));
      out.push({ market: 'ML', label: name, fair, src, pmBuy: g.ml ? g.ml.buy[i] : null, offers });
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
      const fairAt = (pt) => { const f = pmSpreadFair(g, team, pt); return f ? f : { p: bookFair(g, 'spreads', team, pt), push: 0 }; };
      const offers = rank(offersFor('spreads', o => sameTeam(o.name, team) && o.point != null && Math.sign(o.point || 0.0001) === Math.sign(line || 0.0001)).map(o => { const f = fairAt(o.point); return { ...o, fair: f.p, push: f.push || 0 }; }));
      const fair = pmf ? pmf.p : bookFair(g, 'spreads', team, line);
      out.push({ market: 'Spread', label: shortName(team) + ' ' + (line > 0 ? '+' : '') + line, team, line, fair, src: pmf ? 'PM' : fair == null ? '' : 'books', pmBuy: pmf ? pmf.buy : null, offers });
    }
    // totals
    const tt = g.mainTotal;
    let tline = tt ? tt.line : ((g.offers || []).find(o => o.market === 'totals') || {}).point;
    if (tline != null) for (const side of ['Over', 'Under']) {
      const pmf = pmTotalFair(g, side, tline);
      const fairAt = pt => { const f = pmTotalFair(g, side, pt); return f ? f : { p: bookFair(g, 'totals', side, pt), push: 0 }; };
      const offers = rank(offersFor('totals', o => o.name === side && o.point != null).map(o => { const f = fairAt(o.point); return { ...o, fair: f.p, push: f.push || 0 }; }));
      const fair = pmf ? pmf.p : bookFair(g, 'totals', side, tline);
      out.push({ market: 'Total', label: side + ' ' + tline, side, line: tline, fair, src: pmf ? 'PM' : fair == null ? '' : 'books', pmBuy: pmf ? pmf.buy : null, offers });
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

  root.OB = { SPORTS, amToDec, decToAm, probToAm, fmtAm, fmtPct, boost, sameTeam, pmMarkets, pmGames, oddsPull, merge, rows, ladders, shortName, bookFair };
})(typeof window !== 'undefined' ? window : globalThis);
