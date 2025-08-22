// convert-espn.js
// Parses sheets like:
// Rank  Player(with TEAM jammed in e.g. "Ja'Marr Chase CIN7")  Pos  Points  ...  Bye  ADP  (and extra columns)
// Writes: player,position,team,adp,rank,proj_points,bye

const fs = require('fs-extra');

const INPUT  = process.env.INPUT  || 'raw_adp.txt';
const OUTPUT = process.env.OUTPUT || 'footballguys.csv';
const TEAMS  = Number(process.env.LEAGUE_SIZE || 12);

const TEAM_FIX = { JAC:'JAX', WSH:'WAS', OAK:'LV', SD:'LAC', STL:'LAR', LA:'LAR', ARZ:'ARI' };
const fixTeam  = t => (TEAM_FIX[String(t||'').toUpperCase()] || String(t||'').toUpperCase());
const cleanPos = s => String(s||'').toUpperCase().replace(/[^A-Z]/g,''); // WR1 -> WR
const toNum    = s => {
  if (s == null || s === '' || s === '-' || s === '—') return null;
  const n = Number(String(s).replace(/,/g,'').trim());
  return Number.isFinite(n) ? n : null;
};
const roundPickToOverall = (s, teams=12) => {
  if (!/^\d+\.\d+$/.test(s)) return null;
  const [r,p] = s.split('.').map(Number);
  if (!r || !p || p > teams) return null;
  return (r-1)*teams + p;
};

// "Ja'Marr Chase CIN7" -> { name:"Ja'Marr Chase", team:"CIN" }
function splitPlayerCell(cell) {
  const s = String(cell||'').trim();
  // Try "... NAME TEAM##"
  let m = s.match(/^(.*\S)\s+([A-Z]{2,3})(\d+)?$/);
  if (m) return { name: m[1].trim(), team: fixTeam(m[2]) };
  // Try "... NAME TEAM" (no trailing number)
  m = s.match(/^(.*\S)\s+([A-Z]{2,3})$/);
  if (m) return { name: m[1].trim(), team: fixTeam(m[2]) };
  return { name: s, team: '' };
}

// Split a data row into columns: prefer tabs; else split on 2+ spaces
function tokenize(line) {
  if (line.includes('\t')) return line.split('\t').map(x => x.trim());
  return line.split(/\s{2,}/).map(x => x.trim()).filter(Boolean);
}

(async () => {
  if (!(await fs.pathExists(INPUT))) {
    console.error(`❌ Can't find ${INPUT}. Paste your rankings into that file first.`);
    process.exit(1);
  }
  const raw = await fs.readFile(INPUT, 'utf8');
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

  const rows = [];
  for (const line of lines) {
    // Skip headers/tiers/section lines
    if (/^(rank|espn|tier\b)/i.test(line)) continue;

    // Must start with a rank number
    const rankMatch = line.match(/^(\d+)\b/);
    if (!rankMatch) continue;

    // Tokenize; expected columns (min):
    // [Rank, PlayerCell, Pos, Points, Games, Age, Exp, Bye, ADP, ...]
    const cols = tokenize(line);
    if (cols.length < 9) continue;

    const rank = toNum(cols[0]);
    const { name, team } = splitPlayerCell(cols[1]);
    const position = cleanPos(cols[2]);          // e.g., "WR1" -> "WR"
    const points = toNum(cols[3]);               // becomes proj_points
    // const games  = toNum(cols[4]);            // unused
    // const age    = toNum(cols[5]);            // unused
    // const exp    = cols[6];                   // can be "R" or number (unused)
    const bye     = toNum(cols[7]);
    const adpRaw  = cols[8];
    let adp       = roundPickToOverall(adpRaw, TEAMS) ?? toNum(adpRaw);

    if (!rank || !name || !position) continue;

    rows.push({
      player: name,
      position,
      team,
      adp: adp ?? rank,         // fallback if ADP missing
      rank,
      proj_points: points ?? '',
      bye: bye ?? ''
    });
  }

  if (!rows.length) {
    console.error('❌ Could not parse any rows. If the site copied with single spaces, try copying as TSV or export to CSV.');
    process.exit(1);
  }

  const header = 'player,position,team,adp,rank,proj_points,bye\n';
  const csv = header + rows.map(r => {
    const q = v => `"${String(v ?? '').replace(/"/g,'""')}"`;
    return [r.player, r.position, r.team, r.adp, r.rank, r.proj_points, r.bye].map(q).join(',');
  }).join('\n') + '\n';

  await fs.writeFile(OUTPUT, csv);
  console.log(`✅ Wrote ${OUTPUT} with ${rows.length} rows. (LEAGUE_SIZE=${TEAMS})`);
})();
