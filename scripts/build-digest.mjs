// Génère public/digest.json : résumé quotidien + hebdomadaire de l'activité GitHub d'une organisation.
// Node 20+, aucune dépendance. Résumé 100 % règles (gratuit) ; IA gratuite optionnelle (USE_LLM=1).
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { writeArchivePages } from './archive-pages.mjs';
import { withTimeout, fetchLiquiditySnapshot, updateLiquidityHistory, updateArchive, migrateLegacyArchive, summarizeMilestones } from './extras.mjs';
import { fetchReleaseTracker } from './release-tracker.mjs';

export const ORG    = process.env.ORG || 'GeniusVentures';
const SITE_URL = (process.env.SITE_URL || 'https://gnus-digest.vercel.app').replace(/\/$/, '');
const DOCS_ORIGIN = process.env.DOCS_ORIGIN || 'https://docs.gnus.ai/';
const DAYS   = Number(process.env.DAYS || 7);
const TZ     = process.env.TZ_NAME || 'Europe/Zurich';   // fuseau utilisé pour découper les jours
const TOKEN  = process.env.GITHUB_TOKEN || '';
const API    = 'https://api.github.com';

/* ---------------- GitHub API ---------------- */
export async function gh(path, params = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: {
    Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'gnus-digest',
    ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}) } });
  if (!res.ok) throw new Error(`GitHub ${res.status} on ${url.pathname}`);
  return res.json();
}
export async function ghAll(path, params = {}, maxPages = 5) {
  let out = [];
  for (let page = 1; page <= maxPages; page++) {
    const d = await gh(path, { ...params, per_page: 100, page });
    out = out.concat(d);
    if (d.length < 100) break;
  }
  return out;
}

export async function ghql(query, variables) {
  if (!TOKEN) throw new Error('GITHUB_TOKEN is required (GraphQL API needs authentication)');
  const res = await fetch(API + '/graphql', { method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'gnus-digest' },
    body: JSON.stringify({ query, variables }) });
  if (!res.ok) throw new Error(`GitHub GraphQL ${res.status}`);
  const j = await res.json();
  if (j.errors) throw new Error('GitHub GraphQL: ' + j.errors.map(e => e.message).join('; '));
  return j.data;
}

// Commits de TOUTES les branches d'un repo depuis `since` (1 requête par page de 100 branches)
const COMMITS_QUERY = `query($owner:String!,$name:String!,$since:GitTimestamp!,$after:String){
  repository(owner:$owner,name:$name){
    refs(refPrefix:"refs/heads/",first:100,after:$after){
      pageInfo{hasNextPage endCursor}
      nodes{ name target{ ... on Commit{ history(since:$since,first:100){ nodes{ oid url message committedDate author{ name user{login} } } } } } }
    }
  }
}`;
async function fetchCommitsAllBranches(name, since) {
  const byOid = new Map();
  let after = null;
  for (let page = 0; page < 3; page++) {
    const d = await ghql(COMMITS_QUERY, { owner: ORG, name, since: since.toISOString(), after });
    const refs = d.repository.refs;
    for (const b of refs.nodes) {
      for (const c of b.target?.history?.nodes || []) {
        const cur = byOid.get(c.oid);
        if (cur) cur.branches.add(b.name);
        else byOid.set(c.oid, { sha: c.oid, url: c.url, date: c.committedDate, message: c.message,
          author: c.author?.user?.login || c.author?.name || 'unknown', isLogin: !!c.author?.user?.login, branches: new Set([b.name]) });
      }
    }
    if (!refs.pageInfo.hasNextPage) break;
    after = refs.pageInfo.endCursor;
  }
  return [...byOid.values()].map(c => ({ ...c, branches: [...c.branches] }));   // dédoublonné par SHA
}

async function fetchActivity(since) {
  const repos = await ghAll(`/orgs/${ORG}/repos`, { type: 'public', sort: 'pushed', direction: 'desc' }, 3);
  const active = repos.filter(r => !r.archived && r.pushed_at && new Date(r.pushed_at) >= since);
  const out = [];
  for (let i = 0; i < active.length; i += 5) {
    const chunk = await Promise.all(active.slice(i, i + 5).map(async r => {
      const [commits, releases] = await Promise.all([
        fetchCommitsAllBranches(r.name, since),
        gh(`/repos/${ORG}/${r.name}/releases`, { per_page: 50 }).catch(() => []),
      ]);
      return {
        name: r.name, url: r.html_url,
        commits,
        releases: releases.filter(x => x.published_at && new Date(x.published_at) >= since && !x.draft)
          .map(x => ({ name: x.name || x.tag_name, tag: x.tag_name, url: x.html_url, date: x.published_at, prerelease: !!x.prerelease })),
      };
    }));
    out.push(...chunk);
  }
  return out;
}

/* ---------------- Résumé par règles ---------------- */
const RULES = [
  ['tests',      /^(test|tests)\b|\b(tests?|flaky|stabili[sz]e)\b/i],
  ['upgraded',   /^(bump|upgrade)\b|\b(upgrade[sd]?|bump(ed)?|update[sd]? (to|dependenc|version))/i],
  ['fixed',      /^(fix|bugfix|hotfix)\b|\b(fix(es|ed)?|bug|crash|repair|resolve[sd]?)\b/i],
  ['added',      /^(feat|add|implement|introduce|support)\b|\b(add(s|ed)?|implement(s|ed)?|introduc(e|ed)|support)\b/i],
  ['docs',       /^docs?\b|\b(readme|documentation)\b/i],
  ['build',      /^(ci|build|chore|release)\b|\b(workflow|pipeline|cmake|release|version)\b/i],
  ['refactored', /^(refactor|cleanup|clean up|style)\b|\b(refactor|cleanup|rename)\b/i],
];
const VERB = { fixed: 'Fixed', added: 'Added', upgraded: 'Upgraded', tests: 'Test work', docs: 'Docs',
               build: 'Build/release', refactored: 'Refactored', updated: 'Updated' };
const ORDER = ['added', 'fixed', 'upgraded', 'tests', 'build', 'refactored', 'docs', 'updated'];

export function classify(subject) {
  for (const [type, re] of RULES) if (re.test(subject)) return type;
  return 'updated';
}
export function cleanSubject(msg) {
  let s = msg.split('\n')[0].trim();
  s = s.replace(/^(\w+)(\([^)]+\))?!?:\s*/, '');            // préfixe « feat(x): »
  s = s.replace(/\s*\(#\d+\)\s*$/, '').replace(/\s*#\d+\s*$/, ''); // numéros de PR
  if (s.length > 90) s = s.slice(0, 87).trimEnd() + '…';
  if (/^[A-Z][a-z]/.test(s)) s = s[0].toLowerCase() + s.slice(1);
  return s;
}
const isNoise = m => /^(Merge (branch|pull request|remote-tracking)|Revert "Revert)/i.test(m);

const dayKey = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(d)); // YYYY-MM-DD
const addDayKey = (key, amount) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + amount)).toISOString().slice(0, 10);
};
const mondayKey = (key) => {
  const [y, m, d] = key.split('-').map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return addDayKey(key, -((weekday + 6) % 7));
};
const keysBetweenDescending = (start, end) => {
  const keys = [];
  for (let key = end; key >= start; key = addDayKey(key, -1)) keys.push(key);
  return keys;
};
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function summarizeRepoDay(commits) {
  const groups = {};
  for (const c of commits) {
    const subj = cleanSubject(c.message);
    (groups[classify(c.message.split('\n')[0])] ||= []).push(subj);
  }
  const items = ORDER.filter(t => groups[t]).map(t => {
    const strip = x => ['fixed', 'added', 'upgraded', 'updated'].includes(t)
      ? x.replace(/^(fix(es|ed)?|add(s|ed)?|implement(s|ed)?|upgrade[sd]?|bump(ed)?|update[sd]?)\s+/i, '') : x;
    const uniq = [...new Set(groups[t].map(strip))];
    const shown = uniq.slice(0, 2).join('; ');
    const more = uniq.length > 2 ? ` (+${uniq.length - 2} more)` : '';
    const text = t === 'tests' && uniq.length > 2
      ? `${VERB[t]} (${plural(groups[t].length, 'commit')}), e.g. ${shown}`
      : `${VERB[t]}: ${shown}${more}`;
    return { type: t, label: VERB[t].toLowerCase(), count: groups[t].length, text };
  });
  return items;
}

const normSubject = m => cleanSubject(m).toLowerCase().replace(/\d+/g, '#');
export const isBuildRelease = r => r.prerelease || /-(Release|Debug)$/i.test(r.tag || '') || /-(Release|Debug)$/i.test(r.name || '');

