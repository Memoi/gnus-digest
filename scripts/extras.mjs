// Fonctions annexes du digest : historique de liquidité, archive des journées, jalons GitHub.
// Chaque fonction « pure » est testable sans réseau.

// Le minuteur est ANNULÉ dès que la tâche se termine : sinon Node reste en attente jusqu'à l'échéance (jusqu'à plusieurs minutes de perdues).
export function withTimeout(promise, ms, label = 'step') {
  let timer;
  const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${label} timed out after ${ms / 1000}s`)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

const fin = x => (Number.isFinite(x) ? Number(x.toPrecision(6)) : null);   // pas de NaN/Infinity dans le JSON, valeurs arrondies

/* ---------------- liquidité ---------------- */
// core = pool-core.js déjà initialisé avec ethers
export async function fetchLiquiditySnapshot(core, date) {
  const out = {};
  await Promise.all(Object.entries(core.CHAINS).map(async ([k, c]) => {
    try {
      // tickRange : on ne lit que les ticks proches du prix (≈ ±16 %), largement assez pour mesurer ±5 % : bien plus rapide qu'un balayage complet
      const S = await core.loadPool({ chain: k, addr: c.addr, urls: c.rpcs, block: 'latest', status: () => {}, tickRange: 1500 });
      const D = core.derive(S);
      const cost = pct => {
        const up = core.calcRow(S, D, pct), dn = core.calcRow(S, D, -pct);
        return { buy: up.noLiq || D.quoteUsd == null ? null : fin(up.quote * D.quoteUsd),      // dollars à dépenser pour +pct %
                 sell: dn.noLiq || D.baseUsd == null ? null : fin(dn.base * D.baseUsd) };      // valeur (prix courant) des tokens à vendre pour −pct %
      };
      const bBal = (D.baseIsT0 ? S.bal0 : S.bal1) / 10 ** D.dBase, qBal = (D.baseIsT0 ? S.bal1 : S.bal0) / 10 ** D.dQuote;
      out[k] = { pair: `${D.baseSym}/${D.quoteSym}`, v3: !!S.v3, fee: S.fee, priceUsd: fin(D.baseUsd), priceQuote: fin(D.basePrice),
                 tvlUsd: D.quoteUsd != null ? fin((bBal * D.basePrice + qBal) * D.quoteUsd) : null, d2: cost(2), d5: cost(5), block: S.block,
                 // contenu du pool, token par token (quantité et valeur en dollars)
                 bal: { base: { sym: D.baseSym, amount: fin(bBal), usd: D.baseUsd != null ? fin(bBal * D.baseUsd) : null },
                        quote: { sym: D.quoteSym, amount: fin(qBal), usd: D.quoteUsd != null ? fin(qBal * D.quoteUsd) : null } } };
    } catch (e) { out[k] = { error: String(e.message || e).slice(0, 160) }; }
  }));
  return { date, chains: out };
}
export function updateLiquidityHistory(history, snap, max = 400) {
  return history.filter(h => h.date !== snap.date).concat(snap).sort((a, b) => a.date.localeCompare(b.date)).slice(-max);
}


/* ---------------- archive hebdomadaire ---------------- */
function archiveAddDays(key, amount) {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + amount));
  return date.toISOString().slice(0, 10);
}

function archiveMonday(key) {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const offset = (date.getUTCDay() + 6) % 7;
  return archiveAddDays(key, -offset);
}

const MIGRATED_WEEK_TEXT = {
  '2026-11-09':
    'The SDK gained important security improvements, including password hashing, rotating refresh tokens, service registration and payout address support. The blockchain network improved its build process, backup and cold-storage handling, while investor tools received calculation, formatting and accessibility updates. Wallet diagnostics and job-processing reporting were also improved.',
  '2026-11-16':
    'The blockchain network saw substantial development, with a new durability check, research phases, protocol fixes, upgrades and extensive testing and documentation. The SDK received improvements to scaffolding, pagination and configuration, while the wallet application gained startup and account-related fixes. Documentation and evidence for network milestones were expanded.',
  '2026-11-23':
    'The blockchain network received security, dispatch and database reliability improvements, together with regression tests and build fixes. The cognitive system gained architecture-review capabilities and build-environment changes. The SDK and client scaffolding tools added validation, configuration and generation improvements, while the public website received new documents and a brochure viewer.',
  '2026-11-30':
    'The SDK added a Python code generator and refined its generation settings, while the C++ scaffolding tool restored legacy behavior. The blockchain network had mostly automated activity on December 1 and 2, followed by CI infrastructure improvements on December 3, including updated macOS and Ubuntu setup scripts and fixes to Windows Docker installation.'
};

/* Migration idempotente des anciennes entrées quotidiennes. */
export function migrateLegacyArchive(dailyArchive, todayKey) {
  if (!Array.isArray(dailyArchive) || !dailyArchive.length) return [];

  const groups = new Map();

  for (const day of dailyArchive) {
    if (!day?.date || !/^\d{4}-\d{2}-\d{2}$/.test(day.date)) continue;
    const weekStart = archiveMonday(day.date);
    if (!groups.has(weekStart)) groups.set(weekStart, []);
    groups.get(weekStart).push(day);
  }

  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([weekStart, entries]) => {
      entries.sort((a, b) => a.date.localeCompare(b.date));
      const weekEnd = archiveAddDays(weekStart, 6);
      const repos = [...new Set(entries.flatMap(e => e.repos || []))].sort();
      const domainsMap = new Map();
      const releasesMap = new Map();

      for (const entry of entries) {
        for (const domain of entry.domains || []) {
          const old = domainsMap.get(domain.name) || {
            name: domain.name, commits: 0, automated: 0
          };
          old.commits += domain.commits || 0;
          domainsMap.set(domain.name, old);
        }
        for (const release of entry.releases || []) {
          releasesMap.set(`${release.repo}|${release.tag}`, release);
        }
      }

      return {
        weekStart,
        weekEnd,
        commits: entries.reduce((sum, e) => sum + (e.commits || 0), 0),
        automated: entries.reduce((sum, e) => sum + (e.automated || 0), 0),
        ai: false,
        summarySource: 'legacy-migration',
        text: MIGRATED_WEEK_TEXT[weekStart] ||
          `GitHub activity from ${weekStart} to ${weekEnd}.`,
        repos,
        domains: [...domainsMap.values()].sort(
          (a, b) => b.commits - a.commits || a.name.localeCompare(b.name)
        ),
        releases: [...releasesMap.values()],
        daysCovered: new Set(entries.map(e => e.date)).size,
        dataThrough: entries.at(-1).date,
        complete: weekEnd < todayKey
      };
    });
}

/* Ajoute uniquement une semaine complète, sans doublon. */
export function updateArchive(archive, digest, max = 800) {
  const byWeek = new Map(
    (Array.isArray(archive) ? archive : [])
      .filter(e => e?.weekStart && e.complete === true)
      .map(e => [e.weekStart, e])
  );

  const w = digest?.archiveWeek;
  if (!w || w.complete !== true || !w.from || !w.to) {
    return [...byWeek.values()]
      .sort((a, b) => a.weekStart.localeCompare(b.weekStart))
      .slice(-max);
  }

  const entry = {
    weekStart: w.from,
    weekEnd: w.to,
    commits: w.commits || 0,
    automated: w.automated || 0,
    ai: !!w.summary,
    text: w.summary || w.headline || 'No activity summary available.',
    repos: w.repoNames || [],
    domains: (w.domains || []).map(g => ({
      name: g.name,
      commits: g.commits || 0,
      automated: g.automated || 0
    })),
    releases: w.releaseItems || [],
    daysCovered: 7,
    dataThrough: w.dataThrough || w.to,
    complete: true
  };

  const old = byWeek.get(entry.weekStart);

  if (old?.summarySource === 'legacy-migration' && !entry.ai) {
    // Préserver le résumé historique, mais actualiser les statistiques.
    entry.text = old.text;
    entry.summarySource = old.summarySource;
    byWeek.set(entry.weekStart, entry);
  } else if (old?.ai && !entry.ai) {
    byWeek.set(entry.weekStart, old);
  } else {
    byWeek.set(entry.weekStart, entry);
  }

  return [...byWeek.values()]
    .sort((a, b) => a.weekStart.localeCompare(b.weekStart))
    .slice(-max);
}

/* ---------------- jalons GitHub (milestones) ---------------- */
export function summarizeMilestones(repoNodes) {
  const out = [];
  for (const r of repoNodes) {
    if (!r || r.isArchived) continue;
    for (const m of r.milestones?.nodes || []) {
      const open = m.open?.totalCount || 0, closed = m.closed?.totalCount || 0;
      if (open + closed === 0) continue;                                   // jalon vide : ignoré
      out.push({ repo: r.name, title: m.title, url: m.url, dueOn: m.dueOn || null, percent: Math.round(m.progressPercentage ?? (100 * closed / (open + closed))), open, closed });
    }
  }
  // échéance proche d'abord, puis sans échéance par avancement décroissant
  return out.sort((a, b) => (a.dueOn && b.dueOn ? a.dueOn.localeCompare(b.dueOn) : a.dueOn ? -1 : b.dueOn ? 1 : b.percent - a.percent)).slice(0, 20);
}
