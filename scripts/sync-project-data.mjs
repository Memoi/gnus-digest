import fs from 'node:fs/promises';
import path from 'node:path';

const sources = [
  {
    url: 'https://raw.githubusercontent.com/GeniusVentures/gnus.github.io/main/digest/projects.json',
    target: 'public/project-progress.json',
    validate(data) {
      return data?.schema_version === 3 &&
        typeof data.as_of === 'string' &&
        Array.isArray(data.projects) &&
        data.projects.length > 0 &&
        data.projects.every(p => typeof p.repo === 'string' && typeof p.name === 'string' && typeof p.status === 'string');
    }
  },
  {
    url: 'https://raw.githubusercontent.com/GeniusVentures/gnus.github.io/main/digest/foundation.json',
    target: 'public/foundation.json',
    validate(data) {
      return data?.schema_version === 1 &&
        typeof data.as_of === 'string' &&
        Array.isArray(data.repositories) &&
        data.repositories.length > 0 &&
        data.repositories.every(r =>
          typeof r.repo === 'string' &&
          typeof r.revision === 'string' &&
          Array.isArray(r.submodules)
        );
    }
  }
];

for (const source of sources) {
  const response = await fetch(source.url, {
    signal: AbortSignal.timeout(25000),
    headers: { accept: 'application/json' }
  });
  if (!response.ok) throw new Error(`${source.url}: HTTP ${response.status}`);

  const data = await response.json();
  if (!source.validate(data)) throw new Error(`Invalid or unexpected schema from ${source.url}`);

  const output = path.resolve(source.target);
  const temporary = `${output}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fs.rename(temporary, output);

  const count = data.projects?.length ?? data.repositories.length;
  console.log(`${source.target}: updated (${count} records, as_of ${data.as_of})`);
}