/* ---------------- Domaines (regroupement des repos) ---------------- */
// Première règle qui correspond gagne ; « * » = joker. Modifiable sans toucher au code : config/domains.json
export const DEFAULT_DOMAINS = [
  { name: 'Cognitive system (AI)',  repos: ['GeniusCognitiveSystem', '*Cognitive*', '*swarm*'] },
  { name: 'Wallet & apps',          repos: ['GeniusWallet', '*Wallet*'] },
  { name: 'Dashboards & investor tools', repos: ['gnus-dashboard', 'gnus-investor-*'] },
  { name: 'CI & infrastructure',    repos: ['CIDocker', '*docker*'] },
  { name: 'SDK & developer tools',  repos: ['GeniusSDK', '*SDK*', 'openapi-*', 'AsyncIOManager', 'thirdparty'] },
  { name: 'Docs & website',         repos: ['gitbook', 'documentation', '*docs*', '*website*'] },
  { name: 'Blockchain & network',   repos: ['SuperGenius', 'GeniusNetwork', 'rlp_enodes', 'zkLLVM', 'libp2p*', '*contracts*'] },
];
const globToRe = pat => new RegExp('^' + pat.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
export function domainOf(repoName, cfg = DEFAULT_DOMAINS) {
  for (const d of cfg) for (const pat of d.repos) if (globToRe(pat).test(repoName)) return d.name;
  return 'Other';
}
async function loadDomains() {
  try {
    const j = JSON.parse(await readFile('config/domains.json', 'utf8'));
    const arr = Array.isArray(j) ? j : j.domains;
    if (Array.isArray(arr) && arr.every(d => d && d.name && Array.isArray(d.repos))) return arr;
  } catch {}
  return DEFAULT_DOMAINS;
}

function buildDigestRange(activity, now, days, domains, explicitKeys = null) {
  const keys = explicitKeys
    ? [...explicitKeys]
    : Array.from({ length: days }, (_, i) => addDayKey(dayKey(now), -i));

  const perDay = Object.fromEntries(keys.map(k => [k, { date: k, repos: [], releases: [], ciBuilds: {}, authors: [] }]));
  const contributors = new Set();
  const people = new Map();          // identifiant GitHub -> commits, repos (commits humains seulement)
  let unlinked = 0;                  // commits dont l'auteur n'est pas relié à un compte GitHub : comptés, jamais nommés
  const repoHuman = {};
  let autoTotal = 0, ciTotal = 0, namedTotal = 0;
  const typeTotals = {};

  for (const repo of activity) {
    // un commit est « automatique » s'il vient d'un bot, contient [skip ci], ou si son message se répète ≥ 5 fois
    const freq = new Map();
    for (const c of repo.commits) {
      if (isNoise(c.message.split('\n')[0])) continue;
      const n = normSubject(c.message); freq.set(n, (freq.get(n) || 0) + 1);
    }
    const isAuto = c => /\[bot\]$/i.test(c.author) || /\[(skip ci|ci skip)\]/i.test(c.message) || freq.get(normSubject(c.message)) >= 5;

    const byDay = {};
    for (const c of repo.commits) {
      if (isNoise(c.message.split('\n')[0])) continue;
      const k = dayKey(c.date);
      if (!perDay[k]) continue;
      const slot = (byDay[k] ||= { human: [], auto: [] });
      if (isAuto(c)) slot.auto.push(c); else {
        slot.human.push(c); contributors.add(c.author); perDay[k].authors.push(c.author);
        if (c.isLogin) { const e = people.get(c.author) || { login: c.author, commits: 0, repos: new Set() }; e.commits++; e.repos.add(repo.name); people.set(c.author, e); }
        else unlinked++;
      }
    }
    for (const [k, { human, auto }] of Object.entries(byDay)) {
      const items = summarizeRepoDay(human);
      if (auto.length) items.push({ type: 'automated', label: 'automated updates', count: auto.length,
        text: `Automated updates (${plural(auto.length, 'commit')}), e.g. ${cleanSubject(auto[0].message)}` });
      const branches = [...new Set([...human, ...auto].flatMap(c => c.branches || []))];
      perDay[k].repos.push({ name: repo.name, domain: domainOf(repo.name, domains), url: repo.url, commits: human.length + auto.length,
        human: human.length, automated: auto.length, branches, items });
      repoHuman[repo.name] = (repoHuman[repo.name] || 0) + human.length;
      autoTotal += auto.length;
      for (const it of items) if (it.type !== 'automated') typeTotals[it.type] = (typeTotals[it.type] || 0) + it.count;
    }
    for (const r of repo.releases) {
      const k = dayKey(r.date);
      if (!perDay[k]) continue;
      if (isBuildRelease(r)) { perDay[k].ciBuilds[repo.name] = (perDay[k].ciBuilds[repo.name] || 0) + 1; ciTotal++; }
      else { perDay[k].releases.push({ repo: repo.name, ...r }); namedTotal++; }
    }
  }

  const daysOut = keys.map(k => {
    const d = perDay[k];
    d.repos.sort((a, b) => b.human - a.human || b.automated - a.automated);
    const human = d.repos.reduce((s, r) => s + r.human, 0);
    const auto = d.repos.reduce((s, r) => s + r.automated, 0);
    d.contributors = new Set(d.authors).size;
    delete d.authors;
    const humanRepos = d.repos.filter(r => r.human > 0);
    const autoRepos = d.repos.filter(r => r.automated > 0);
    const builds = Object.entries(d.ciBuilds);
    const buildCount = builds.reduce((s, [, n]) => s + n, 0);
    const bits = [];
    // regroupement par domaine
    const byDom = new Map();
    for (const r of d.repos) {
      const g = byDom.get(r.domain) || { name: r.domain, commits: 0, automated: 0, repos: [], labels: [] };
      g.commits += r.human; g.automated += r.automated;
      g.repos.push({ name: r.name, commits: r.human, automated: r.automated });
      for (const it of r.items) if (it.type !== 'automated' && !g.labels.includes(it.label)) g.labels.push(it.label);
      byDom.set(r.domain, g);
    }
    d.domains = [...byDom.values()].sort((a, b) => b.commits - a.commits || b.automated - a.automated);
    const humanDoms = d.domains.filter(g => g.commits > 0);
    if (human) bits.push(`${plural(human, 'commit')} across ${plural(humanRepos.length, 'repo')} in ${plural(humanDoms.length, 'domain')}: ` +
      humanDoms.slice(0, 3).map(g => `${g.name} (${g.labels.slice(0, 2).join(', ')})`).join(', ') +
      (humanDoms.length > 3 ? ` +${humanDoms.length - 3} more` : '') + '.');
    if (auto) bits.push(`${plural(auto, 'automated commit')} (${autoRepos.map(r => r.name).join(', ')}).`);
    if (d.releases.length) bits.push(`Released ${d.releases.slice(0, 4).map(r => `${r.repo} ${r.tag}`).join(', ')}` +
      `${d.releases.length > 4 ? ` +${d.releases.length - 4} more` : ''}.`);
    if (buildCount) bits.push(`${plural(buildCount, 'CI build')} published (${builds.map(([r, n]) => `${r} ×${n}`).join(', ')}).`);
    d.headline = bits.length ? bits.join(' ') : 'A quiet day with no new code activity on GitHub.';
    d.commits = human; d.automated = auto;
    return d;
  });

  const topRepos = Object.entries(repoHuman).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const humanTotal = topRepos.reduce((s, [, n]) => s + n, 0);
  const week = {
    from: keys[keys.length - 1], to: keys[0],
    commits: humanTotal, automated: autoTotal, repos: topRepos.length, contributors: contributors.size,
    contributorList: [...people.values()].map(x => ({ login: x.login, commits: x.commits, repos: [...x.repos].sort() }))
      .sort((a, b) => b.commits - a.commits || a.login.localeCompare(b.login)).slice(0, 30),
    unlinkedCommits: unlinked,
    releases: namedTotal, ciBuilds: ciTotal,
    topRepos: topRepos.slice(0, 5).map(([name, commits]) => ({ name, commits })),
    domains: (() => {
      const wk = new Map();
      for (const d of daysOut) for (const r of d.repos) {                  // jours du plus récent au plus ancien
        const g = wk.get(r.domain) || { name: r.domain, commits: 0, automated: 0, repos: new Map(), highlights: [] };
        g.commits += r.human; g.automated += r.automated;
        const rr = g.repos.get(r.name) || { name: r.name, commits: 0, automated: 0 }; rr.commits += r.human; rr.automated += r.automated; g.repos.set(r.name, rr);
        for (const it of r.items) if (it.type !== 'automated' && g.highlights.length < 4) {
          const t = cut(`${r.name}: ${it.text}`, 170); if (!g.highlights.includes(t)) g.highlights.push(t);
        }
        wk.set(r.domain, g);
      }
      return [...wk.values()].map(g => ({ ...g, repos: [...g.repos.values()].sort((a, b) => b.commits - a.commits) }))
        .sort((a, b) => b.commits - a.commits || b.automated - a.automated);
    })(),
    byType: typeTotals,
    headline: (humanTotal
      ? `${plural(humanTotal, 'commit')} by ${plural(contributors.size, 'contributor')} across ${plural(topRepos.length, 'repo')}. ` +
        `Most active: ${topRepos.slice(0, 3).map(([n, c]) => `${n} (${c})`).join(', ')}.`
      : 'No manual commits this week.') +
      (autoTotal ? ` Plus ${plural(autoTotal, 'automated commit')}.` : '') +
      (namedTotal ? ` ${plural(namedTotal, 'release')} published.` : '') +
      (ciTotal ? ` ${plural(ciTotal, 'CI build')} published.` : ''),
  };
  return { generatedAt: now.toISOString(), org: ORG, timezone: TZ, week, days: daysOut };
}

/*
 * Trois fenêtres indépendantes :
 * - daily : fenêtre glissante DAYS, conservée pour les jours et le RSS ;
 * - week : semaine calendaire actuelle, du lundi à aujourd'hui ;
 * - archiveWeek : dernière semaine calendaire terminée.
 */
export function buildDigest(activity, now = new Date(), days = DAYS, domains = DEFAULT_DOMAINS) {
  const today = dayKey(now);
  const thisMonday = mondayKey(today);
  const thisSunday = addDayKey(thisMonday, 6);
  const previousMonday = addDayKey(thisMonday, -7);
  const previousSunday = addDayKey(thisMonday, -1);

  const dailyKeys = Array.from(
    { length: days },
    (_, i) => addDayKey(today, -i)
  );
  const currentWeekKeys = keysBetweenDescending(thisMonday, today);
  const previousWeekKeys = keysBetweenDescending(previousMonday, previousSunday);

  const daily = buildDigestRange(activity, now, days, domains, dailyKeys);
  const current = buildDigestRange(activity, now, currentWeekKeys.length, domains, currentWeekKeys);
  const previous = buildDigestRange(
    activity,
    new Date(`${previousSunday}T12:00:00Z`),
    7,
    domains,
    previousWeekKeys
  );

  const week = {
    ...current.week,
    from: thisMonday,
    to: thisSunday,
    dataThrough: today,
    complete: false
  };

  const archiveWeek = {
    ...previous.week,
    from: previousMonday,
    to: previousSunday,
    dataThrough: previousSunday,
    complete: true,
    repoNames: [...new Set(previous.days.flatMap(d => d.repos.map(r => r.name)))].sort(),
    releaseItems: previous.days.flatMap(d => d.releases)
  };

  return {
    ...daily,
    week,
    archiveWeek
  };
}

/* ---------------- IA gratuite optionnelle (GitHub Models) ---------------- */
const LLM_BAD = /whisper|tts|guard|embed|moderation|orpheus|playai|compound|safeguard|vision|ocr/i;
const LLM_PREFS = [/gpt-oss-120b/, /llama-3\.3-70b/, /70b/, /gpt-oss-20b/, /llama.*(instant|8b)/, /qwen/, /./];
function pickModel(ids) {
  const ok = ids.filter(i => !LLM_BAD.test(i));
  for (const re of LLM_PREFS) { const f = ok.find(i => re.test(i)); if (f) return f; }
  return null;
}

export async function polishWithLLM(digest) {
  // charge utile compacte (les niveaux gratuits limitent la taille d'entrée)
  const payload = {
    week: { from: digest.week.from, to: digest.week.to, commits: digest.week.commits, automated: digest.week.automated, repos: digest.week.repos,
      contributors: digest.week.contributors, releases: digest.week.releases, ciBuilds: digest.week.ciBuilds,
      domains: digest.week.domains.map(g => ({ name: g.name, commits: g.commits, repos: g.repos.map(r => r.name), changes: g.highlights.slice(0, 3) })) },
    archiveWeek: digest.archiveWeek ? {
      from: digest.archiveWeek.from, to: digest.archiveWeek.to,
      commits: digest.archiveWeek.commits, automated: digest.archiveWeek.automated,
      repos: digest.archiveWeek.repos, contributors: digest.archiveWeek.contributors,
      releases: digest.archiveWeek.releases, ciBuilds: digest.archiveWeek.ciBuilds,
      domains: digest.archiveWeek.domains.map(g => ({
        name: g.name, commits: g.commits,
        repos: g.repos.map(r => r.name),
        changes: g.highlights.slice(0, 3)
      }))
    } : null,
    days: digest.days.filter(d => d.repos.length || d.releases.length || Object.keys(d.ciBuilds).length).map(d => ({
      date: d.date,
      repos: d.repos.slice(0, 4).map(r => ({ repo: r.name, domain: r.domain, manual: r.human, automated: r.automated,
        changes: r.items.filter(i => i.type !== 'automated').slice(0, 4).map(i => i.text.slice(0, 110)) })),
      releases: d.releases.slice(0, 5).map(r => `${r.repo} ${r.tag}`),
      ciBuilds: Object.values(d.ciBuilds).reduce((a, b) => a + b, 0) })) };

  // Fournisseur configurable : GitHub Models par défaut, ou toute API compatible OpenAI (LLM_URL + LLM_KEY + LLM_MODEL)
  const url = process.env.LLM_URL || 'https://models.github.ai/inference/chat/completions';
  const key = process.env.LLM_KEY || TOKEN;
  const isGitHub = url.includes('models.github.ai');
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'gnus-digest', Authorization: `Bearer ${key}`,
    ...(isGitHub ? { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } : {}) };
  const messages = [
    { role: 'system', content: 'You write a short GitHub digest, always in English, for non-developers. ' +
      'For each day write 1-2 plain sentences describing what changed (no jargon, no commit hashes, no run IDs). ' +
      'Never attribute work to teams, groups or people: do not write \"the SDK team\", \"the dashboards team\" or \"the other area\"; ' +
      'name the topic instead (for example \"The SDK gained a payout address feature\" or use the passive voice). ' +
      'The domain called \"Other\" is a miscellaneous bucket: just describe its changes without calling it an area or a team. ' +
      'Never guess what an acronym or internal name means (for example GQHSM or GCS): copy it exactly as written and do not explain it, ' +
      'and do not call a component \"AI\" unless the data says so. ' +
      'Ignore automated commits and CI builds unless nothing else happened (then mention them in a few words). ' +
      'Write a separate 3-sentence summary for the current week and, when archiveWeek is present, a separate 3-sentence summary for that completed previous week. ' +
      'Base the archiveWeek summary primarily on archiveWeek.domains[].changes, naming concrete projects and changes where possible. ' +
      'Do not use current-week or daily data to describe archiveWeek. ' +
      'Never confuse the two date ranges and never invent facts that are not in the data. ' +
      'Answer in plain text only, no markdown, no JSON, exactly one line per item: first a line "WEEK: <current week summary>", ' +
      'then, if archiveWeek is present, a line "ARCHIVE_WEEK: <completed previous week summary>", ' +
      'then one line "YYYY-MM-DD: <summary>" for each day present in the data. ' +
      'Finally, for each entry of week.domains write one line "DOMAIN <domain name>: <one or two plain sentences on what changed in that domain this week, without mentioning teams>".' },
    { role: 'user', content: JSON.stringify(payload) }];
  const call = model => fetch(url, { method: 'POST', headers, body: JSON.stringify({ model, temperature: 0.2, messages }) });

  let model = process.env.LLM_MODEL || 'openai/gpt-4.1-mini';
  let res = await call(model);
  let raw = await res.text();

  // modèle inconnu ou inaccessible : on interroge la liste des modèles du fournisseur et on en choisit un
  if (res.status === 404 || (res.status === 400 && /model/i.test(raw))) {
    const mr = await fetch(url.replace(/\/chat\/completions.*$/, '') + '/models', { headers });
    const ids = ((await mr.json().catch(() => ({}))).data || []).map(m => m.id);
    const alt = pickModel(ids.filter(i => i !== model));
    if (!alt) throw new Error(`model "${model}" unavailable; models seen: ${ids.slice(0, 15).join(', ') || 'none'}`);
    console.log(`Model "${model}" unavailable, trying "${alt}"`);
    model = alt;
    res = await call(model);
    raw = await res.text();
  }
  digest.aiModel = model;
  if (!res.ok) throw new Error(`LLM ${res.status} (model ${model}): ${raw.slice(0, 200)}`);
  let body;
  try { body = JSON.parse(raw); }
  catch { throw new Error(`LLM HTTP ${res.status} from ${res.url} (type=${res.headers.get('content-type')}), not JSON: ${JSON.stringify(raw.slice(0, 120))}`); }
  const txt = body.choices?.[0]?.message?.content || '';
  let gotWeek = false, gotArchiveWeek = false, gotDays = 0;
  for (const line of txt.split('\n')) {
    const dm = line.replace(/^[\s\-*•]+/, '').replace(/\*\*/g, '').match(/^DOMAIN\s+(.+?)\s*:\s*(.+)$/i);
    if (dm) { const g = digest.week.domains.find(x => x.name.toLowerCase() === dm[1].trim().toLowerCase()); if (g) g.summary = dm[2].trim(); continue; }
    const m = line.replace(/^[\s\-*•]+/, '').replace(/\*\*/g, '').match(/^(WEEK|ARCHIVE_WEEK|\d{4}-\d{2}-\d{2})\s*:\s*(.+)$/i);
    if (!m) continue;
    if (m[1].toUpperCase() === 'WEEK') { digest.week.summary = m[2].trim(); gotWeek = true; }
    else if (m[1].toUpperCase() === 'ARCHIVE_WEEK') {
      if (digest.archiveWeek) { digest.archiveWeek.summary = m[2].trim(); gotArchiveWeek = true; }
    }
    else { const d = digest.days.find(x => x.date === m[1]); if (d) { d.summary = m[2].trim(); gotDays++; } }
  }
  if (!gotWeek && !gotDays) throw new Error('unexpected model reply: ' + JSON.stringify(txt.slice(0, 120)));
  if (digest.archiveWeek && !gotArchiveWeek) {
    console.warn('LLM warning: ARCHIVE_WEEK summary missing; preserving the previous archive summary or using the rule-based fallback.');
  }
  return digest;
}

