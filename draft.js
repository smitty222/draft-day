// Sleeper Draft Copilot — with Keepers
// ------------------------------------
// Requirements: axios, dotenv, fs-extra, csv-parse, chalk
// Usage: set .env then: node sleeper-draft-copilot.js

import 'dotenv/config';
import axios from 'axios';
import fs from 'fs-extra';
import { parse } from 'csv-parse/sync';
import chalk from 'chalk';

// ------------------ Env ------------------
const LEAGUE_ID   = process.env.SLEEPER_LEAGUE_ID?.trim();
const MY_SLOT     = Number(process.env.MY_DRAFT_SLOT || 1);
const LEAGUE_SIZE = Number(process.env.LEAGUE_SIZE || process.env.TEAMS || 0);
const DRAFT_TYPE  = (process.env.DRAFT_TYPE || 'snake').toLowerCase(); // snake | linear | 3rr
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
const MARKET_EDGE_MAX_DELTA = Number(process.env.MARKET_EDGE_MAX_DELTA || 20);

// K/DST early suppress & scaling
const NO_K_BEFORE_ROUND   = Number(process.env.NO_K_BEFORE_ROUND || 15); // very late by default
const NO_DST_BEFORE_ROUND = Number(process.env.NO_DST_BEFORE_ROUND || 15);
const POS_VORP_SCALER_K   = Number(process.env.POS_VORP_SCALER_K || 0.35);
const POS_VORP_SCALER_DST = Number(process.env.POS_VORP_SCALER_DST || 0.30);
const RANK_PROXY_MULT     = Number(process.env.RANK_PROXY_MULT || 0.12);
const ALLOW_FA            = String(process.env.ALLOW_FA || 'false').toLowerCase() === 'true';

// Keepers
const KEEPERS_FILE        = (process.env.KEEPERS_FILE || 'keepers.csv').trim();

// Shareable prompt knobs
const PROMPT_TOP_K     = Number(process.env.PROMPT_TOP_K || 8);
const PROMPT_RECENT_K  = Number(process.env.PROMPT_RECENT_K || 12);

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
function round(num, d=1){ return Number(num.toFixed(d)); }

// More robust normalize (handles suffixes/middle initials)
function normalizeName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '')
    .replace(/\b[a-z]\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Canonicalize positions
function canonicalPos(pos) {
  const p = String(pos || '').toUpperCase().replace(/[^A-Z/]/g,'');
  if (p === 'PK') return 'K';
  if (p === 'TD' || p === 'DEF' || p === 'DST' || p === 'D/ST' || p === 'D') return 'DST';
  if (p.startsWith('QB')) return 'QB';
  if (p.startsWith('RB')) return 'RB';
  if (p.startsWith('WR')) return 'WR';
  if (p.startsWith('TE')) return 'TE';
  if (p.startsWith('K'))  return 'K';
  return p || 'UNK';
}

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
  if (posInRound <= myPosR) {
    return (r-1)*teams + myPosR;
  } else {
    const r2 = r+1;
    const myPosR2 = myPosInRound(r2, teams, mySlot, draftType);
    return (r2-1)*teams + myPosR2;
  }
}
function computeNextPickRisk(adp, currentOverall, nextOverall, sigma = 12){
  if (adp == null) return 0.25;
  const zNow  = (currentOverall - adp) / sigma;
  const zNext = (nextOverall    - adp) / sigma;
  const pUpToNext = Math.max(0, Math.min(1, normCDF(zNext)));
  const pUpToNow  = Math.max(0, Math.min(1, normCDF(zNow)));
  return Math.max(0, Math.min(1, pUpToNext - pUpToNow));
}

