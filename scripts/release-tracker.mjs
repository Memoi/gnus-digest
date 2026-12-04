// Public Mainnet Release Tracker — deterministic, source-linked status snapshot.
// GitHub activity is a signal of ongoing work, never proof that a launch gate is complete.
const ORG = process.env.ORG || 'GeniusVentures';
const API = 'https://api.github.com';
const TOKEN = process.env.GITHUB_TOKEN || '';

const REPOSITORIES = [
  { name: 'SuperGenius', role: 'Native network / mainnet implementation' },
  { name: 'GeniusSDK', role: 'SDK and application integration' },
  { name: 'SGProcessingManager', role: 'Processing schema and execution integration' },
  { name: 'GeniusCognitiveSystem', role: 'GCS orchestration and application workflows' },
  { name: 'GeniusNetwork', role: 'Network connectivity and services' },
  { name: 'GeniusWallet', role: 'User wallet and onboarding surface' },
];

const SOURCES = {
  roadmap: 'https://docs.gnus.ai/about-gnus.ai/public-roadmap/',
  status: 'https://docs.gnus.ai/about-gnus.ai/release-status/',
  gcs: 'https://github.com/GeniusVentures/GeniusCognitiveSystem/blob/main/.planning/workstreams/app/ROADMAP.md',
  org: 'https://github.com/GeniusVentures',
  deepDive: 'https://docs.gnus.ai/resources/faqs/technical-deep-dive-how-gnus.ai-works/',
};

async function github(path) {
  const response = await fetch(`${API}${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'gnus-digest-release-tracker',
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`GitHub ${response.status} (${path})`);
  return response.json();
}

async function repoSnapshot(repo) {
  const path = `/repos/${ORG}/${repo.name}`;
  try {
    const [meta, releases] = await Promise.all([
      github(path),
      github(`${path}/releases?per_page=5`).catch(() => []),
    ]);
    const latest = (Array.isArray(releases) ? releases : [])
      .filter(r => !r.draft)
      .sort((a, b) => Date.parse(b.published_at || 0) - Date.parse(a.published_at || 0))[0] || null;
    return {
      name: repo.name,
      role: repo.role,
      url: meta.html_url,
      visibility: meta.visibility || (meta.private ? 'private' : 'public'),
      archived: !!meta.archived,
      pushedAt: meta.pushed_at || null,
      updatedAt: meta.updated_at || null,
      defaultBranch: meta.default_branch || null,
      openIssues: Number.isFinite(meta.open_issues_count) ? meta.open_issues_count : null,
      latestRelease: latest ? {
        tag: latest.tag_name,
        name: latest.name || latest.tag_name,
        publishedAt: latest.published_at || null,
        url: latest.html_url,
        prerelease: !!latest.prerelease,
      } : null,
      error: null,
    };
  } catch (error) {
    return { name: repo.name, role: repo.role, url: `https://github.com/${ORG}/${repo.name}`, error: String(error.message || error).slice(0, 180) };
  }
}


async function sourceLastModified(source) {
  try {
    if (source.id === 'gcs') {
      const path = `/repos/${ORG}/GeniusCognitiveSystem/commits?path=.planning/workstreams/app/ROADMAP.md&per_page=1`;
      const commits = await github(path);
      return commits?.[0]?.commit?.committer?.date || commits?.[0]?.commit?.author?.date || null;
    }
    if (source.id === 'org') {
      const organisation = await github(`/orgs/${ORG}`);
      return organisation.updated_at || null;
    }
    const response = await fetch(source.url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': 'gnus-digest-release-tracker' },
    });
    const value = response.headers.get('last-modified');
    const parsed = value ? new Date(value) : null;
    return parsed && Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
  } catch {
    // A missing server timestamp is reported honestly; checkedAt remains available.
    return null;
  }
}