/* ---------------- Issues & Pull Requests ---------------- */
const IP_QUERY = `query($q:String!,$after:String){ search(query:$q,type:ISSUE,first:100,after:$after){ pageInfo{hasNextPage endCursor} nodes{ __typename
  ... on Issue{ title url number createdAt closedAt repository{name} author{login} }
  ... on PullRequest{ title url number isDraft createdAt closedAt mergedAt repository{name} author{login} } } } }`;
const COUNT_QUERY = `query($a:String!,$b:String!,$c:String!,$d:String!){ prs:search(query:$a,type:ISSUE,first:1){issueCount} issues:search(query:$b,type:ISSUE,first:1){issueCount} closed:search(query:$c,type:ISSUE,first:1){issueCount} merged:search(query:$d,type:ISSUE,first:1){issueCount} }`;

export function summarizeIssuesPrs(nodes, since) {
  const items = [];
  const c = { prsOpened: 0, prsMerged: 0, prsClosed: 0, issuesOpened: 0, issuesClosed: 0 };
  for (const n of nodes) {
    if (!n || !n.title) continue;
    const pr = n.__typename === 'PullRequest';
    const created = new Date(n.createdAt) >= since;
    const merged = pr && n.mergedAt && new Date(n.mergedAt) >= since;
    const closed = !merged && n.closedAt && new Date(n.closedAt) >= since;
    // compteurs indépendants : une PR ouverte ET fusionnée dans la semaine compte dans « opened » et dans « merged »
    if (created) c[pr ? 'prsOpened' : 'issuesOpened']++;
    if (merged) c.prsMerged++;
    if (closed) c[pr ? 'prsClosed' : 'issuesClosed']++;
    // liste : un seul événement par élément, le plus récent
    const event = merged ? 'merged' : closed ? 'closed' : created ? 'opened' : null;
    if (!event) continue;                                   // simple mise à jour : ignorée
    const date = merged ? n.mergedAt : closed ? n.closedAt : n.createdAt;
    items.push({ type: pr ? 'pr' : 'issue', event, repo: n.repository.name, number: n.number, title: n.title.slice(0, 140),
      url: n.url, author: n.author?.login || 'ghost', draft: !!n.isDraft, date });
  }
  items.sort((a, b) => new Date(b.date) - new Date(a.date));
  return { ...c, items: items.slice(0, 40) };
}