// ------------------ Board loading (multi-source) ------------------
async function loadBoard() {
  const sourcesEnv = (process.env.RANK_SOURCES || '').trim();
  const files = sourcesEnv ? sourcesEnv.split(',').map(s => s.trim()).filter(Boolean) : ['./adp.csv'];

  const weightList = (process.env.SOURCE_WEIGHTS || '')
    .split(',').map(x => Number(x)).filter(x => Number.isFinite(x));
  const weightFor = (i) => (Number.isFinite(weightList[i]) ? weightList[i] : 1);

  const TEAM_FIX = { JAC:'JAX', WSH:'WAS', OAK:'LV', SD:'LAC', STL:'LAR', LA:'LAR', ARZ:'ARI' };
  const fixTeam  = (t) => (TEAM_FIX[String(t).toUpperCase()] || String(t||'').toUpperCase());
  const cleanPos = (pos) => canonicalPos(pos);

  const dotPickToOverall = (s, teams) => {
    if (!/^\d+\.\d+$/.test(s)) return null;
    const [r,p] = s.split('.').map(Number);
    if (!r || !p || p > teams) return null;
    return (r-1)*teams + p;
  };
  const detectDelim = (line) => (line.includes('\t') ? '\t' : ',');

  const ALIAS = {
    player: ['player','name','player name','full name','player_name'],
    position: ['position','pos','pos rank','position rank','posrank'],
    team: ['team','tm','club','nfl team'],
    adp: ['adp','avg pick','avg_pick','avg. pick','avg','avg draft pick','avgdraftposition','adp (ppr)','adp+','adp overall'],
    rank: ['rk','rank','overall','overall rank','o-rank','ecr','#'],
    proj: ['proj','proj_points','projected points','points','proj pts','fpts','fpts (ppr)','ppr points','projection'],
    bye: ['bye','bye week','bye_week'],
    ecrd: ['ecr vs adp','ecr_vs_adp','ecr - adp','ecr minus adp']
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

    const headerArr = Object.keys(rows[0]).map(h=>h.trim());
    const headersLower = headerArr.map(h => h.toLowerCase());

    const idx = (names) => {
      const wants = (Array.isArray(names) ? names : [names]).map(s=>s.toLowerCase());
      for (let k=0;k<headerArr.length;k++){
        const h = headersLower[k];
        const nh = h.replace(/[^a-z0-9]/g,' ').trim();
        if (wants.includes(h) || wants.includes(nh)) return k;
      }
      return -1;
    };

    const cols = {
      player: idx(ALIAS.player),
      position: idx(ALIAS.position),
      team: idx(ALIAS.team),
      adp: idx(ALIAS.adp),
      rank: idx(ALIAS.rank),
      proj: idx(ALIAS.proj),
      bye: idx(ALIAS.bye),
      ecrd: idx(ALIAS.ecrd),
    };

    const teamsCount = Number(process.env.LEAGUE_SIZE || 12);
    const w = weightFor(i);

    for (const row of rows) {
      const get = (i) => (i === -1 ? '' : row[headerArr[i]]);
      const player = (get(cols.player) || '').trim();
      const posRaw = get(cols.position) || '';
      const teamRaw= get(cols.team) || '';
      if (!player || !posRaw) continue;

      const position = cleanPos(posRaw);
      const team = fixTeam(teamRaw);

      // parse numeric-ish
      let adp = null, rank = null, proj = null, bye = null, ecrd = null;

      const adpVal = get(cols.adp);
      if (adpVal !== '' && adpVal != null) {
        const s = String(adpVal).trim();
        if (/^\d+\.\d+$/.test(s) && Number(s.split('.')[1]) <= teamsCount) {
          adp = dotPickToOverall(s, teamsCount);
        } else {
          const n = Number(s.replace(/,/g,''));
          if (Number.isFinite(n)) adp = n;
        }
      }

      const rankVal = get(cols.rank);
      if (rankVal !== '' && rankVal != null) {
        const n = Number(String(rankVal).replace(/,/g,''));
        if (Number.isFinite(n)) rank = n;
      }

      const projVal = get(cols.proj);
      if (projVal !== '' && projVal != null) {
        const n = Number(String(projVal).replace(/,/g,''));
        if (Number.isFinite(n)) proj = n;
      }

      const byeVal = get(cols.bye);
      if (byeVal !== '' && byeVal != null) {
        const n = Number(String(byeVal).replace(/[^\d]/g,''));
        if (Number.isFinite(n)) bye = n;
      }

      const ecrdVal = get(cols.ecrd);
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
      ecr: Number.isFinite(ecrdMean) ? ecrdMean : null
    });
  }

  console.log(chalk.gray(`📥 Loaded ${board.length} players from ${files.length}/${files.length} sources`));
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

