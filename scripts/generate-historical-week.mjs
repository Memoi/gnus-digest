import { readFile, writeFile } from 'node:fs/promises';
import { gh, ghql, buildDigest, polishWithLLM } from './build-digest.mjs';

const repos = [
  'GeniusCognitiveSystem',
  'GeniusNetwork',
  'openapi-client-scaffold',
  'openapi-cpp-scaffolding',
  'thirdparty'
];

const since = new Date('2026-11-29T23:00:00.000Z');
const end = new Date('2026-12-06T23:00:00.000Z');

if (!process.env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN absent');
if (!process.env.LLM_KEY) throw new Error('LLM_KEY absent');
if (!process.env.LLM_URL || !process.env.LLM_MODEL) {
  throw new Error('Configuration Groq incomplète');
}

const query = `query($owner:String!,$name:String!,$since:GitTimestamp!,$after:String){
  repository(owner:$owner,name:$name){
    refs(refPrefix:"refs/heads/",first:100,after:$after){
      pageInfo{hasNextPage endCursor}
      nodes{name target{... on Commit{
        history(since:$since,first:100){
          nodes{oid url message committedDate author{name user{login}}}
        }
      }}}
    }
  }
}`;

async function fetchRepo(name) {
  const byOid = new Map();
  let after = null;

  for (let page = 0; page < 3; page++) {
    const data = await ghql(query, {
      owner: process.env.ORG || 'GeniusVentures',
      name,
      since: since.toISOString(),
      after
    });

    const refs = data.repository?.refs;
    if (!refs) throw new Error(`Dépôt inaccessible : ${name}`);

    for (const branch of refs.nodes) {
      for (const c of branch.target?.history?.nodes || []) {
        const existing = byOid.get(c.oid);
        if (existing) existing.branches.add(branch.name);
        else byOid.set(c.oid, {
          sha: c.oid,
          url: c.url,
          date: c.committedDate,
          message: c.message,
          author: c.author?.user?.login || c.author?.name || 'unknown',
          isLogin: !!c.author?.user?.login,
          branches: new Set([branch.name])
        });
      }
    }

    if (!refs.pageInfo.hasNextPage) break;
    after = refs.pageInfo.endCursor;
  }

  const releases = await gh(
    `/repos/${process.env.ORG || 'GeniusVentures'}/${name}/releases`,
    { per_page: 100 }
  ).catch(() => []);

  return {
    name,
    url: `https://github.com/${process.env.ORG || 'GeniusVentures'}/${name}`,
    commits: [...byOid.values()]
      .filter(c => new Date(c.date) <= end)
      .map(c => ({ ...c, branches: [...c.branches] })),
    releases: releases
      .filter(r => r.published_at && new Date(r.published_at) >= since &&
        new Date(r.published_at) <= end && !r.draft)
      .map(r => ({
        name: r.name || r.tag_name,
        tag: r.tag_name,
        url: r.html_url,
        date: r.published_at,
        prerelease: !!r.prerelease
      }))
  };
}

console.log('Collecte des cinq dépôts historiques...');
const activity = [];
for (const name of repos) {
  const repo = await fetchRepo(name);
  activity.push(repo);
  console.log(`${name}: ${repo.commits.length} commits récupérés`);
}

const digest = buildDigest(
  activity,
  new Date('2026-12-07T12:00:00.000Z'),
  7
);

const week = digest.archiveWeek;
if (week.from !== '2026-11-30' || week.to !== '2026-12-06') {
  throw new Error(`Période incorrecte : ${week.from} → ${week.to}`);
}

console.log(`Total reconstruit : ${week.commits} commits, ${week.repos} dépôts`);
console.log(`Domaines : ${week.domains.length}`);

if (week.commits !== 40 || week.repos !== 5) {
  throw new Error('Les statistiques reconstruites ne correspondent pas à l’archive : aucune modification effectuée.');
}

if (!week.domains.length || !week.domains.some(d => d.highlights.length)) {
  throw new Error('Aucun changement détaillé exploitable pour le résumé IA.');
}

const polished = await polishWithLLM(digest);
if (!polished.archiveWeek?.summary) {
  throw new Error('Le modèle n’a pas produit le résumé historique attendu.');
}

const summary = polished.archiveWeek.summary.trim();
if (summary.split(/[.!?]+/).filter(Boolean).length < 2) {
  throw new Error('Résumé IA trop court : archive non modifiée.');
}

console.log('\n===== RESUME IA GENERE =====');
console.log(summary);

const path = 'public/archive.json';
const archive = JSON.parse(await readFile(path, 'utf8'));
if (!Array.isArray(archive)) throw new Error('Format inattendu de public/archive.json');

const entry = archive.find(w => w.weekStart === '2026-11-30');
if (!entry || entry.weekEnd !== '2026-12-06') {
  throw new Error('Entrée historique cible introuvable ou période incorrecte.');
}
if (entry.commits !== 40) throw new Error('Le nombre de commits archivé a changé.');

entry.ai = true;
entry.text = summary;
await writeFile(path, JSON.stringify(archive, null, 2) + '\n');

console.log('\nArchive mise à jour : seule la semaine 2026-11-30 → 2026-12-06 a été modifiée.');