async function fetchIssuesPrs(since) {
  const day = since.toISOString().slice(0, 10);
  const q = `org:${ORG} is:public updated:>=${day} sort:updated-desc`;
  let nodes = [], after = null;
  for (let page = 0; page < 3; page++) {                       // jusqu'à 300 éléments modifiés dans la fenêtre
    const d = await ghql(IP_QUERY, { q, after });
    nodes = nodes.concat(d.search.nodes);
    if (!d.search.pageInfo.hasNextPage) break;
    after = d.search.pageInfo.endCursor;
  }
  const out = summarizeIssuesPrs(nodes, since);
  const base = `org:${ORG} is:public`;
  const c = await ghql(COUNT_QUERY, { a: `${base} is:pr is:open`, b: `${base} is:issue is:open`, c: `${base} is:issue is:closed`, d: `${base} is:pr is:merged` });
  out.openPrs = c.prs.issueCount; out.openIssues = c.issues.issueCount;
  out.closedIssuesTotal = c.closed.issueCount; out.mergedPrsTotal = c.merged.issueCount;
  return out;
}

/* ---------------- Docs : mainnet readiness (release-status, public-roadmap) ---------------- */
// Les pages de docs.gnus.ai sont générées depuis le repo GeniusVentures/gitbook (about-gnus.ai/release-status.md, public-roadmap.md) :
// on lit le Markdown source (les icônes ✅ 🔄 ⬜ y sont intactes) plutôt que le HTML rendu.
const DOCS_REPO  = process.env.DOCS_REPO || 'GeniusVentures/gitbook';
const DOC_PAGES  = (process.env.DOC_PAGES || 'release-status,public-roadmap').split(',').map(x => x.trim()).filter(Boolean);
const DOCS_BASE  = process.env.DOCS_BASE || 'https://docs.gnus.ai/about-gnus.ai/';
const STALE_DAYS = Number(process.env.STALE_DAYS || 60);   // au-delà, la page signale une information possiblement périmée

// Objectifs trimestriels cités dans la doc (« Q2 2026 »), analysés LIGNE PAR LIGNE.
// - une étape déjà terminée ([x], ✅) est de l'historique : ignorée ;
// - une étape non terminée ([ ], ⬜, 🔄) dont le trimestre est passé est signalée ;
// - une phrase libre n'est retenue que si elle parle d'objectif / lancement / date.
const quarterEnd = l => { const m = l.match(/Q([1-4]) (\d{4})/); return new Date(Date.UTC(+m[2], +m[1] * 3, 0)); };
export function findTargets(md, now = new Date()) {
  const out = new Map();
  for (const raw of md.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line || /^[-|: ]+$/.test(line)) continue;
    const body = line.replace(/^([-*+]|\d+[.)])\s+/, '');
    const st = detectStatus(body) || detectStatus(body.replace(/^\*\*/, ''));
    if (st && st.status === 'done') continue;
    const text = mdClean(st ? st.rest : body);
    const labels = [...new Set([...text.matchAll(/\bQ([1-4])\s*(20\d{2})\b/g)].map(m => `Q${m[1]} ${m[2]}`))];
    if (!labels.length) continue;
    if (!st && !/target|deadline|planned|expected|original|launch|date|announced/i.test(text)) continue;
    const key = text.toLowerCase();
    if (out.has(key)) continue;                                  // même phrase déjà vue
    out.set(key, { label: labels[0], labels, passed: labels.some(l => quarterEnd(l) < now), fromStatus: !!st, line: cut(text, 900) });
  }
  return [...out.values()];
}