// ------------------ Keepers ------------------
function slotPosInRound(round, slot, teams, draftType) {
  return myPosInRound(round, teams, slot, draftType);
}
function pickNoFromRoundSlot(round, slot, teams, draftType) {
  const pos = slotPosInRound(round, slot, teams, draftType);
  return (round - 1) * teams + pos;
}
function parseDotPick(s) {
  if (!s) return null;
  const m = String(s).trim().match(/^(\d+)\.(\d+)$/);
  if (!m) return null;
  return { round: Number(m[1]), slot: Number(m[2]) };
}

// Load keepers.csv → array of { pick_no, round, slot, name, norm, pos, team }
async function loadKeepers(teams, draftType) {
  if (!(await fs.pathExists(KEEPERS_FILE))) return [];
  const raw = await fs.readFile(KEEPERS_FILE, 'utf8');
  const rows = parse(raw, { columns:true, skip_empty_lines:true, trim:true });

  const out = [];
  for (const r of rows) {
    const name = (r.player || r.Player || '').trim();
    if (!name) continue;

    const pos  = canonicalPos(r.position || r.pos || '');
    const team = (r.team || r.Team || '').trim().toUpperCase();

    let round = Number(r.round || r.Round || 0);
    let slot  = Number(r.slot  || r.Slot  || 0);

    // allow "pick" like "5.07"
    if ((r.pick || r.Pick)) {
      const dp = parseDotPick(r.pick || r.Pick);
      if (dp) { round = dp.round; slot = dp.slot; }
    }

    if (!round || !slot || slot < 1 || slot > teams) {
      console.log(chalk.yellow(`⚠️  Keeper row skipped (need round & slot 1..${teams}): ${name}`));
      continue;
    }

    const pick_no = pickNoFromRoundSlot(round, slot, teams, draftType);
    out.push({ pick_no, round, slot, name, norm: normalizeName(name), pos, team });
  }

  if (out.length) {
    console.log(chalk.cyan.bold('\n🔒 Keepers loaded'));
    for (const k of out.sort((a,b)=>a.pick_no - b.pick_no)) {
      console.log(`   • R${k.round} P${k.slot} → ${k.name}${k.team?` (${k.team})`:''}${k.pos?` [${k.pos}]`:''}`);
    }
  }
  return out;
}

// Given API picks + keepers, compute:
// - set of "taken" name norms up to the current point (API picks + keepers already assigned by schedule)
// - adjusted currentOverall
// - combined list of realized picks (API + synthetic keeper picks that have occurred)
function combinePicksWithKeepers(apiPicks, keepers, teams) {
  const kByPick = new Map();
  for (const k of keepers) kByPick.set(k.pick_no, k);

  // Map of actual API picks by pick_no
  const realByPick = new Map();
  let maxRealPickNo = 0;

  for (const p of apiPicks) {
    const no = Number(p.pick_no || 0);
    if (no > 0) {
      realByPick.set(no, p);
      if (no > maxRealPickNo) maxRealPickNo = no;
    }
  }

  // Any keepers that *should already have happened* in the timeline but aren't present in API response yet
  const keeperSoFar = [];
  for (const [no, k] of kByPick.entries()) {
    if (no <= maxRealPickNo && !realByPick.has(no)) keeperSoFar.push(k);
  }

  // Current overall advances by real picks + keeper placeholders that are already due
  const currentOverall = (apiPicks.filter(p => p?.player_id).length + keeperSoFar.length) + 1;

  // Build taken set: API-made + any keeper whose pick_no < currentOverall (strictly before now)
  const taken = new Set();
  const realized = [...apiPicks];

  for (const p of apiPicks) {
    const fn = p?.metadata?.first_name || '';
    const ln = p?.metadata?.last_name || '';
    const full = toFullName(fn, ln);
    if (full) taken.add(normalizeName(full));
  }
  for (const k of keepers) {
    if (k.pick_no < currentOverall) {
      taken.add(k.norm);
      // Inject a synthetic pick if API doesn’t have it yet
      if (!realByPick.has(k.pick_no)) {
        realized.push({
          pick_no: k.pick_no,
          round: k.round,
          draft_slot: k.slot,
          metadata: { first_name: k.name.split(' ')[0] || '', last_name: k.name.split(' ').slice(1).join(' ') || '', position: k.pos, team: k.team },
          _virtual_keeper: true
        });
      }
    }
  }

  realized.sort((a,b)=> (a.pick_no||0) - (b.pick_no||0));
  return { takenSet: taken, currentOverall, realized };
}

