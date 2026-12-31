import { mkdir, writeFile } from 'node:fs/promises';

const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GNUS digest — archive — __TITLE__</title>
<meta name="description" content="Weekly summaries of GeniusVentures GitHub activity.">
<meta property="og:type" content="website">
<meta property="og:title" content="GNUS digest — archive — __TITLE__">
<meta property="og:description" content="Weekly summaries of GeniusVentures GitHub activity.">
<meta property="og:url" content="__CANONICAL__">
<meta property="og:image" content="https://gnus-digest.vercel.app/og-v3.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="https://gnus-digest.vercel.app/og-v3.png">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ctext y='.9em' font-size='90'%3E%F0%9F%93%8A%3C/text%3E%3C/svg%3E">
<link rel="stylesheet" href="__BASE__site.css">

<meta property="og:image:alt" content="GNUS Digest: Overview, Projects, Foundations, GNUS liquidity, GNUS holders, Mainnet release and Archive.">
</head>
<body class="archive-page">
<main>
<nav aria-label="Main navigation"><a href="__BASE__">Overview</a><a href="__BASE__projects.html">Projects</a><a href="__BASE__foundations.html">Foundations</a><a href="__BASE__liquidity.html">GNUS liquidity</a><a href="__BASE__holders.html">GNUS holders</a><a href="__BASE__release.html">Mainnet release</a><a href="__BASE__archive.html" aria-current="page">Archive</a></nav>

<h1 class="sr-only">Archive</h1>
<h2 id="heading">__TITLE__</h2>
<nav class="jump" id="weekJump" aria-label="Jump to archive week" hidden>Jump to:</nav>
<p class="sub" id="meta">Loading…</p>
<input id="q" type="search" placeholder="Filter by repository, domain or keyword…" aria-label="Filter the archive">
<div id="months"></div>
<div id="weeks"></div>
<footer>
Weekly summaries cover Monday to Sunday. The current week remains provisional until Sunday has ended. Historical summaries are preserved as archived.
</footer>
<div class="totop"><button type="button" id="toTop">↑ Back to top</button></div>
</main>

<script>
const MONTH = "__MONTH__";
const BASE = "__BASE__";
const el = (tag, text, cls) => {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text;
  if (cls) e.className = cls;
  return e;
};
const safeUrl = u => /^https:\/\/github\.com\//.test(u || '') ? u : null;
const fmt = (s, options) => new Date(s + 'T12:00:00Z').toLocaleDateString(
  'en-GB', Object.assign({ timeZone: 'UTC' }, options || {})
);
document.getElementById('toTop').addEventListener('click', () => {
  window.scrollTo({
    top: 0,
    behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
  });
});

let ALL = [];

function weekMatches(w, f) {
  if (!f) return true;
  const text = [
    w.text,
    ...(w.repos || []),
    ...(w.domains || []).map(x => x.name),
    ...(w.releases || []).map(r => (r.repo || '') + ' ' + (r.tag || ''))
  ].join(' ').toLowerCase();
  return text.includes(f);
}