const STATUS_RULES = [
  ['done',     /^(✅|☑️?|✔️?|\[x\]|:white_check_mark:|:heavy_check_mark:)\s*/i],
  ['progress', /^(🔄|🚧|⏳|🟡|:construction:|:arrows_counterclockwise:|:hourglass(_flowing_sand)?:)\s*/i],
  ['todo',     /^(⬜|☐|🔲|\[ \]|:white_large_square:|:black_square_button:)\s*/i],
];
const mdClean = t => t.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/[*_`]+/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

// coupe proprement (fin de phrase ou de mot) et n'ajoute « … » que si le texte est réellement raccourci
export function cut(t, n) {
  if (t.length <= n) return t;
  const head = t.slice(0, n);
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
  if (end > n * 0.6) return head.slice(0, end + 1);
  return head.slice(0, head.lastIndexOf(' ')).trimEnd() + '…';
}

export function detectStatus(text) {
  const t = text.trim();
  for (const [status, re] of STATUS_RULES) { const m = t.match(re); if (m) return { status, rest: t.slice(m[0].length) }; }
  return null;
}
function splitLabel(rest) {
  const clean = mdClean(rest).replace(/^\d+[.)]\s*/, '');
  const [label, target] = clean.split(/\s+(?:→|->|=>)\s+/);
  return { label: label.trim().slice(0, 140), target: target ? target.trim().slice(0, 80) : '' };
}

// « Complete », « Not launched », « Launch preparation in progress »… -> done / progress / todo / other
export function classifyStatusText(t) {
  if (/not (yet )?(launched|started|available|public|live)|planned|pending|tbd|upcoming|to do|\bearly\b/i.test(t)) return 'todo';
  if (/in progress|preparation|underway|working|partial|ongoing|in development|\bwip\b/i.test(t)) return 'progress';
  if (/complete|done|launched|\blive\b|deployed|available|ready|finished|shipped/i.test(t)) return 'done';
  return 'other';
}
const isSeparatorRow = l => /^\|?[\s:|-]+\|?$/.test(l) && l.includes('-');
const splitRow = l => l.replace(/^\||\|$/g, '').split('|').map(c => c.trim());

export function parseReadiness(md) {
  const sections = [];
  let cur = { heading: '', level: 0, text: [], items: [], tableItems: [] };
  let tbl = null;
  const closeTable = () => {
    if (!tbl) return;
    const statusCol = tbl.header.findIndex(h => /status|state|phase status/i.test(h));
    const iconRows = [];
    for (const cells of tbl.rows) {
      const idx = cells.findIndex(c => detectStatus(c));
      if (idx >= 0) {                                                      // tableau à icônes ✅ 🔄 ⬜
        const st = detectStatus(cells[idx]);
        const others = [st.rest, ...cells.filter((_, i) => i !== idx)].filter(Boolean).join(' — ');
        iconRows.push({ status: st.status, ...splitLabel(others) });
      }
    }
    if (iconRows.length) cur.items.push(...iconRows);
    else if (statusCol >= 0) {                                             // tableau « Area | Status | Meaning »
      for (const cells of tbl.rows) {
        const statusText = mdClean(cells[statusCol] || '');
        const label = mdClean(cells[statusCol === 0 ? 1 : 0] || '');
        const detail = cut(mdClean(cells.filter((_, i) => i !== statusCol && i !== (statusCol === 0 ? 1 : 0)).join(' ')), 900);
        if (label && statusText) cur.tableItems.push({ label: label.slice(0, 140), statusText: statusText.slice(0, 100), status: classifyStatusText(statusText), detail });
      }
    }
    tbl = null;
  };
  const push = () => { closeTable(); if (cur.heading || cur.text.length || cur.items.length || cur.tableItems.length) sections.push(cur); };

  for (const raw of md.replace(/\r/g, '').split('\n')) {
    const h = raw.match(/^(#{1,6})\s+(.*)$/);
    if (h) { push(); cur = { heading: mdClean(h[2]), level: h[1].length, text: [], items: [], tableItems: [] }; continue; }
    const line = raw.trim();
    if (!line) { closeTable(); continue; }
    if (line.startsWith('|')) {
      const cells = splitRow(line);
      if (!tbl) tbl = { header: cells.map(mdClean), rows: [], sep: false };
      else if (!tbl.sep && isSeparatorRow(line)) tbl.sep = true;
      else if (tbl.sep) tbl.rows.push(cells);
      continue;
    }
    closeTable();
    if (/^(---|```)/.test(line)) continue;
    const body = line.replace(/^([-*+]|\d+[.)])\s+/, '');
    const st = detectStatus(body) || detectStatus(body.replace(/^\*\*/, ''));
    if (st) cur.items.push({ status: st.status, ...splitLabel(st.rest) });
    else { const t = mdClean(body); if (t) cur.text.push(cut(t, 700)); }
  }
  push();

  const all = sections.flatMap(x => x.text).join(' ');
  const statusDate = (all.match(/Status date:?\s*([A-Za-z]+ \d{1,2}, \d{4})/i) || [])[1] || '';

  const tracks = [];
  for (const x of sections) {
    if (x.items.length) {
      const n = st => x.items.filter(i => i.status === st).length;
      const done = n('done'), progress = n('progress'), todo = n('todo'), total = x.items.length;
      tracks.push({ kind: 'track', name: x.heading || 'Status', summary: x.text[0] || '', done, progress, todo, total,
        percent: Math.round(100 * (done + 0.1 * progress) / total), items: x.items, note: x.text.slice(1, 3).join(' ') });
    }
    if (x.tableItems.length) tracks.push({ kind: 'table', name: x.heading || 'Status', summary: x.text[0] || '', items: x.tableItems });
  }
  const notes = sections.filter(x => !x.items.length && !x.tableItems.length && x.text.length).slice(0, 8)
    .map(x => ({ heading: x.heading, lines: x.text.slice(0, 6) }));
  return { statusDate, tracks, notes };
}

export const calendarDaysAgo = (d, now = new Date()) => Math.round((Date.parse(dayKey(now)) - Date.parse(dayKey(d))) / 86400000);

export async function fetchDocs() {
  const repo = await gh(`/repos/${DOCS_REPO}`);
  const tree = await gh(`/repos/${DOCS_REPO}/git/trees/${repo.default_branch}`, { recursive: '1' });
  const pages = [];
  for (const key of DOC_PAGES) {
    const blobs = (tree.tree || []).filter(t => t.type === 'blob' && /\.md$/i.test(t.path));
    const f = blobs.find(t => t.path.toLowerCase() === `about-gnus.ai/${key}.md`)
           || blobs.find(t => t.path.toLowerCase().includes(key));
    if (!f) {
      const hint = blobs.filter(t => /status|roadmap/i.test(t.path)).slice(0, 6).map(t => t.path).join(', ');
      pages.push({ key, error: `source file not found in ${DOCS_REPO}` + (hint ? ` (similar: ${hint})` : '')}); continue;
    }
    const r = await fetch(`https://raw.githubusercontent.com/${DOCS_REPO}/${repo.default_branch}/${f.path.split('/').map(encodeURIComponent).join('/')}`);
    if (!r.ok) { pages.push({ key, error: `raw fetch ${r.status}` }); continue; }
    const text = await r.text();
    const parsed = parseReadiness(text);
    let lastEdited = null;
    try { const cm = await gh(`/repos/${DOCS_REPO}/commits`, { path: f.path, per_page: 1 }); lastEdited = cm[0]?.commit?.committer?.date || null; } catch {}
    // écart en JOURS CALENDAIRES (date contre date), pas en heures écoulées : deux mentions du même jour donnent le même nombre
    const sd = parsed.statusDate ? new Date(parsed.statusDate + ' 12:00 UTC') : null;
    const statusAgeDays = sd && !isNaN(sd) ? calendarDaysAgo(sd) : null;
    const editedAgeDays = lastEdited ? calendarDaysAgo(new Date(lastEdited)) : null;
    pages.push({ key, url: `${DOCS_BASE}${key}/`, source: f.path, ...parsed, lastEdited, statusAgeDays, editedAgeDays,
      stale: (statusAgeDays ?? editedAgeDays ?? 0) > STALE_DAYS, targets: findTargets(text) });
  }
  return { fetchedAt: new Date().toISOString(), staleDays: STALE_DAYS, pages };
}

/* ---------------- Historique et changements ---------------- */
const HISTORY_FILE = 'public/history.json';
const HISTORY_MAX  = 180;                       // jours conservés

async function loadHistory() {
  try { const j = JSON.parse(await readFile(HISTORY_FILE, 'utf8')); return Array.isArray(j) ? j : []; }
  catch { return []; }
}

export function makeSnapshot(digest, date) {
  const w = digest.week, P = digest.prs || {};
  return {
    date, commits: w.commits, automated: w.automated, contributors: w.contributors, repos: w.repos,
    openPrs: P.openPrs ?? null, openIssues: P.openIssues ?? null, closedIssues: P.closedIssuesTotal ?? null, mergedPrs: P.mergedPrsTotal ?? null,
    readiness: digest.readiness ? digest.readiness.pages.filter(p => !p.error).map(p => ({ key: p.key,
      tracks: p.tracks.map(t => ({ name: t.name, kind: t.kind, done: t.done ?? null, total: t.total ?? null,
        items: t.items.map(i => ({ label: i.label.slice(0, 100), status: i.status, statusText: i.statusText || '' })) })) })) : null,
  };
}

// Référence de comparaison : l'instantané le plus proche d'il y a 7 jours (ou le plus ancien disponible)
export function pickBaseline(history, today, daysBack = 7) {
  const older = history.filter(h => h.date < today).sort((a, b) => a.date.localeCompare(b.date));
  if (!older.length) return null;
  const target = new Date(Date.parse(today) - daysBack * 86400000).toISOString().slice(0, 10);
  const ok = older.filter(h => h.date <= target);
  return ok.length ? ok[ok.length - 1] : older[0];
}