export function buildReleaseTracker(repositories, checkedAt = new Date(), sourceModified = {}) {
  return {
    schemaVersion: 1,
    checkedAt: checkedAt.toISOString(),
    organisation: ORG,
    publicLaunch: {
      status: 'not-launched',
      implementation: 'reported-complete',
      statement: 'The official project status says the SuperGenius mainnet implementation is complete, but the native public mainnet has not launched.',
      officialStatusDate: '2026-10-08',
      launchDate: null,
      note: 'The original Q2 2026 target passed. No replacement public-launch date is announced in the cited official status and roadmap.',
    },
    estimate: {
      window: 'Q2 2027',
      centralCase: 'Q2 2027',
      optimistic: 'Q1 2027',
      cautious: 'Q3 2027 or later',
      type: 'independent-estimate',
      confidence: 'low-to-moderate',
      rationale: 'The core mainnet is reported complete, but GCS workflows, launch applications, end-to-end validation, operations and onboarding remain launch gates. Recent repository activity demonstrates ongoing development, not completion of those gates.',
      disclaimer: 'This is an analytical estimate, not an official GNUS date or commitment. It will move only when verifiable evidence changes.',
    },
    gates: [
      { id: 'gcs', title: 'GCS integration and launch-critical workflows', status: 'in-progress', detail: 'Official platform status describes GCS application and integration work as in progress. The GCS app roadmap shows phases 1–3 complete, while membership/invites, moderation, GCS Bot and discovery remain unfinished in the cited snapshot.', sourceIds: ['status', 'gcs'] },
      { id: 'apps', title: 'Genius AI Boss and initial applications', status: 'in-progress', detail: 'The official platform status describes launch preparation as in progress; no public production launch evidence is recorded here.', sourceIds: ['status', 'deepDive'] },
      { id: 'e2e', title: 'End-to-end network, verification and settlement checks', status: 'not-confirmed', detail: 'Listed as a public-launch gate in the official roadmap. No public evidence in the tracked sources confirms completion.', sourceIds: ['roadmap', 'status'] },
      { id: 'ops', title: 'Onboarding, operations, documentation and support', status: 'not-confirmed', detail: 'Listed as a public-launch gate in the official roadmap. No dated completion evidence is recorded.', sourceIds: ['roadmap'] },
      { id: 'activation', title: 'Public mainnet activation and announcement', status: 'not-launched', detail: 'The official status says the native public mainnet has not launched and gives no replacement launch date.', sourceIds: ['status', 'roadmap'] },
    ],
    gcsAppProgress: [
      { phase: 'Foundation', completed: 11, total: 11, status: 'complete', date: '2026-09-16' },
      { phase: 'Spaces & Rooms', completed: 5, total: 5, status: 'complete', date: '2026-09-19' },
      { phase: 'Messaging', completed: 6, total: 6, status: 'complete', date: '2026-09-24' },
      { phase: 'Membership & Invites', completed: 0, total: 7, status: 'not-started', date: null },
      { phase: 'Moderation', completed: 0, total: null, status: 'not-started', date: null },
      { phase: 'GCS Bot', completed: 0, total: null, status: 'not-started', date: null },
      { phase: 'Discovery', completed: 0, total: null, status: 'not-started', date: null },
    ],
    repositories,
    sources: [
      { id: 'roadmap', title: 'Official Public Roadmap', url: SOURCES.roadmap, sourceDate: 'October 2026', lastModifiedAt: sourceModified.roadmap || null },
      { id: 'status', title: 'Official Platform Status', url: SOURCES.status, sourceDate: '2026-10-08', lastModifiedAt: sourceModified.status || null },
      { id: 'gcs', title: 'GCS App Workstream Roadmap (GitHub)', url: SOURCES.gcs, sourceDate: 'repository document', lastModifiedAt: sourceModified.gcs || null },
      { id: 'org', title: 'GeniusVentures GitHub organisation', url: SOURCES.org, sourceDate: 'live repository metadata', lastModifiedAt: sourceModified.org || null },
      { id: 'deepDive', title: 'GNUS.ai Technical Deep Dive', url: SOURCES.deepDive, sourceDate: 'reviewed 2026-10-09', lastModifiedAt: sourceModified.deepDive || null },
    ],
    methodology: [
      'Repository pushed dates and published releases are fetched from the public GitHub API on each daily build.',
      'A repository update does not prove that a feature, integration, audit or launch gate is complete.',
      'Official roadmap and status statements remain manually curated and are shown with their source dates.',
      'The estimate is explicitly separated from official statements and is not calculated from commit frequency.',
      'The tracker concerns the native SuperGenius public mainnet, not the separate GNUS ERC-20 contracts on Ethereum or Polygon.',
    ],
  };
}

export async function fetchReleaseTracker(now = new Date()) {
  const [repositories, sourceModifiedEntries] = await Promise.all([
    Promise.all(REPOSITORIES.map(repoSnapshot)),
    Promise.all(Object.entries(SOURCES).map(async ([id, url]) => [id, await sourceLastModified({ id, url })])),
  ]);
  return buildReleaseTracker(repositories, now, Object.fromEntries(sourceModifiedEntries));
}