function renderWeek(w, index, jump) {
  const det = el('details', null, 'week');
  det.id = 'week-' + w.weekStart;
  if (index < 2 || document.getElementById('q').value.trim()) det.open = true;

  const dateLabel = fmt(w.weekStart, { day: 'numeric', month: 'long', year: 'numeric' });
  const sum = el('summary');
  sum.append(
    document.createTextNode('Week of ' + dateLabel + ' (Mon–Sun)'),
    el('span',
      ' · ' + (w.commits || 0) + ' commits · ' +
      (w.automated || 0) + ' automated · ' +
      (w.repos || []).length + ' repos · ' +
      (w.daysCovered || 0) + ' active days',
      'tot'
    )
  );
  det.append(sum);

  const body = el('div', null, 'day');
  const range = el('div',
    fmt(w.weekStart, { day: 'numeric', month: 'short' }) + ' – ' +
    fmt(w.weekEnd, { day: 'numeric', month: 'short', year: 'numeric' }),
    'd'
  );
  if (w.complete !== true) range.append(el('span', 'provisional', 'auto'));
  if (w.summarySource === 'legacy-migration') {
    range.append(el('span', 'archived summary', 'auto'));
  } else if (w.ai !== true) {
    range.append(el('span', 'rule-based summary', 'auto'));
  }
  body.append(range);

  body.append(el('p', w.text || 'No summary available.', 't'));

  const stats = el('div', null, 'chips');
  for (const [label, value] of [
    ['Human commits', w.commits || 0],
    ['Automated commits', w.automated || 0],
    ['Repositories', (w.repos || []).length],
    ['Active days', w.daysCovered || 0]
  ]) {
    stats.append(el('span', label + ' · ' + value, 'chip'));
  }
  body.append(stats);

  const chips = el('div', null, 'chips');
  for (const g of (w.domains || [])) {
    chips.append(el('span',
      g.commits ? g.name + ' · ' + g.commits : g.name + ' · automated only',
      g.commits ? 'chip' : 'chip auto'
    ));
  }
  for (const repo of (w.repos || [])) {
    chips.append(el('span', repo, 'chip'));
  }
  for (const r of (w.releases || [])) {
    const c = el('span', null, 'chip rel');
    const a = el('a', (r.repo || '') + ' ' + (r.tag || ''));
    const u = safeUrl(r.url);
    if (u) {
      a.href = u;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
    c.append(a);
    chips.append(c);
  }
  if (chips.children.length) body.append(chips);
  det.append(body);

  const link = el('a', fmt(w.weekStart, {
    day: 'numeric', month: 'short', year: 'numeric'
  }));
  link.href = '#' + det.id;
  if (jump.querySelector('a')) jump.append(document.createTextNode(' · '));
  jump.append(link);

  return det;
}

function render() {
  const box = document.getElementById('weeks');
  const monthsBox = document.getElementById('months');
  const jump = document.getElementById('weekJump');
  box.replaceChildren();
  monthsBox.replaceChildren();
  jump.replaceChildren(document.createTextNode('Jump to:'));
  jump.hidden = true;

  const f = document.getElementById('q').value.trim().toLowerCase();
  const visible = ALL.filter(w =>
    (!MONTH || (w.weekStart || '').slice(0, 7) === MONTH) &&
    weekMatches(w, f)
  ).sort((a, b) => b.weekStart.localeCompare(a.weekStart));

  if (!ALL.length) {
    document.getElementById('meta').textContent = 'No archived weeks yet.';
    return;
  }

  {
    const groups = new Map();
    for (const w of ALL) {
      const key = (w.weekStart || '').slice(0, 7);
      if (!key || (f && !weekMatches(w, f))) continue;
      groups.set(key, (groups.get(key) || 0) + 1);
    }

    const title = el('h2', MONTH ? 'Browse months' : 'Monthly archives');
    monthsBox.append(title);
    const links = el('div', null, 'chips');
    for (const [key, count] of [...groups.entries()].sort((a, b) => b[0].localeCompare(a[0]))) {
      const a = el('a', fmt(key + '-01', { month: 'long', year: 'numeric' }) + ' · ' + count + ' weeks', 'chip');
      a.href = (MONTH ? '' : 'archive/') + key + '.html';
      if (key === MONTH) a.setAttribute('aria-current', 'page');
      links.append(a);
    }
    if (links.children.length) monthsBox.append(links);
  }

  document.getElementById('meta').textContent =
    visible.length + ' archived week' + (visible.length === 1 ? '' : 's') +
    (MONTH ? ' in ' + fmt(MONTH + '-01', { month: 'long', year: 'numeric' }) : ' across all months');

  if (!visible.length) {
    box.append(el('p', 'Nothing matches this filter.', 'sub'));
    return;
  }

  const displayed = MONTH ? visible : visible.slice(0, 5);
  if (!MONTH) box.append(el('h2', 'Latest weekly summaries'));

  displayed.forEach((w, i) => box.append(renderWeek(w, i, jump)));
  jump.hidden = !displayed.length;

  if (!MONTH && visible.length > displayed.length) {
    const note = el('p',
      'Showing the latest ' + displayed.length + ' weeks. Select a month above to browse the full archive.',
      'sub'
    );
    box.append(note);
  }
}

fetch(BASE + 'archive.json', { cache: 'no-store' })
  .then(r => r.ok ? r.json() : Promise.reject(new Error('Archive unavailable')))
  .then(data => {
    ALL = Array.isArray(data) ? data.filter(w => w && w.weekStart && w.weekEnd) : [];
    render();
    document.getElementById('q').addEventListener('input', render);
  })
  .catch(() => {
    document.getElementById('meta').textContent = 'Could not load the weekly archive.';
  });
</script>
</body>
</html>`;

export async function writeArchivePages(archive) {
  const weeks = Array.isArray(archive)
    ? archive.filter(w => w && /^\d{4}-\d{2}-\d{2}$/.test(w.weekStart || ''))
    : [];

  const months = [...new Set(weeks.map(w => w.weekStart.slice(0, 7)))].sort();

  const render = (month) => {
    const isMonthly = !!month;
    const base = isMonthly ? '../' : './';
    const canonical = 'https://gnus-digest.vercel.app/' +
      (isMonthly ? 'archive/' + month + '.html' : 'archive.html');
    const title = month
      ? new Date(month + '-01T12:00:00Z').toLocaleDateString('en-GB', {
          month: 'long', year: 'numeric', timeZone: 'UTC'
        })
      : '';

    return PAGE
      .replaceAll('__TITLE__', title)
      .replaceAll('__BASE__', base)
      .replaceAll('__MONTH__', month || '')
      .replaceAll('__CANONICAL__', canonical);
  };

  await mkdir('public/archive', { recursive: true });
  await writeFile('public/archive.html', render(null));

  for (const month of months) {
    await writeFile('public/archive/' + month + '.html', render(month));
  }

  console.log('[archive] Generated index and ' + months.length + ' monthly pages.');
}