export function compareSnapshots(prev, cur) {
  const out = { readiness: null, metrics: [] };
  if (prev.readiness && cur.readiness) {
    const idx = snap => { const m = new Map();
      for (const p of snap.readiness) for (const t of p.tracks) for (const i of t.items) m.set(`${p.key}|${t.name}|${i.label}`, { page: p.key, section: t.name, ...i }); return m; };
    const a = idx(prev), b = idx(cur), items = [];
    const txt = i => i.statusText || i.status;
    for (const [k, v] of b) {
      const o = a.get(k);
      if (!o) items.push({ type: 'added', page: v.page, section: v.section, label: v.label, to: txt(v), toStatus: v.status });
      else if (o.status !== v.status || o.statusText !== v.statusText)
        items.push({ type: 'status', page: v.page, section: v.section, label: v.label, from: txt(o), fromStatus: o.status, to: txt(v), toStatus: v.status });
    }
    for (const [k, v] of a) if (!b.has(k)) items.push({ type: 'removed', page: v.page, section: v.section, label: v.label, from: txt(v), fromStatus: v.status });
    const pc = snap => { const m = new Map();
      for (const p of snap.readiness) for (const t of p.tracks) if (t.kind === 'track' && t.total != null) m.set(`${p.key}|${t.name}`, { name: t.name, done: t.done, total: t.total });
      return m; };
    const pa = pc(prev), pb = pc(cur), trackDeltas = [];
    for (const [k, v] of pb) { const o = pa.get(k); if (o && (o.done !== v.done || o.total !== v.total)) trackDeltas.push({ name: v.name, from: `${o.done}/${o.total}`, to: `${v.done}/${v.total}` }); }
    out.readiness = { items, trackDeltas };
  }
  for (const [key, label] of [['openIssues', 'Open issues'], ['openPrs', 'Open PRs'], ['closedIssues', 'Closed issues (total)'], ['mergedPrs', 'Merged PRs (total)']])
    if (prev[key] != null && cur[key] != null && prev[key] !== cur[key]) out.metrics.push({ key, label, from: prev[key], to: cur[key], delta: cur[key] - prev[key] });
  return out;
}

/* ---------------- Changements de la documentation ---------------- */
export function docsUrlFor(path) {
  if (!/\.md$/i.test(path)) return null;
  const base = path.replace(/\.md$/i, '');
  if (/^(readme|summary)$/i.test(base.split('/').pop())) return null;      // fichiers techniques, pas des pages
  return DOCS_ORIGIN + base.replace(/\/index$/i, '').split('/').map(encodeURIComponent).join('/') + '/';
}
// details = réponses de l'API « un commit » (avec la liste des fichiers modifiés)
export function aggregateDocsChanges(details) {
  const byPath = new Map();
  for (const d of details) {
    if (!d) continue;
    const date = d.commit?.committer?.date || d.commit?.author?.date;
    for (const f of d.files || []) {
      const url = docsUrlFor(f.filename);
      if (!url) continue;
      const e = byPath.get(f.filename) || { path: f.filename, url, edits: 0, last: null, subject: '' };
      e.edits++;
      if (!e.last || date > e.last) { e.last = date; e.subject = cleanSubject(d.commit.message); }
      byPath.set(f.filename, e);
    }
  }
  return [...byPath.values()].sort((a, b) => b.last.localeCompare(a.last)).slice(0, 20);
}
async function fetchDocsChanges(since) {
  const commits = await gh(`/repos/${DOCS_REPO}/commits`, { since: since.toISOString(), per_page: 100 });
  const pick = commits.slice(0, 40), details = [];
  for (let i = 0; i < pick.length; i += 5)
    details.push(...await Promise.all(pick.slice(i, i + 5).map(c => gh(`/repos/${DOCS_REPO}/commits/${c.sha}`).catch(() => null))));
  return { windowDays: DAYS, commits: commits.length, pages: aggregateDocsChanges(details) };
}

/* ---------------- Flux RSS ---------------- */
const xmlEsc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const niceDay = date => new Date(date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });

