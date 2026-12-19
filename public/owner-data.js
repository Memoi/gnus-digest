(() => {
  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };

  const ownerRaw = 'https://github.com/GeniusVentures/gnus.github.io';
  const githubRepoUrl = repo =>
    'https://github.com/GeniusVentures/' + encodeURIComponent(repo || '');

  function externalLink(label, url) {
    const a = el('a', label);
    if (/^https:\/\/github\.com\/GeniusVentures(?:\/|$)/.test(url || '')) {
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
    return a;
  }

  const fmtDate = value => value
    ? new Date(value).toLocaleDateString('en-GB', {
        day: 'numeric', month: 'short', year: 'numeric'
      })
    : '';

  function friendlyStatus(state) {
    return ({
      complete: 'Completed',
      completed: 'Completed',
      in_progress: 'In progress',
      verifying: 'Under review',
      planned: 'Planned',
      maintained: 'Maintained'
    })[String(state || '').toLowerCase()] || 'Status not specified';
  }

  function friendlyStatusClass(state) {
    return ({
      complete: 'done',
      completed: 'done',
      in_progress: 'progress',
      verifying: 'other',
      planned: 'todo',
      maintained: 'maintained'
    })[String(state || '').toLowerCase()] || '';
  }

  function addOwnerAttribution(container, date) {
    const line = el('p', null, 'owner-attribution');
    line.append(
      document.createTextNode('Public data from '),
      externalLink('GeniusVentures', ownerRaw),
      document.createTextNode(date ? ' · Updated: ' + fmtDate(date) : '')
    );
    container.append(line);
  }

  function activePhase(project) {
    const phases = project.roadmap?.phases;
    if (!Array.isArray(phases)) return null;

    return phases.find(phase =>
      ['in_progress', 'verifying'].includes(String(phase.state).toLowerCase())
    ) || phases.find(phase => phase.state === 'planned') || null;
  }

  function addPhaseProgress(parent, phase) {
    const progress = phase?.progress;
    if (!progress ||
        !Number.isFinite(progress.done) ||
        !Number.isFinite(progress.total) ||
        progress.total <= 0) return;

    const percentage = Math.max(
      0,
      Math.min(100, progress.done / progress.total * 100)
    );

    const line = el('div', null, 'owner-progress-line');
    line.append(
      el('span', `${progress.done} of ${progress.total} ${progress.unit === 'plans' ? 'work items' : 'items'}`),
      el('strong', `${Math.round(percentage)} %`)
    );
    parent.append(line);

    const bar = el('div', null, 'owner-progress-bar');
    const fill = el('i');
    fill.style.width = percentage + '%';
    bar.append(fill);
    parent.append(bar);
  }

  function addTechnicalPhases(parent, project) {
    const phases = project.roadmap?.phases;
    if (!Array.isArray(phases) || !phases.length) return;

    const details = el('details', null, 'owner-details');
    details.append(el('summary', 'View project milestones'));

    const list = el('div', null, 'owner-phase-list');

    for (const phase of phases) {
      const row = el('div', null, 'owner-phase');
      const top = el('div', null, 'trow');
      const label =
        `${phase.id != null ? 'Phase ' + phase.id + ' · ' : ''}${phase.title || 'Untitled phase'}`;

      top.append(
        el('span', label),
        el('span', friendlyStatus(phase.state), 'badge ' + friendlyStatusClass(phase.state))
      );

      row.append(top);
      addPhaseProgress(row, phase);
      list.append(row);
    }

    details.append(list);
    parent.append(details);
  }

  async function loadProjects() {
    const box = document.getElementById('projectProgress');

    try {
      const response = await fetch('project-progress.json', { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const data = await response.json();
      if (!Array.isArray(data.projects) || !data.projects.length) {
        throw new Error('No project data is currently available');
      }

      box.replaceChildren();
      addOwnerAttribution(box, data.as_of);

      const grid = el('div', null, 'owner-project-grid');

      for (const project of data.projects) {
        const card = el('section', null, 'card owner-project-card');
        const head = el('div', null, 'owner-project-head');

        head.append(
          externalLink(
            project.name || project.repo || 'Project',
            githubRepoUrl(project.repo)
          ),
          el('span', friendlyStatus(project.status),
            'badge ' + friendlyStatusClass(project.status))
        );
        card.append(head);

        if (project.current) {
          card.append(el('p', project.current, 'owner-project-current'));
        }

        const phase = activePhase(project);
        if (phase) {
          const current = el('div', null, 'owner-current-phase');
          current.append(
            el('span', 'Current phase', 'owner-eyebrow'),
            el('strong', phase.title || 'Progress in progress')
          );
          addPhaseProgress(current, phase);
          card.append(current);
        } else if (project.status === 'maintained') {
          card.append(el('p',
            'This project is currently maintained.',
            'owner-project-note'));
        }

        addTechnicalPhases(card, project);

        if (project.basis) {
          const basis = el('details', null, 'owner-details owner-basis');
          basis.append(el('summary', 'About this assessment'));
          basis.append(el('p', project.basis));
          card.append(basis);
        }

        grid.append(card);
      }

      box.append(grid);
    } catch (error) {
      box.replaceChildren(el('div',
        `Public project information is temporarily unavailable (${error.message}).`,
        'card'));
    }
  }

  const foundationDescriptions = {
    SuperGenius: 'The core platform and technologies at the heart of the ecosystem.',
    ThirdParty: 'External libraries and software components used by the projects.',
    GeniusSDK: 'Tools that make application development for the ecosystem easier.',
    TokenContracts: 'Smart contracts associated with GNUS token functionality.'
  };

  async function loadFoundations() {
    const box = document.getElementById('foundationData');

    try {
      const response = await fetch('foundation.json', { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const data = await response.json();
      if (!Array.isArray(data.repositories) || !data.repositories.length) {
        throw new Error('No repository data is currently available');
      }

      box.replaceChildren();
      addOwnerAttribution(box, data.as_of);

      const grid = el('div', null, 'owner-foundation-grid');

      for (const repo of data.repositories) {
        const card = el('section', null, 'card owner-foundation-card');
        const modules = Array.isArray(repo.submodules) ? repo.submodules : [];
        const head = el('div', null, 'owner-project-head owner-foundation-head');
        const title = externalLink(
          repo.name || repo.repo || 'Component',
          githubRepoUrl(repo.repo)
        );
        head.append(title);
        head.append(el('span',
          `${modules.length} ${modules.length === 1 ? 'component' : 'components'}`,
          'badge owner-foundation-count'));
        card.append(head);

        const description = foundationDescriptions[repo.name];
        if (description) {
          card.append(el('p', description, 'owner-foundation-description'));
        }

        if (repo.committed_at) {
          card.append(el('div',
            'Last repository update: ' + fmtDate(repo.committed_at),
            'owner-foundation-date'));
        }

        const details = el('details', null, 'owner-details');
        details.append(el('summary',
          `Technical details · ${modules.length} related components`));

        const technical = el('div', null, 'owner-foundation-technical');
        technical.append(el('p', `Branch: ${repo.branch || 'not specified'}`));

        if (repo.revision) {
          technical.append(el('p', 'Revision: ' + repo.revision, 'owner-sha'));
        }

        if (modules.length) {
          technical.append(el('p', 'Related components', 'owner-eyebrow'));

          for (const mod of modules) {
            const row = el('div', null, 'owner-module');
            row.append(
              el('span', mod.path || 'Component'),
              el('code', mod.revision || 'Revision not specified')
            );
            technical.append(row);
          }
        }

        details.append(technical);
        card.append(details);
        grid.append(card);
      }

      box.append(grid);
    } catch (error) {
      box.replaceChildren(el('div',
        `Foundation information is temporarily unavailable (${error.message}).`,
        'card'));
    }
  }

  if (document.getElementById('projectProgress')) loadProjects();
  if (document.getElementById('foundationData')) loadFoundations();
})();