// ------------------ Recent picks helpers (true newest-first) ------------------
function pickOrder(p, teams = 12){
  if (Number.isFinite(p?.pick_no)) return p.pick_no;
  const r = Number(p?.round || 1);
  const s = Number(p?.draft_slot || 1);
  return (r - 1) * teams + s;
}
function recentPicksCompact(realized, playersMap, k = 12, teams = 12){
  const ordered = realized.slice().sort((a,b) => pickOrder(a,teams) - pickOrder(b,teams));
  const last = ordered.slice(-k).reverse(); // newest -> oldest
  return last.map(p => ({
    pick_no: p.pick_no ?? pickOrder(p,teams),
    round: p.round,
    slot: p.draft_slot,
    name: p._virtual_keeper
      ? toFullName(p.metadata.first_name, p.metadata.last_name)
      : toFullName(playersMap[p.player_id]?.first_name, playersMap[p.player_id]?.last_name) || '',
    pos: p._virtual_keeper
      ? canonicalPos(p.metadata.position)
      : canonicalPos(p?.metadata?.position || playersMap[p.player_id]?.position || ''),
    team: p._virtual_keeper
      ? (p.metadata.team || '')
      : (playersMap[p.player_id]?.team || '')
  }));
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

  let base;
  if (pos === 'QB' || pos === 'TE') base = 2.0;
  else if (pos === 'K')             base = 0.5;
  else if (pos === 'DST')           base = 0.6;
  else                              base = 3.0;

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
  const last = picks.slice(-k).filter(p => p?.player_id || p?._virtual_keeper);
  const counts = { QB:0, RB:0, WR:0, TE:0, K:0, DST:0 };
  for (const pk of last) {
    const raw = pk?._virtual_keeper ? pk?.metadata?.position : (pk?.metadata?.position || playersMap[pk.player_id]?.position);
    const pos = canonicalPos(raw);
    if (counts[pos] != null) counts[pos]++;
  }
  const bonus = {};
  for (const p of ['QB','RB','WR','TE','K','DST']) bonus[p] = Math.max(0, counts[p] - (k/4)) * 0.6;
  return bonus;
}
function computeReplacement(board, startersNeeded, teams){
  const rep = {};
  const hasProj = board.some(r => r.proj != null);
  if (!hasProj) return null;

  for (const pos of ['QB','RB','WR','TE','K','DST']) {
    const perTeam = startersNeeded[pos] || 0;
    if (!perTeam) { rep[pos] = 0; continue; }

    const pool = board.filter(r => r.pos === pos && r.proj != null)
                      .sort((a,b)=>b.proj - a.proj);

    const idx = Math.min(pool.length - 1, Math.max(0, (teams * perTeam) - 1));
    rep[pos] = pool[idx]?.proj ?? 0;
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

// ------------------ Recommendation engine ------------------
function recommend({
  board, takenSet, reservedSet, myPicks, teams, currentOverall, nextOverall,
  startersNeeded, sigma, tierEnds, runBonus, replacement, roundNow
}) {
  const myCounts = {};
  for (const p of myPicks) myCounts[p.pos] = (myCounts[p.pos] || 0) + 1;
  const myByeCounts = buildByeCounts(myPicks);

  const avail = board.filter(r => {
    if (takenSet.has(r.norm)) return false;                 // already drafted
    if (reservedSet && reservedSet.has(r.norm)) return false; // ANY keeper is not draftable by anyone
    const isFA = !r.team || r.team === 'FA' || r.team === 'FREE AGENT';
    if (!ALLOW_FA && isFA) return false;
    return true;
  });

  const recs = avail.map(r => {
    const rawProj = r.proj;

    let baseVal;
    let proj = rawProj;
    let rep  = 0;

    const posScale = (r.pos === 'K') ? POS_VORP_SCALER_K
                   : (r.pos === 'DST') ? POS_VORP_SCALER_DST
                   : 1;

    if (replacement && rawProj != null) {
      rep    = replacement[r.pos] ?? 0;
      baseVal= (rawProj - rep) * posScale;
    } else {
      const idx = (r.rank ?? r.adp ?? 500);
      const proxy = (250 - idx) * RANK_PROXY_MULT;
      baseVal = proxy * posScale;
      if (proj == null) proj = proxy;
    }

    const risk      = computeNextPickRisk(r.adp ?? r.rank, currentOverall, nextOverall, sigma);
    const need      = positionNeedBonus(r.pos, myCounts, startersNeeded);
    const isTierEnd = tierEnds.has(r.norm) ? 1 : 0;
    const tier      = isTierEnd ? 1 : 0;
    const run       = runBonus[r.pos] || 0;
    const stack     = stackBonus(r, myPicks);

    const vol = r.vol || 0;
    let volAdj = 0;
    if (UPSIDE_MODE === 'spicy')            volAdj = Math.min(6, vol * 0.5);
    else if (UPSIDE_MODE === 'balanced')    volAdj = Math.min(3, vol * 0.2);
    else if (UPSIDE_MODE === 'conservative') volAdj = -Math.min(4, vol * 0.3);

    const ecrDelta = (Number.isFinite(r.ecr) ? r.ecr : 0);
    const hasAdp   = Number.isFinite(r.adp);
    let marketAdj = 0;
    if (hasAdp && ecrDelta !== 0) {
      const clamped = Math.max(-MARKET_EDGE_MAX_DELTA, Math.min(MARKET_EDGE_MAX_DELTA, ecrDelta));
      marketAdj = -clamped * MARKET_EDGE_WEIGHT; // undervalued (neg) -> +
      if (marketAdj > 0) marketAdj = Math.min(marketAdj, MARKET_EDGE_CAP);
      else               marketAdj = Math.max(marketAdj, -MARKET_EDGE_CAP);
    }

    // guardrails
    let penalty = 0;
    if (roundNow < NO_K_BEFORE_ROUND && r.pos === 'K')     penalty -= 500;
    if (roundNow < NO_DST_BEFORE_ROUND && r.pos === 'DST') penalty -= 500;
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
      rawProj, proj, vorp: (rawProj != null && replacement) ? (rawProj - (replacement[r.pos] ?? 0)) : null,
      score, risk, need, isTierEnd, run, stack, vol, volAdj, penalty, marketAdj, ecr: ecrDelta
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
  const rosterPositions = (league?.roster_positions || []).map(canonicalPos);
  let startersNeeded  = allocateFlex(deriveStartersNeeded(rosterPositions));
  if (startersNeeded.DEF) { startersNeeded.DST = (startersNeeded.DST || 0) + startersNeeded.DEF; delete startersNeeded.DEF; }
  if (startersNeeded.D)   { startersNeeded.DST = (startersNeeded.DST || 0) + startersNeeded.D;   delete startersNeeded.D; }

  // 3) No keepers in this edition
  const keepers = [];
  const reservedKeepers = new Set();

  const tierEnds     = buildTiers(board);
  const replacement  = computeReplacement(board, startersNeeded, teams);

  console.log(chalk.gray(`League: ${league?.name || league?.league_id} | Teams: ${teams} | Rounds: ${rounds}`));
  console.log(chalk.gray(`My slot: ${MY_SLOT} | Draft type: ${DRAFT_TYPE} | Scoring: ${SCORING.toUpperCase()}`));
  console.log(chalk.gray(`Starters needed (approx): ${JSON.stringify(startersNeeded)}`));
  console.log(chalk.gray(`Projections present: ${replacement ? 'yes (VORP enabled)' : 'no (rank/ADP proxy)'}`));
  console.log(chalk.gray(`Draft ID: ${draft?.draft_id}`));

  let lastPickCount = 0;
  let lastDisplayKey = '';
  const loggedVirtual = new Set(); // keepers we've already logged as picks

  while (true) {
    try {
      const picks = await getPicks(draft.draft_id);
      const made = picks.filter(p => p?.player_id);

      // Merge with keepers to compute the real "timeline"
      const { takenSet, currentOverall, realized } = combinePicksWithKeepers(made, keepers, teams);

      // Log new API picks (only real)
      if (picks.length !== lastPickCount) {
        const newOnes = picks.slice(lastPickCount);
        for (const pk of newOnes) {
          const nm = mapSleeperPickToName(pk, playersMap) || '(unknown)';
          const rd = pk.round, slot = pk.draft_slot, on = pk.pick_no;
          console.log(`🧲 Pick ${on} (R${rd}, Slot ${slot}): ${nm}`);
        }
        lastPickCount = picks.length;
      }

      // Also log any virtual keeper picks we haven't shown yet
      for (const pk of realized) {
        if (pk._virtual_keeper && !loggedVirtual.has(pk.pick_no)) {
          const nm = pk?.metadata ? toFullName(pk.metadata.first_name, pk.metadata.last_name) : '(keeper)';
          console.log(`🔒 Keeper ${pk.pick_no} (R${pk.round}, Slot ${pk.draft_slot}): ${nm}`);
          loggedVirtual.add(pk.pick_no);
        }
      }

      // my picks (from realized)
      const myPicks = [];
      const mine = realized.filter(p => p.draft_slot === MY_SLOT);
      for (const pk of mine) {
        const nm = pk._virtual_keeper
          ? toFullName(pk.metadata.first_name, pk.metadata.last_name)
          : mapSleeperPickToName(pk, playersMap);
        if (!nm) continue;
        const norm = normalizeName(nm);
        const b = nameIndex.get(norm);
        const pos = canonicalPos(b?.pos || pk?.metadata?.position || (playersMap[pk.player_id]?.position) || 'UNK');
        const team= b?.team|| (pk?.metadata?.team || playersMap[pk.player_id]?.team || '');
        const bye = b?.bye ?? playersMap[pk.player_id]?.bye_week ?? null;
        myPicks.push({ name: nm, pos, team, bye });
      }

      // ALSO include my own future keeper(s) for team-need planning (but not marked as drafted)
      const myFutureKeepers = keepers
        .filter(k => k.slot === MY_SLOT && k.pick_no >= currentOverall)
        .sort((a,b)=>a.pick_no - b.pick_no);
      for (const fk of myFutureKeepers) {
        const b = nameIndex.get(fk.norm);
        const pos = b?.pos || fk.pos || 'UNK';
        const team= b?.team|| fk.team || '';
        const bye = b?.bye ?? null;
        myPicks.push({ name: `${fk.name} [keeper R${fk.round}]`, pos, team, bye, _future_keeper: true });
      }

      const nextOverall = nextPickNumber(currentOverall, teams, MY_SLOT, DRAFT_TYPE);
      const picksUntilMe = Math.max(0, nextOverall - currentOverall);
      const roundNow    = Math.ceil(currentOverall / teams);

      // If this exact pick is a keeper for my slot, just tell me and continue
      const myKeeperNow = keepers.find(k => k.pick_no === nextOverall && k.slot === MY_SLOT);
      if (myKeeperNow) {
        const nm = myKeeperNow.name;
        console.log(chalk.green.bold(`\n✅ Your pick (R${myKeeperNow.round}, Slot ${myKeeperNow.slot}) is a KEEP — ${nm}. Skipping recs for this pick.\n`));
        await sleep(POLL_MS);
        continue;
      }

      // dynamic sigma by round + style
      let dynamicSigma = Math.max(6, Math.min(16, Math.round((teams * 0.7) + (roundNow * 0.8))));
      if (UPSIDE_MODE === 'conservative') dynamicSigma = Math.max(6, dynamicSigma - 2);
      if (UPSIDE_MODE === 'spicy')       dynamicSigma = Math.min(18, dynamicSigma + 2);

      const runBonus = recentRunBias(realized, playersMap);

      const top = recommend({
        board, takenSet, reservedSet: reservedKeepers, myPicks, teams,
        currentOverall, nextOverall, startersNeeded,
        sigma: dynamicSigma, tierEnds, runBonus, replacement, roundNow
      });

      if (!top.length) {
        const key = `empty-${realized.length}`;
        if (key !== lastDisplayKey) {
          console.log(chalk.yellow('\n(No available players in your board yet. Add/expand your sources.)\n'));
          lastDisplayKey = key;
        }
      } else {
        const key = `${picksUntilMe}|${top.slice(0,5).map(x=>x.norm).join(',')}`;
        if (key !== lastDisplayKey) {
          if (picksUntilMe <= teams) {
            const combo = comboScore(top, currentOverall, nextOverall, teams, dynamicSigma);
            if (combo) {
              console.log(chalk.magenta(`🔁 Combo EV favors: ${combo.first.name} → ${combo.second.name}`));
            }
          }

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
            console.log(`${i+1}. ${r.name} ${chalk.gray(`(${r.pos} ${r.team||''})`)} — ${val} ${chalk.gray('| ' + why.join(', '))}`);
          });
          console.log('');

          // Shareable prompt (manual AI)
          const recent = recentPicksCompact(realized, playersMap, PROMPT_RECENT_K, teams); // newest -> oldest
          const startersToString = (s)=>Object.entries(s).filter(([,n])=>n>0).map(([pos,n])=>`${pos}-${n}`).join(', ');
          const myRosterSummary = (list)=>{
            if (!list.length) return '(empty)';
            const byPos = list.reduce((m,p)=>{ (m[p.pos]=m[p.pos]||[]).push(`${p.name}${p.team?` (${p.team})`:''}`); return m; },{});
            const order = ['QB','RB','WR','TE','DST','K','UNK'];
            return order.filter(pos => byPos[pos]).map(pos => `${pos}: ${byPos[pos].join(', ')}`).join('\n- ');
          };
          const cands = top.slice(0, PROMPT_TOP_K).map(c=>{
            const bits = [];
            if (Number.isFinite(c.proj)) bits.push(`proj ${round(c.proj,1)}`);
            if (Number.isFinite(c.vorp)) bits.push(`VORP ${round(c.vorp,1)}`);
            if (Number.isFinite(c.adp))  bits.push(`ADP ${round(c.adp,1)}`);
            if (Number.isFinite(c.ecr) && Math.abs(c.ecr)>=1) bits.push(`ECRvsADP ${c.ecr}`);
            if (Number.isFinite(c.risk)) bits.push(`risk ${round(c.risk*100,0)}%`);
            return `- ${c.name} (${c.pos} ${c.team||''}) — ${bits.join(', ')}`;
          }).join('\n');

          const prompt = [
            `League: ${teams}-team, ${SCORING.toUpperCase()}`,
            `Roster slots: ${startersToString(startersNeeded)}`,
            `Draft slot: ${MY_SLOT}`,
            `Round/Pick: R${Math.ceil(currentOverall/teams)} Pick ${((currentOverall-1)%teams)+1}`,
            `Picks until next: ${Math.max(0, nextOverall - currentOverall)}`,
            `My roster so far:\n- ${myRosterSummary(myPicks)}`,
            ``,
            `Recent picks (most recent first):`,
            `${recent.map((p,i)=>`${i+1}) ${p.name} (${p.pos} ${p.team||''})`).join('\n') || '(none)'}`,
            ``,
            `Top available candidates:`,
            `${cands || '(none)'}`,
            ``,
            `Preferences / tiebreakers (optional):`,
            `- Risk tolerance: balanced`,
            `- Avoid same bye? no`,
          ].join('\n');

          console.log(chalk.white.bold('📋 Copy/paste this into ChatGPT:'));
          console.log('```');
          console.log(prompt);
          console.log('```');

          lastDisplayKey = key;
        }
      }
    } catch (err) {
      console.error('❌ Loop error:', err?.message || err);
    }
    await sleep(POLL_MS);
  }
}

if (!LEAGUE_ID) {
  console.error('❌ Set SLEEPER_LEAGUE_ID in .env (can be league_id or draft_id)');
  process.exit(1);
}
main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