// Un article par journée COMPLÈTE (pas aujourd'hui) : leur contenu ne bouge plus, les lecteurs RSS n'affichent pas de doublons.
export function buildFeed(digest, site = SITE_URL) {
  const items = digest.days.slice(1)
    .filter(d => d.commits || d.automated || (d.releases || []).length)
    .map(d => {
      const repos = (d.repos || []).map(r => r.name);
      const text = (d.summary || d.headline) + (repos.length ? ` Repositories: ${repos.join(', ')}.` : '');
      return `    <item>
      <title>${xmlEsc('GNUS digest — ' + niceDay(d.date))}</title>
      <link>${xmlEsc(site + '/')}</link>
      <guid isPermaLink="false">gnus-digest-${xmlEsc(d.date)}</guid>
      <pubDate>${new Date(d.date + 'T23:59:00Z').toUTCString()}</pubDate>
      <description>${xmlEsc(text)}</description>
    </item>`;
    }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>GNUS digest</title>
    <link>${xmlEsc(site + '/')}</link>
    <description>Daily digest of the ${xmlEsc(digest.org)} GitHub activity, written from public commit messages.</description>
    <language>en</language>
    <lastBuildDate>${new Date(digest.generatedAt).toUTCString()}</lastBuildDate>
    <atom:link href="${xmlEsc(site + '/feed.xml')}" rel="self" type="application/rss+xml"/>
${items}
  </channel>
</rss>
`;
}

/* ---------------- Telegram ---------------- */
// Message du matin : résumé de HIER (dernière journée complète). Renvoie null les jours sans rien à dire.
export function buildTelegramText(digest, now = new Date(), site = SITE_URL, postQuiet = process.env.TELEGRAM_POST_QUIET === '1') {
  const y = digest.days[1];
  if (!y) return null;

  const quiet = !y.commits && !y.automated && !(y.releases || []).length;
  const docsRecent = (digest.docsChanges?.pages || []).filter(p => Date.parse(p.last) >= now.getTime() - 2 * 86400000);
  if (quiet && !docsRecent.length && !postQuiet) return null;

  const totalRepos = (y.repos || []).length;
  if (!Number.isInteger(y.contributors) || y.contributors < 0) {
    throw new Error(`Missing or invalid daily contributor count for ${y.date}; refusing to build an inaccurate Telegram digest`);
  }
  const totalContributors = y.contributors;
  const activityCounts = [];
  if (y.commits) activityCounts.push(plural(y.commits, 'commit'));
  if (y.automated) activityCounts.push(plural(y.automated, 'automated commit'));
  if (!activityCounts.length) activityCounts.push('0 commits');

  const activeDomains = [...(y.domains || [])]
    .filter(g => g.commits || g.automated)
    .sort((a, b) => (b.commits + b.automated) - (a.commits + a.automated));

  const lines = [
    `📊 GNUS digest — ${niceDay(y.date)}`,
    '',
    'Daily activity',
    '',
    y.summary || y.headline,
    '',
    `${activityCounts.join(' · ')} · ${plural(totalRepos, 'repo')} · ${plural(totalContributors, 'contributor')}` +
      (activeDomains[0] ? ` (mostly ${activeDomains[0].name})` : ''),
  ];

  const mainnet = [];
  for (const pg of digest.readiness?.pages || []) {
    for (const t of pg.tracks || []) {
      if (t.kind !== 'table') continue;
      for (const it of t.items || []) {
        if (/mainnet/i.test(it.label)) mainnet.push(it);
      }
    }
  }

  if (mainnet.length) {
    lines.push('', 'Mainnet status', '');
    for (const it of mainnet.slice(0, 4)) {
      const marker = it.status === 'done' ? '🟢'
        : it.status === 'todo' ? '🔴'
        : it.status === 'progress' ? '🔵' : '⚪';
      lines.push(`${marker} ${it.label} — ${it.statusText}`);
      if (it.detail) lines.push(`   ${cut(it.detail, 300)}`);
      lines.push('');
    }
    while (lines.at(-1) === '') lines.pop();
  }

  if (docsRecent.length) {
    lines.push('', 'Documentation updates', '',
      docsRecent.slice(0, 4).map(p =>
        `• ${p.path.split('/').pop().replace(/\.md$/i, '').replace(/[-_]/g, ' ')}`
      ).join('\n'));
  }

  lines.push('', `🌐 ${site}/`);
  return lines.join('\n').slice(0, 3900);
}
export async function postTelegram(token, chat, text) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: false }),
      });
    } catch (error) {
      // Une réponse réseau perdue peut malgré tout correspondre à un message reçu.
      const reason = error?.name || 'NetworkError';
      if (attempt === maxAttempts) {
        throw new Error(`Telegram network failure after ${attempt} attempts (${reason})`);
      }
      const delay = 1000 * attempt;
      console.warn(`Telegram network failure (${reason}); retry ${attempt + 1}/${maxAttempts} in ${delay}ms`);
      await new Promise(resolve => setTimeout(resolve, delay));
      continue;
    }

    const j = await res.json().catch(() => null);
    if (res.ok && j?.ok) return;

    const description = j?.description || 'invalid or empty Telegram response';
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt === maxAttempts) {
      throw new Error(`Telegram ${res.status}: ${description}`);
    }

    let retryDelayMs = null;

    // Telegram fournit retry_after en secondes ; zéro est une valeur valide.
    const telegramRetryAfter = j?.parameters?.retry_after;
    if (telegramRetryAfter !== undefined && telegramRetryAfter !== null
        && String(telegramRetryAfter).trim() !== '') {
      const seconds = Number(telegramRetryAfter);
      if (Number.isFinite(seconds) && seconds >= 0) {
        retryDelayMs = seconds * 1000;
      }
    }

    // Repli sur l'en-tête HTTP Retry-After : secondes ou date HTTP.
    if (retryDelayMs === null) {
      const header = res.headers.get('retry-after');
      if (header !== null && header.trim() !== '') {
        const seconds = Number(header);
        if (Number.isFinite(seconds) && seconds >= 0) {
          retryDelayMs = seconds * 1000;
        } else {
          const date = Date.parse(header);
          if (Number.isFinite(date)) {
            retryDelayMs = Math.max(0, date - Date.now());
          }
        }
      }
    }

    const delay = retryDelayMs ?? 1000 * attempt;

    console.warn(`Telegram HTTP ${res.status}: ${description}; retry ${attempt + 1}/${maxAttempts} in ${delay}ms`);
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}

/* ---------------- Jalons GitHub, liquidité, archive ---------------- */
const LIQ_FILE = 'public/liquidity-history.json', ARCHIVE_FILE = 'public/archive.json';
async function loadJson(path, fallback) { try { const j = JSON.parse(await readFile(path, 'utf8')); return Array.isArray(fallback) && !Array.isArray(j) ? fallback : j; } catch { return fallback; } }

const MS_QUERY = `query($org:String!,$after:String){ organization(login:$org){ repositories(first:50,after:$after,privacy:PUBLIC,orderBy:{field:PUSHED_AT,direction:DESC}){
  pageInfo{hasNextPage endCursor}
  nodes{ name isArchived milestones(first:10,states:OPEN,orderBy:{field:DUE_DATE,direction:ASC}){ nodes{ title url dueOn progressPercentage open:issues(states:OPEN){totalCount} closed:issues(states:CLOSED){totalCount} } } } } } }`;
export async function fetchMilestones() {
  let nodes = [], after = null;
  for (let page = 0; page < 4; page++) {                                   // jusqu'à 200 repos
    const d = await ghql(MS_QUERY, { org: ORG, after });
    const r = d.organization.repositories;
    nodes = nodes.concat(r.nodes);
    if (!r.pageInfo.hasNextPage) break;
    after = r.pageInfo.endCursor;
  }
  return summarizeMilestones(nodes);
}

// Liquidité : même code que la page liquidity.html (public/pool-core.js).
// ethers vient du fichier scripts/ethers.umd.min.js téléchargé par le workflow (1 seconde), sinon du paquet npm s'il est installé.
async function loadEthers() {
  const req = createRequire(import.meta.url);
  const attempts = [() => req('./ethers.umd.min.js'), () => import('ethers')];
  for (const attempt of attempts) {
    try { const m = await attempt(); const e = m.ethers ?? m.default?.ethers ?? m.default ?? m; if (e?.utils) return e; } catch {}
  }
  throw new Error('ethers not available (the workflow downloads scripts/ethers.umd.min.js)');
}
async function liquiditySnapshot(now) {
  const t0 = Date.now();
  const ethers = await loadEthers();
  const core = createRequire(import.meta.url)('../public/pool-core.js');
  core.init(ethers);
  const snap = await fetchLiquiditySnapshot(core, dayKey(now));
  console.log(`Liquidity read in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return snap;
}

/* ---------------- PR en attente, santé de la CI, nouveaux contributeurs ---------------- */
const STALE_PR_QUERY = `query($q:String!){ search(query:$q,type:ISSUE,first:10){ issueCount nodes{ ... on PullRequest{ title url number isDraft updatedAt repository{name} author{login} } } } }`;
export function summarizeStalePrs(nodes, count, now, days = 14) {
  return { days, count, items: nodes.filter(n => n && n.title).map(n => ({
    repo: n.repository.name, number: n.number, title: n.title.slice(0, 140), url: n.url, author: n.author?.login || 'ghost',
    draft: !!n.isDraft, updated: n.updatedAt, idleDays: Math.floor((now.getTime() - new Date(n.updatedAt).getTime()) / 86400000) })) };
}
async function fetchStalePrs(now, days = 14) {
  const cutoff = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
  const d = await ghql(STALE_PR_QUERY, { q: `org:${ORG} is:public is:pr is:open updated:<${cutoff} sort:updated-asc` });
  return summarizeStalePrs(d.search.nodes, d.search.issueCount, now, days);
}

// runsByRepo : { repo: [ { conclusion, name } ] } ; les exécutions annulées ou ignorées ne comptent ni comme réussite ni comme échec
export function summarizeCi(runsByRepo) {
  const rows = [];
  for (const [name, runs] of Object.entries(runsByRepo)) {
    let success = 0, failure = 0; const failingByWorkflow = {};
    for (const r of runs) {
      if (r.conclusion === 'success') success++;
      else if (r.conclusion === 'failure' || r.conclusion === 'timed_out') { failure++; failingByWorkflow[r.name] = (failingByWorkflow[r.name] || 0) + 1; }
    }
    const total = success + failure;
    if (!total) continue;
    const top = Object.entries(failingByWorkflow).sort((a, b) => b[1] - a[1])[0];
    rows.push({ name, total, success, failure, rate: Math.round(100 * success / total), topFailing: top ? top[0] : null });
  }
  rows.sort((a, b) => b.failure - a.failure || a.name.localeCompare(b.name));
  const total = rows.reduce((s, r) => s + r.total, 0), success = rows.reduce((s, r) => s + r.success, 0);
  return { total, success, failure: total - success, rate: total ? Math.round(100 * success / total) : null, repos: rows };
}
async function fetchCiHealth(repoNames, since) {
  const runsByRepo = {};
  for (let i = 0; i < repoNames.length; i += 5)
    await Promise.all(repoNames.slice(i, i + 5).map(async name => {
      const d = await gh(`/repos/${ORG}/${name}/actions/runs`, { created: `>=${since.toISOString().slice(0, 10)}`, status: 'completed', per_page: 100 }).catch(() => null);
      if (d?.workflow_runs) runsByRepo[name] = d.workflow_runs;
    }));
  return summarizeCi(runsByRepo);
}

// state = contenu précédent de contributors.json (null au tout premier lancement : personne n'est alors « nouveau »)
export function updateContributorsSeen(state, logins, today, windowDays = 7) {
  const first = !state;
  const st = { firstSeen: { ...(state?.firstSeen || {}) } };
  for (const l of logins) if (!(l in st.firstSeen)) st.firstSeen[l] = first ? '0000-00-00' : today;
  const cutoff = new Date(Date.parse(today) - windowDays * 86400000).toISOString().slice(0, 10);
  return { state: st, newcomers: logins.filter(l => st.firstSeen[l] >= cutoff) };
}

/* ---------------- main ---------------- */
async function main() {
  const now = new Date();
  let prev = null;
  try { prev = JSON.parse(await readFile('public/digest.json', 'utf8')); } catch {}      // pour ne pas poster deux fois le même jour sur Telegram
  const T0 = Date.now();
  // la lecture des pools démarre tout de suite et tourne PENDANT les appels GitHub (limite : 90 s)
  const liquidityJob = withTimeout(liquiditySnapshot(now), 90000, 'liquidity').then(v => ({ v }), e => ({ e }));
  const todayKey = dayKey(now);
  const dailyStart = addDayKey(todayKey, -(DAYS - 1));
  const previousWeekStart = addDayKey(mondayKey(todayKey), -7);
  const earliestKey = dailyStart < previousWeekStart ? dailyStart : previousWeekStart;
  // Marge de deux jours pour couvrir les frontières UTC et le fuseau local.
  const since = new Date(`${addDayKey(earliestKey, -2)}T00:00:00.000Z`);
  const activity = await fetchActivity(since);
  const domains = await loadDomains();
  let digest = buildDigest(activity, now, DAYS, domains);
  digest.builder = 'v27';
  try { digest.prs = await fetchIssuesPrs(new Date(now.getTime() - DAYS * 86400000)); }
  catch (e) { digest.prsError = String(e.message).slice(0, 200); console.warn('Issues/PR step skipped:', e.message); }
  try { digest.readiness = await fetchDocs(); }
  catch (e) { digest.readinessError = String(e.message).slice(0, 200); console.warn('Docs step skipped:', e.message); }

  try { digest.docsChanges = await fetchDocsChanges(new Date(now.getTime() - DAYS * 86400000)); }
  catch (e) { digest.docsChangesError = String(e.message).slice(0, 200); console.warn('Docs changes step skipped:', e.message); }

  try { digest.stalePrs = await fetchStalePrs(now); }
  catch (e) { digest.stalePrsError = String(e.message).slice(0, 200); console.warn('Stale PRs step skipped:', e.message); }
  try { digest.ci = await fetchCiHealth(activity.map(r => r.name), new Date(now.getTime() - DAYS * 86400000)); }
  catch (e) { digest.ciError = String(e.message).slice(0, 200); console.warn('CI health step skipped:', e.message); }
  try {                                                             // nouveaux contributeurs : mémoire dans public/contributors.json
    const res = updateContributorsSeen(await loadJson('public/contributors.json', null), digest.week.contributorList.map(x => x.login), dayKey(now));
    digest.week.newcomers = res.newcomers;
    await mkdir('public', { recursive: true });
    await writeFile('public/contributors.json', JSON.stringify(res.state));
  } catch (e) { console.warn('Contributors step skipped:', e.message); }
  try { digest.milestones = await fetchMilestones(); }
  catch (e) { digest.milestonesError = String(e.message).slice(0, 200); console.warn('Milestones step skipped:', e.message); }

  // Public Mainnet Release Tracker: separate, rule-based snapshot (never inferred from commit volume).
  try {
    const tracker = await fetchReleaseTracker(now);
    const successfulRepos = tracker.repositories.filter(r => !r.error).length;
    if (successfulRepos || !(await loadJson('public/release-tracker.json', null))) {
      await mkdir('public', { recursive: true });
      await writeFile('public/release-tracker.json', JSON.stringify(tracker, null, 2));
      console.log(`Release tracker: ${successfulRepos}/${tracker.repositories.length} repositories checked`);
    } else {
      digest.releaseTrackerError = 'GitHub unavailable for every tracked repository; previous snapshot retained';
      console.warn('Release tracker: GitHub unavailable for every tracked repository; keeping previous snapshot');
    }
  } catch (e) {
    digest.releaseTrackerError = String(e.message).slice(0, 200);
    console.warn('Release tracker step skipped; previous snapshot retained:', e.message);
  }

  // historique de liquidité (facultatif : demande le paquet ethers)
  try {
    const lr = await liquidityJob;
    if (lr.e) throw lr.e;
    const snap = lr.v;
    const kept = updateLiquidityHistory(await loadJson(LIQ_FILE, []), snap);
    await mkdir('public', { recursive: true });
    await writeFile(LIQ_FILE, JSON.stringify(kept));
    const okChains = Object.values(snap.chains).filter(c => !c.error).length;
    digest.liquidity = { date: snap.date, networks: okChains, total: Object.keys(snap.chains).length };
    console.log(`Liquidity snapshot: ${okChains}/${digest.liquidity.total} networks`);
  } catch (e) { digest.liquidityError = String(e.message).slice(0, 200); console.warn('Liquidity step skipped:', e.message); }

  // historique : comparaison avec il y a ~7 jours + tendances
  const history = await loadHistory();
  const today = makeSnapshot(digest, dayKey(now));
  const base = pickBaseline(history, today.date);
  digest.changes = base ? { since: base.date, ...compareSnapshots(base, today) } : { since: null };
  const kept = history.filter(h => h.date !== today.date).concat(today).slice(-HISTORY_MAX);
  digest.trend = kept.map(h => ({ date: h.date, commits: h.commits, openIssues: h.openIssues, openPrs: h.openPrs, closedIssues: h.closedIssues, mergedPrs: h.mergedPrs }));
  await mkdir('public', { recursive: true });
  await writeFile(HISTORY_FILE, JSON.stringify(kept));
  if (process.env.USE_LLM === '1') {
    try { digest = await polishWithLLM(digest); digest.ai = digest.aiModel; console.log('AI summaries added'); }
    catch (e) { digest.aiError = String(e.message).slice(0, 400); console.warn('LLM step skipped:', e.message); }
  }
  // archive des journées complètes (après l'IA : on y garde les résumés rédigés)
  await mkdir('public', { recursive: true });
  let archive = await loadJson(ARCHIVE_FILE, []);

  if (
    Array.isArray(archive) &&
    archive.length &&
    archive[0]?.date &&
    !archive[0]?.weekStart
  ) {
    const legacy = await loadJson('public/archive-daily-legacy.json', null);

    if (!Array.isArray(legacy)) {
      throw new Error(
        'Archive quotidienne détectée, mais public/archive-daily-legacy.json est absent ou invalide. Migration interrompue pour protéger les données.'
      );
    }

    archive = migrateLegacyArchive(legacy, dayKey(now));
    console.log(`[archive] Migration quotidienne → ${archive.length} semaines.`);
  }

  archive = updateArchive(archive, digest);
  await writeFile(ARCHIVE_FILE, JSON.stringify(archive));
  await writeArchivePages(archive);
  digest.telegramPosted = prev?.telegramPosted || null;
  digest.telegramLastHash = prev?.telegramLastHash || null;
  digest.telegramWarned = prev?.telegramWarned || null;
  await mkdir('public', { recursive: true });
  await writeFile('public/digest.json', JSON.stringify(digest, null, 2));
  await writeFile('public/feed.xml', buildFeed(digest));
  console.log(`digest.json written: ${digest.week.commits} commits, ${digest.week.repos} repos; feed.xml written (${((Date.now() - T0) / 1000).toFixed(1)}s)`);

  // Telegram (facultatif : seulement si le jeton et le canal sont configurés)
  const tgToken = process.env.TELEGRAM_BOT_TOKEN, tgChat = process.env.TELEGRAM_CHAT_ID;
  if (tgToken && tgChat) {
    const todayKey = dayKey(now);
    const allowMultiple = process.env.TELEGRAM_ALLOW_MULTIPLE_PER_DAY === '1';   // plusieurs envois par jour autorisés
    const force = process.env.TELEGRAM_FORCE === '1';                              // renvoie même un message identique
    if (!allowMultiple && !force && digest.telegramPosted === todayKey)
      console.log('Telegram: already posted today (set TELEGRAM_ALLOW_MULTIPLE_PER_DAY=1 to allow several posts per day)');
    else {
      const msg = buildTelegramText(digest, now);
      const hash = msg ? createHash('sha1').update(msg).digest('hex') : null;
      if (!msg) console.log('Telegram: nothing worth posting today');
      else if (!force && prev?.telegramLastHash === hash) console.log('Telegram: same message as the last post, skipped');   // évite les doublons exacts
      else {
        try { await postTelegram(tgToken, tgChat, msg); digest.telegramPosted = todayKey; digest.telegramLastHash = hash; delete digest.telegramError; console.log('Telegram: posted'); }
        catch (e) { digest.telegramError = String(e.message).slice(0, 200); console.warn('Telegram step failed:', e.message); }
        await writeFile('public/digest.json', JSON.stringify(digest, null, 2));
      }
    }
  }

  // Alerte « mode dégradé » : une étape facultative a échoué (IA, liquidité…). Au plus un message par jour.
  const problems = [['AI summaries', digest.aiError], ['Liquidity', digest.liquidityError], ['Documentation', digest.readinessError], ['Docs changes', digest.docsChangesError],
    ['Milestones', digest.milestonesError], ['Release tracker', digest.releaseTrackerError], ['CI health', digest.ciError], ['Stale PRs', digest.stalePrsError], ['Issues and PRs', digest.prsError]]
    .filter(([, e]) => e).map(([n, e]) => `- ${n}: ${e}`);
  if (tgToken && tgChat && problems.length && digest.telegramWarned !== dayKey(now)) {
    const runUrl = process.env.GITHUB_RUN_ID ? `\n${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';
    try { await postTelegram(tgToken, tgChat, `⚠ GNUS digest ran with problems (the rest of the page is fine):\n${problems.join('\n')}${runUrl}`.slice(0, 3900)); digest.telegramWarned = dayKey(now); }
    catch (e) { console.warn('Warning message failed:', e.message); }
    await writeFile('public/digest.json', JSON.stringify(digest, null, 2));
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main().catch(e => { console.error(e); process.exit(1); });
