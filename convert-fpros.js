import 'dotenv/config';
import axios from 'axios';
import fs from 'fs-extra';
import { parse } from 'csv-parse/sync';
import chalk from 'chalk';

// ------------------ Env ------------------
const LEAGUE_ID   = process.env.SLEEPER_LEAGUE_ID?.trim();
const MY_SLOT     = Number(process.env.MY_DRAFT_SLOT || 1);
const LEAGUE_SIZE = Number(process.env.LEAGUE_SIZE || process.env.TEAMS || 0);
const DRAFT_TYPE  = (process.env.DRAFT_TYPE || 'snake').toLowerCase();
const SEASON      = process.env.SEASON || '2025';
const SCORING     = (process.env.SCORING || 'ppr').toLowerCase();
const POLL_MS     = Number(process.env.POLL_MS || 4000);

// knobs
const RISK_WEIGHT  = Number(process.env.RISK_WEIGHT || 10);
const NEED_WEIGHT  = Number(process.env.NEED_WEIGHT || 5);
const TIER_WEIGHT  = Number(process.env.TIER_WEIGHT || 0);
const UPSIDE_MODE  = (process.env.UPSIDE_MODE || 'balanced').toLowerCase();
const STACK_WEIGHT = Number(process.env.STACK_WEIGHT || 0);

// guardrails
const MAX_QB       = Number(process.env.MAX_QB || 99);
const MAX_TE       = Number(process.env.MAX_TE || 99);
const MAX_SAME_BYE = Number(process.env.MAX_SAME_BYE || 99);

// market-edge
const MARKET_EDGE_WEIGHT = Number(process.env.MARKET_EDGE_WEIGHT || 1.2);
const MARKET_EDGE_CAP    = Number(process.env.MARKET_EDGE_CAP || 8);

// AI
const AI_ENABLED     = String(process.env.AI_ENABLED || 'false').toLowerCase() === 'true';
const AI_BASE_URL    = process.env.AI_BASE_URL || 'https://api.openai.com/v1';
const AI_MODEL       = process.env.AI_MODEL || 'gpt-4o-mini';
const AI_API_KEY     = process.env.AI_API_KEY || process.env.OPENAI_API_KEY || '';
const AI_TEMPERATURE = Number(process.env.AI_TEMPERATURE || 0.2);
const AI_TIMEOUT_MS  = Number(process.env.AI_TIMEOUT_MS || 8000);

if (!LEAGUE_ID) {
  console.error('❌ Set SLEEPER_LEAGUE_ID in .env (can be league_id or draft_id)');
  process.exit(1);
}

// ------------------ HTTP ------------------
const SLP = axios.create({ baseURL: 'https://api.sleeper.app/v1', timeout: 20000 });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ------------------ Math / utils ------------------
function erf(x) {
  const sign = Math.sign(x);
  x = Math.abs(x);
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741;
  const a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const t = 1/(1+p*x);
  const y = 1 - (((((a5*t + a4)*t) + a3)*t + a2)*t + a1)*t*Math.exp(-x*x);
  return sign*y;
}
function normCDF(z) { return 0.5*(1+erf(z/Math.SQRT2)); }
function toFullName(first, last) { const f=(first||'').trim(), l=(last||'').trim(); return (f||l)?`${f} ${l}`.trim():''; }
function normalizeName(s) { return s.toLowerCase().replace(/[.'’`-]/g,'').replace(/\s+/g,' ').trim(); }
function round(num, d=1){ return Number(num.toFixed(d)); }

function myPosInRound(r, teams, mySlot, draftType='snake') {
  if (draftType === 'linear') return mySlot;
  if (draftType === 'snake')  return (r % 2 === 1) ? mySlot : (teams - mySlot + 1);
  if (draftType === '3rr') {
    if (r === 1) return mySlot;
    if (r === 2 || r === 3) return (teams - mySlot + 1);
    return (r % 2 === 0) ? mySlot : (teams - mySlot + 1);
  }
  return mySlot;
}
function nextPickNumber(currentOverall, teams, mySlot, draftType='snake'){
  const r  = Math.ceil(currentOverall/teams);
  const posInRound = ((currentOverall-1)%teams)+1;
  const myPosR = myPosInRound(r, teams, mySlot, draftType);
  if (posInRound < myPosR) return (r-1)*teams + myPosR;
  const r2 = r+1, myPosR2 = myPosInRound(r2, teams, mySlot, draftType);
  return (r2-1)*teams + myPosR2;
}
function computeNextPickRisk(adp, currentOverall, nextOverall, sigma = 12){
  if (adp == null) return 0.25;
  const zNow  = (currentOverall - adp) / sigma;
  const zNext = (nextOverall    - adp) / sigma;
  const pUpToNext = Math.max(0, Math.min(1, normCDF(zNext)));
  const pUpToNow  = Math.max(0, Math.min(1, normCDF(zNow)));
  return Math.max(0, Math.min(1, pUpToNext - pUpToNow));
}

// ------------------ Board loading (multi-source, flexible) ------------------
async function loadBoard() {
  const sourcesEnv = (process.env.RANK_SOURCES || '').trim();
  const files = sourcesEnv ? sourcesEnv.split(',').map(s => s.trim()).filter(Boolean) : ['./adp.csv'];

  const weightList = (process.env.SOURCE_WEIGHTS || '')
    .split(',').map(x => Number(x)).filter(x => Number.isFinite(x));
  const weightFor = (i) => (Number.isFinite(weightList[i]) ? weightList[i] : 1);

  const TEAM_FIX = { JAC:'JAX', WSH:'WAS', OAK:'LV', SD:'LAC', STL:'LAR', LA:'LAR', ARZ:'ARI' };
  const fixTeam  = (t) => (TEAM_FIX[String(t).toUpperCase()] || String(t||'').toUpperCase());
  const cleanPos = (pos) => String(pos || '').toUpperCase().replace(/[^A-Z]/g, '');
  const dotPickToOverall = (s, teams) => {
    if (!/^\d+\.\d+$/.test(s)) return null;
    const [r,p] = s.split('.').map(Number);
    if (!r || !p || p > teams) return null;
    return (r-1)*teams + p;
  };
  const detectDelim = (line) => (line.includes('\t') ? '\t' : ',');
  const pickIndex = (headers, names) => {
    const wants = (Array.isArray(names) ? names : [names]).map(s=>s.toLowerCase());
    for (let i=0;i<headers.length;i++){
      const h = headers[i].toLowerCase().trim();
      const nh = h.replace(/[^a-z0-9]/g,' ').trim();
      if (wants.includes(h) || wants.includes(nh)) return i;
    }
    return -1;
  };

  const ALIAS = {
    player: ['player','name','player name','full name','player_name'],
    position: ['position','pos','pos rank','position rank','posrank'],
    team: ['team','tm','club','nfl team'],
    adp: ['adp','avg pick','avg_pick','avg. pick','avg','avg draft pick','avgdraftposition','adp (ppr)','adp+','adp overall'],
    rank: ['rk','rank','overall','overall rank','o-rank','ecr','#'],
    proj: ['proj','proj_points','projected points','points','proj pts','fpts','fpts (ppr)','ppr points','projection'],
    bye: ['bye','bye week','bye_week'],
    ecrd: ['ecr vs adp','ecr_vs_adp','ecr - adp','ecr minus adp'] // ECR - ADP (neg = undervalued)
  };

  const acc = new Map(); // key = norm(name)|POS
  let usedFiles = 0;

  for (let i = 0; i < files.length; i++) {
    const path = files[i];
    if (!(await fs.pathExists(path))) {
      console.log(chalk.yellow(`⚠️  Missing source: ${path} (skipping)`));
      continue;
    }
    usedFiles++;
    const raw = await fs.readFile(path, 'utf8');
    const lines = raw.split(/\r?\n/).filter(l => l.trim().length);

    // find header line within first 10 lines
    let headerIdx = 0;
    for (let j=0;j<Math.min(10, lines.length); j++){
      if (/\b(player|name)\b/i.test(lines[j]) && /\b(pos|position|team|tm)\b/i.test(lines[j])) { headerIdx = j; break; }
    }
    const delim = detectDelim(lines[headerIdx] || '');
    const chunk = lines.slice(headerIdx).join('\n');

    const rows = parse(chunk, { columns:true, skip_empty_lines:true, delimiter:delim, relax_column_count:true, trim:true });
    if (!rows.length) continue;

    const headerArr = Object.keys(rows[0]);
    const headersLower = headerArr.map(h => h.toLowerCase());
    const idxs = {
      player:  pickIndex(headersLower, ALIAS.player),
      position:pickIndex(headersLower, ALIAS.position),
      team:    pickIndex(headersLower, ALIAS.team),
      adp:     pickIndex(headersLower, ALIAS.adp),
      rank:    pickIndex(headersLower, ALIAS.rank),
      proj:    pickIndex(headersLower, ALIAS.proj),
      bye:     pickIndex(headersLower, ALIAS.bye),
      ecrd:    pickIndex(headersLower, ALIAS.ecrd),
    };

    const teamsCount = Number(process.env.LEAGUE_SIZE || 12);
    const w = weightFor(i);

    for (const row of rows) {
      const get = (idx) => (idx === -1 ? '' : row[headerArr[idx]]);
      const player = (get(idxs.player) || '').trim();
      const posRaw = get(idxs.position) || '';
      const teamRaw= get(idxs.team) || '';
      if (!player || !posRaw) continue;

      const position = cleanPos(posRaw);
      const team = fixTeam(teamRaw);

      // parse numeric-ish
      let adp = null, rank = null, proj = null, bye = null, ecrd = null;

      const adpVal = get(idxs.adp);
      if (adpVal !== '' && adpVal != null) {
        const s = String(adpVal).trim();
        if (/^\d+\.\d+$/.test(s) && Number(s.split('.')[1]) <= teamsCount) {
          adp = dotPickToOverall(s, teamsCount);
        } else {
          const n = Number(s.replace(/,/g,''));
          if (Number.isFinite(n)) adp = n;
        }
      }

      const rankVal = get(idxs.rank);
      if (rankVal !== '' && rankVal != null) {
        const n = Number(String(rankVal).replace(/,/g,''));
        if (Number.isFinite(n)) rank = n;
      }

      const projVal = get(idxs.proj);
      if (projVal !== '' && projVal != null) {
        const n = Number(String(projVal).replace(/,/g,''));
        if (Number.isFinite(n)) proj = n;
      }

      const byeVal = get(idxs.bye);
      if (byeVal !== '' && byeVal != null) {
        const n = Number(String(byeVal).replace(/[^\d]/g,''));
        if (Number.isFinite(n)) bye = n;
      }

      const ecrdVal = get(idxs.ecrd);
      if (ecrdVal !== '' && ecrdVal != null) {
        const n = Number(String(ecrdVal).replace(/,/g,''));
        if (Number.isFinite(n)) ecrd = n; // ECR - ADP (negative = undervalued)
      }

      const key = `${normalizeName(player)}|${position}`;
      if (!acc.has(key)) {
        acc.set(key, {
          name: player, norm: normalizeName(player), pos: position,
          teams: new Map(), byes: new Map(),
          adps: [], ranks: [], projs: [], ecrds: [],
          wsumAdp:0, wsumRank:0, wsumProj:0, wsumEcrd:0,
          wtotAdp:0, wtotRank:0, wtotProj:0, wtotEcrd:0
        });
      }
      const e = acc.get(key);
      if (team) e.teams.set(team, (e.teams.get(team) || 0) + 1);
      if (bye != null) e.byes.set(bye, (e.byes.get(bye) || 0) + 1);

      if (adp != null)  { e.adps.push(adp);  e.wsumAdp  += adp * w;  e.wtotAdp  += w; }
      if (rank != null) { e.ranks.push(rank);e.wsumRank += rank * w; e.wtotRank += w; }
      if (proj != null) { e.projs.push(proj);e.wsumProj += proj * w; e.wtotProj += w; }
      if (ecrd != null) { e.ecrds.push(ecrd);e.wsumEcrd += ecrd * w; e.wtotEcrd += w; }
    }
  }

  const wAvg = (sum, tot, arr) => tot ? (sum / tot) : (arr.length ? arr.reduce((a,b)=>a+b,0)/arr.length : null);

  const board = [];
  for (const [, e] of acc) {
    const adpMean  = wAvg(e.wsumAdp,  e.wtotAdp,  e.adps);
    const rankMean = wAvg(e.wsumRank, e.wtotRank, e.ranks);
    const projMean = wAvg(e.wsumProj, e.wtotProj, e.projs);
    const ecrdMean = wAvg(e.wsumEcrd, e.wtotEcrd, e.ecrds);

    const adpFinal  = Number.isFinite(adpMean)  ? adpMean  : (Number.isFinite(rankMean) ? rankMean : null);
    const rankFinal = Number.isFinite(rankMean) ? rankMean : (Number.isFinite(adpMean)   ? adpMean  : null);
    if (adpFinal == null && rankFinal == null) continue;

    // simple volatility from dispersion of ranks/adps
    const std = (xs) => {
      if (!xs || xs.length < 2) return 0;
      const m = xs.reduce((a,b)=>a+b,0)/xs.length;
      const v = xs.reduce((a,b)=>a+(b-m)*(b-m),0)/(xs.length-1);
      return Math.sqrt(v);
    };
    const vol  = Math.max(std(e.ranks), std(e.adps));

    const team = [...e.teams.entries()].sort((a,b)=>b[1]-a[1])[0]?.[0] || '';
    const bye  = [...e.byes.entries()].sort((a,b)=>b[1]-a[1])[0]?.[0] ?? null;

    board.push({
      name: e.name,
      norm: e.norm,
      pos:  e.pos,
      team,
      adp:  adpFinal,
      rank: rankFinal,
      proj: Number.isFinite(projMean) ? projMean : null,
      bye,
      vol,
      ecr: Number.isFinite(ecrdMean) ? ecrdMean : null // ECR - ADP (neg = undervalued)
    });
  }

  const label = `${board.length} players from ${usedFiles}/${files.length} sources`;
  console.log(chalk.gray(`📥 Loaded ${label}`));
  return board;
}

// ------------------ Sleeper data ------------------
async function getPlayersMap() {
  const cache = './players-nfl.json';
  if (await fs.pathExists(cache)) {
    return JSON.parse(await fs.readFile(cache,'utf8'));
  }
  console.log(chalk.gray('⬇️  Fetching Sleeper players map...'));
  const { data } = await SLP.get('/players/nfl');
  await fs.writeFile(cache, JSON.stringify(data));
  return data;
}

// Accepts league_id OR draft_id
async function getLeagueAndDraft(id) {
  let league = null;
  let draft  = null;

  try { league = (await SLP.get(`/league/${id}`)).data; } catch (e) {
    if (e?.response?.status !== 404) throw e;
  }

  if (!league) {
    // try as draft_id
    const d = (await SLP.get(`/draft/${id}`)).data;
    if (!d || !d.league_id) throw new Error('ID not found as league or draft.');
    draft  = d;
    league = (await SLP.get(`/league/${d.league_id}`)).data;
    console.log(chalk.gray(`(Resolved draft_id → league ${league?.name || league?.league_id})`));
  }

  if (!draft) {
    const drafts = (await SLP.get(`/league/${league.league_id}/drafts`)).data;
    if (!drafts?.length) throw new Error('No drafts found for this league.');
    draft = drafts[0];
  }

  return { league, draft };
}

async function getPicks(draftId) {
  const { data } = await SLP.get(`/draft/${draftId}/picks`);
  return Array.isArray(data) ? data : [];
}

// ------------------ “Brain” helpers ------------------
function buildNameIndex(board){
  const byName = new Map();
  for (const row of board) if (!byName.has(row.norm)) byName.set(row.norm, row);
  return byName;
}
function mapSleeperPickToName(pick, playersMap){
  const fn = pick?.metadata?.first_name || '';
  const ln = pick?.metadata?.last_name || '';
  const full = toFullName(fn, ln);
  if (full) return full;
  const pid = pick?.player_id;
  if (pid && playersMap[pid]) {
    const p = playersMap[pid];
    return toFullName(p.first_name, p.last_name) || (p.full_name || '').trim() || (p.last_name || '').trim();
  }
  return '';
}
function deriveStartersNeeded(rosterPositions){
  const starters = {};
  for (const slot of rosterPositions) {
    if (slot === 'BN' || slot === 'IR' || slot === 'TAXI' || slot === 'IDP_FLEX') continue;
    if (slot === 'FLEX') { starters.FLEX = (starters.FLEX||0)+1; continue; }
    starters[slot] = (starters[slot]||0)+1;
  }
  return starters;
}
function allocateFlex(starters){
  const flex = starters.FLEX || 0;
  if (!flex) return starters;
  const copy = { ...starters };
  delete copy.FLEX;
  copy.WR = (copy.WR || 0) + Math.round(flex*0.5);
  copy.RB = (copy.RB || 0) + Math.round(flex*0.4);
  copy.TE = (copy.TE || 0) + Math.max(0, flex - Math.round(flex*0.5) - Math.round(flex*0.4));
  return copy;
}
function positionNeedBonus(pos, myCounts, startersNeeded){
  const have = myCounts[pos] || 0;
  const need = startersNeeded[pos] || 0;
  if (have >= need) return 0;
  const deficit = need - have;
  const base = (pos === 'QB' || pos === 'TE') ? 2.0 : 3.0;
  return base * deficit;
}
function buildTiers(rows){
  const sorted = [...rows].filter(r => r.rank != null || r.adp != null)
                          .sort((a,b) => (a.rank ?? a.adp) - (b.rank ?? b.adp));
  let prev = null; const cliff = new Set();
  for (const r of sorted) {
    if (prev) {
      const d = ((r.rank??r.adp) - (prev.rank??prev.adp));
      if (d >= 8) cliff.add(prev.norm);
    }
    prev = r;
  }
  return cliff;
}
function recentRunBias(picks, playersMap, k=6){
  const last = picks.slice(-k).filter(p => p?.player_id);
  const counts = { QB:0, RB:0, WR:0, TE:0 };
  for (const pk of last) {
    const pos = pk?.metadata?.position || playersMap[pk.player_id]?.position;
    if (counts[pos] != null) counts[pos]++;
  }
  const bonus = {};
  for (const p of ['QB','RB','WR','TE']) bonus[p] = Math.max(0, counts[p] - (k/4)) * 0.6;
  return bonus;
}
function computeReplacement(board, startersNeeded){
  const rep = {};
  const hasProj = board.some(r => r.proj != null);
  if (!hasProj) return null;
  for (const pos of ['QB','RB','WR','TE']) {
    const need = startersNeeded[pos] || 0;
    if (!need) { rep[pos] = 0; continue; }
    const pool = board.filter(r => r.pos === pos && r.proj != null)
                      .sort((a,b)=>b.proj - a.proj);
    rep[pos] = pool[Math.min(pool.length-1, Math.max(0, need-1))]?.proj ?? 0;
  }
  return rep;
}
function stackBonus(candidate, myPicks){
  if (!STACK_WEIGHT) return 0;
  const haveTeams = new Set(myPicks.map(p=>`${p.pos}:${p.team}`));
  if (candidate.pos==='QB') {
    if (haveTeams.has(`WR:${candidate.team}`) || haveTeams.has(`TE:${candidate.team}`)) return STACK_WEIGHT;
  } else if (candidate.pos==='WR' || candidate.pos==='TE') {
    if (haveTeams.has(`QB:${candidate.team}`)) return STACK_WEIGHT;
  }
  return 0;
}
function buildByeCounts(myPicks){
  const byes = {};
  for (const p of myPicks) if (p.bye != null) byes[p.bye] = (byes[p.bye]||0) + 1;
  return byes;
}
function comboScore(cands, currentOverall, nextOverall, teams, sigma){
  const top = cands.slice(0, 10);
  let best = null;
  for (let i=0;i<top.length;i++){
    for (let j=i+1;j<top.length;j++){
      const a = top[i], b = top[j];
      const p_b_survive = 1 - computeNextPickRisk(b.adp ?? b.rank, currentOverall, nextOverall, sigma);
      const ev1 = a.score + p_b_survive*b.score;
      const p_a_survive = 1 - computeNextPickRisk(a.adp ?? a.rank, currentOverall, nextOverall, sigma);
      const ev2 = b.score + p_a_survive*a.score;
      const ev = Math.max(ev1, ev2);
      if (!best || ev > best.ev) best = { ev, first: ev1>=ev2 ? a : b, second: ev1>=ev2 ? b : a };
    }
  }
  return best;
}

// ------------------ AI helpers (optional) ------------------
function safeJSON(s) {
  try { return JSON.parse(s); } catch {
    const m = s && s.match(/{[\s\S]*}/);
    if (m) { try { return JSON.parse(m[0]); } catch {} }
    return null;
  }
}
function recentPicksCompact(picks, playersMap, k=14){
  const last = picks.slice(-k).filter(p => p?.player_id);
  return last.map(p => ({
    pick_no: p.pick_no,
    round: p.round,
    slot: p.draft_slot,
    name: toFullName(playersMap[p.player_id]?.first_name, playersMap[p.player_id]?.last_name) || '',
    pos: p?.metadata?.position || playersMap[p.player_id]?.position || '',
    team: playersMap[p.player_id]?.team || ''
  }));
}
async function aiPick({ candidates, myRoster, startersNeeded, league, picksMeta, recent }) {
  if (!AI_ENABLED || !AI_API_KEY) return null;
  const cands = candidates.slice(0, 6).map(c => ({
    name: c.name, pos: c.pos, team: c.team,
    adp: c.adp ?? null, rank: c.rank ?? null,
    vorp: Number.isFinite(c.vorp) ? Number(c.vorp.toFixed(1)) : null,
    risk_next: Number((c.risk*100).toFixed(0)),
    need: Number.isFinite(c.need) ? Number(c.need.toFixed(1)) : 0,
    tier_end: !!c.isTierEnd,
    stack: c.stack || 0,
  }));
  const prompt = {
    instructions: [
      "You are a fantasy football draft assistant.",
      "Choose the best pick ONLY from the provided candidates.",
      "Consider: VORP/value, probability the player is gone if we pass (risk_next), roster needs, tier cliffs, recent positional runs, stacking, and market edge if present.",
      "Explain your choice in 1–3 sentences.",
      "Return STRICT JSON only."
    ],
    league,
    roster_needs: startersNeeded,
    my_roster: myRoster,
    picks: picksMeta,
    recent_picks: recent,
    candidates: cands,
    output_schema: {
      pick: "string",
      reason: "string",
      alternatives: [{"player":"string","reason":"string"}]
    }
  };

  try {
    const { data } = await axios.post(
      `${AI_BASE_URL}/chat/completions`,
      {
        model: AI_MODEL,
        temperature: AI_TEMPERATURE,
        messages: [
          { role: 'system', content: 'You are a concise, rational fantasy football draft advisor. Respond ONLY with valid JSON.' },
          { role: 'user', content: JSON.stringify(prompt) }
        ]
      },
      { headers: { Authorization: `Bearer ${AI_API_KEY}` }, timeout: AI_TIMEOUT_MS }
    );

    const content = data?.choices?.[0]?.message?.content || '';
    const parsed = safeJSON(content);
    if (!parsed || !parsed.pick) return null;
    const wanted = cands.find(c => c.name.toLowerCase() === String(parsed.pick).toLowerCase());
    if (!wanted) return null;

    return {
      pick: wanted.name,
      reason: parsed.reason || '—',
      alternatives: Array.isArray(parsed.alternatives) ? parsed.alternatives.slice(0,2) : []
    };
  } catch {
    return null;
  }
}

// ------------------ Recommendation engine ------------------
function recommend({
  board, takenSet, myPicks, teams, currentOverall, nextOverall,
  startersNeeded, sigma, tierEnds, runBonus, replacement
}) {
  // counts
  const myCounts = {};
  for (const p of myPicks) myCounts[p.pos] = (myCounts[p.pos] || 0) + 1;
  const myByeCounts = buildByeCounts(myPicks);

  // available pool
  const avail = board.filter(r => !takenSet.has(r.norm));

  const recs = avail.map(r => {
    const rawProj = r.proj;               // <- keep original (null if none)
    let proj = rawProj;
    if (proj == null) {
      const idx = (r.rank ?? r.adp ?? 500);           // lower is better
      proj = (600 - idx) * 0.6;                       // consistent proxy
    }
    const rep   = replacement ? (replacement[r.pos] ?? 0) : 0;
    const vorp  = proj - rep;
    const baseVal = vorp;

    // components
    const risk      = computeNextPickRisk(r.adp ?? r.rank, currentOverall, nextOverall, sigma);
    const need      = positionNeedBonus(r.pos, myCounts, startersNeeded);
    const isTierEnd = tierEnds.has(r.norm) ? 1 : 0;
    const tier      = isTierEnd ? 1 : 0;
    const run       = runBonus[r.pos] || 0;
    const stack     = stackBonus(r, myPicks);

    // volatility (from multi-source blending)
    const vol = r.vol || 0;
    let volAdj = 0;
    if (UPSIDE_MODE === 'spicy')           volAdj = Math.min(6, vol * 0.5);
    else if (UPSIDE_MODE === 'balanced')   volAdj = Math.min(3, vol * 0.2);
    else if (UPSIDE_MODE === 'conservative') volAdj = -Math.min(4, vol * 0.3);

    // MARKET EDGE: FantasyPros ECR vs ADP (r.ecr = ECR - ADP; negative => undervalued)
    const ecrDelta = Number.isFinite(r.ecr) ? r.ecr : 0;
    let marketAdj = -ecrDelta * MARKET_EDGE_WEIGHT; // undervalued (neg) → positive boost
    if (marketAdj > 0) marketAdj = Math.min(marketAdj, MARKET_EDGE_CAP);
    else marketAdj = Math.max(marketAdj, -MARKET_EDGE_CAP);

    // guardrails (soft penalties)
    let penalty = 0;
    if (r.pos === 'QB' && (myCounts.QB || 0) >= MAX_QB) penalty -= 50;
    if (r.pos === 'TE' && (myCounts.TE || 0) >= MAX_TE) penalty -= 40;
    if (r.bye != null && (myByeCounts[r.bye] || 0) >= MAX_SAME_BYE) penalty -= 20;

    const score = baseVal
      + (RISK_WEIGHT * risk)
      + (NEED_WEIGHT * need)
      + (TIER_WEIGHT * tier)
      + run
      + stack
      + volAdj
      + marketAdj
      + penalty;

    return {
      ...r,
      rawProj, proj, vorp,
      score, risk, need, isTierEnd, run, stack, vol, volAdj, penalty,
      marketAdj, ecr: ecrDelta
    };
  });

  recs.sort((a, b) => b.score - a.score);
  return recs.slice(0, 12);
}

// ------------------ Main ------------------
async function main(){
  console.log(chalk.cyan.bold('\n🚀 Sleeper Draft Copilot — Live Recommendations\n'));

  // 1) Load board & players
  const board      = await loadBoard();
  const nameIndex  = buildNameIndex(board);
  const playersMap = await getPlayersMap();

  // 2) League + Draft metadata
  const { league, draft } = await getLeagueAndDraft(LEAGUE_ID);
  let teams = Number(draft?.settings?.teams || league?.total_rosters || 12);
  if (LEAGUE_SIZE) teams = LEAGUE_SIZE; // env override
  const rounds= Number(draft?.settings?.rounds || 16);
  const rosterPositions = league?.roster_positions || [];
  const startersNeeded  = allocateFlex(deriveStartersNeeded(rosterPositions));

  const tierEnds     = buildTiers(board);
  const replacement  = computeReplacement(board, startersNeeded); // null if no proj_points

  console.log(chalk.gray(`League: ${league?.name || league?.league_id} | Teams: ${teams} | Rounds: ${rounds}`));
  console.log(chalk.gray(`My slot: ${MY_SLOT} | Draft type: ${DRAFT_TYPE} | Scoring: ${SCORING.toUpperCase()}`));
  console.log(chalk.gray(`Starters needed (approx): ${JSON.stringify(startersNeeded)}`));
  console.log(chalk.gray(`Projections present: ${replacement ? 'yes (VORP enabled)' : 'no (rank/ADP proxy)'}`));
  console.log(chalk.gray(`Draft ID: ${draft?.draft_id}`));

  const takenSet = new Set();
  const myPicks  = [];
  let lastPickCount = 0;
  let lastDisplayKey = '';

  while (true) {
    try {
      const picks = await getPicks(draft.draft_id);

      // safer current overall using pick_no of actual picks
      const made = picks.filter(p => p?.player_id);
      let currentOverall = 1;
      if (made.length) {
        const maxPickNo = Math.max(...made.map(p => p?.pick_no || 0));
        currentOverall = (maxPickNo > 0 ? maxPickNo : made.length) + 1;
      }

      const nextOverall = nextPickNumber(currentOverall, teams, MY_SLOT, DRAFT_TYPE);
      const roundNow    = Math.ceil(currentOverall / teams);

      // dynamic sigma by round + style
      let dynamicSigma = Math.max(6, Math.min(16, Math.round((teams * 0.7) + (roundNow * 0.8))));
      if (UPSIDE_MODE === 'conservative') dynamicSigma = Math.max(6, dynamicSigma - 2);
      if (UPSIDE_MODE === 'spicy')       dynamicSigma = Math.min(18, dynamicSigma + 2);

      // run detector
      const runBonus = recentRunBias(made, playersMap);

      // map taken names
      const nowTaken = new Set();
      for (const pk of made) {
        const nm = mapSleeperPickToName(pk, playersMap);
        if (!nm) continue;
        nowTaken.add(normalizeName(nm));
      }

      // log new picks only
      if (picks.length !== lastPickCount) {
        const newOnes = picks.slice(lastPickCount);
        for (const pk of newOnes) {
          const nm = mapSleeperPickToName(pk, playersMap) || '(unknown)';
          const rd = pk.round, slot = pk.draft_slot, on = pk.pick_no;
          console.log(`🧲 Pick ${on} (R${rd}, Slot ${slot}): ${nm}`);
        }
        lastPickCount = picks.length;
      }

      // refresh taken set
      takenSet.clear();
      nowTaken.forEach(x => takenSet.add(x));

      // compute my picks from draft by slot
      const mine = made.filter(p => p.draft_slot === MY_SLOT);
      myPicks.length = 0;
      for (const pk of mine) {
        const nm = mapSleeperPickToName(pk, playersMap);
        if (!nm) continue;
        const norm = normalizeName(nm);
        const b = nameIndex.get(norm);
        const pos = b?.pos || (pk?.metadata?.position || playersMap[pk.player_id]?.position || 'UNK');
        const team= b?.team|| (pk?.metadata?.team || playersMap[pk.player_id]?.team || '');
        const bye = b?.bye ?? playersMap[pk.player_id]?.bye_week ?? null;
        myPicks.push({ name: nm, pos, team, bye });
      }

      // recommend if we're on deck or OTC
      const picksUntilMe = nextOverall - currentOverall;
      if (picksUntilMe <= Math.max(teams, 10)) {
        const top = recommend({
          board, takenSet, myPicks, teams,
          currentOverall, nextOverall, startersNeeded,
          sigma: dynamicSigma, tierEnds, runBonus, replacement
        });

        if (!top.length) {
          const key = `empty-${picks.length}`;
          if (key !== lastDisplayKey) {
            console.log(chalk.yellow('\n(No available players in your board yet. Add/expand adp.csv.)\n'));
            lastDisplayKey = key;
          }
        } else {
          // Fingerprint of what we show
          const key = `${picksUntilMe}|${top.slice(0,5).map(x=>x.norm).join(',')}`;
          if (key !== lastDisplayKey) {
            // turn-combo helper
            if (picksUntilMe <= teams) {
              const combo = comboScore(top, currentOverall, nextOverall, teams, dynamicSigma);
              if (combo) {
                console.log(chalk.magenta(`🔁 Combo EV favors: ${combo.first.name} → ${combo.second.name}`));
              }
            }

            // 🤖 AI advisor (on the clock)
            let ai = null;
            if (picksUntilMe <= 1) {
              const myRosterForAI = {
                counts: myPicks.reduce((m,p)=> (m[p.pos]=(m[p.pos]||0)+1, m), {}),
                players: myPicks.map(p => ({ name:p.name, pos:p.pos, team:p.team }))
              };
              const picksMeta = { currentOverall, nextOverall, picksUntilMe, round: roundNow };
              const recent = recentPicksCompact(made, playersMap, 14);
              const leagueInfo = { teams, draft_type: DRAFT_TYPE, scoring: SCORING, slot: MY_SLOT };

              ai = await aiPick({
                candidates: top,
                myRoster: myRosterForAI,
                startersNeeded,
                league: leagueInfo,
                picksMeta,
                recent
              });

              if (ai) {
                console.log(chalk.yellow.bold(`🤖 AI recommends: ${ai.pick}`));
                console.log(chalk.gray(`   ${ai.reason}`));
                (ai.alternatives||[]).slice(0,2).forEach(alt => {
                  console.log(chalk.gray(`   Alt: ${alt.player} — ${alt.reason}`));
                });
                console.log('');
              } else if (AI_ENABLED) {
                console.log(chalk.gray('🤖 AI unavailable or returned no decision — using math-only board.\n'));
              }
            }

            const aiPickName = (ai?.pick||'').toLowerCase();

            const header = picksUntilMe <= 1
              ? chalk.green.bold('\n✅ You are ON THE CLOCK — Top options')
              : chalk.blueBright.bold(`\n🧮 On deck in ${picksUntilMe} picks — Top options`);
            console.log(header);

            top.slice(0,5).forEach((r, i) => {
              const riskPct = round(r.risk*100, 0);
              const hasRealProj = (r.rawProj != null) && !!replacement;
              const val = hasRealProj
                ? `${round(r.vorp,1)} VORP`
                : (r.rank ? `rank ${r.rank}` :
                   (r.adp ? `ADP ${round(r.adp,1)}` : `score ${round(r.score,1)}`));
              const why = [];
              if (r.need > 0)      why.push(`pos-need +${round(r.need,1)}`);
              if (r.isTierEnd)     why.push('tier cliff');
              if (riskPct >= 40)   why.push(`${riskPct}% risk if you pass`);
              if (r.stack > 0)     why.push('stack bonus');
              if (r.penalty < 0)   why.push('guardrail penalty');
              if (Number.isFinite(r.ecr) && Math.abs(r.ecr) >= 3) {
                why.push(r.ecr < 0 ? `market ${Math.abs(r.ecr)} undervalued` : `market +${r.ecr} overvalued`);
              }

              const star = (aiPickName && r.name.toLowerCase() === aiPickName) ? ' ★' : '';
              console.log(`${i+1}. ${r.name}${star} ${chalk.gray(`(${r.pos} ${r.team||''})`)} — ${val} ${chalk.gray('| ' + why.join(', '))}`);
            });
            console.log('');

            lastDisplayKey = key;
          }
        }
      }
    } catch (err) {
      console.error('❌ Loop error:', err?.message || err);
    }
    await sleep(POLL_MS);
  }
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});