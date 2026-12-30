import { mkdirSync, writeFileSync } from 'node:fs';

const source = process.env.DOCS_SOURCE;
if (!['checkout', 'releases'].includes(source))
  throw new Error('Missing source');
console.log(`Generated ${source}`);
mkdirSync('.output/public', { recursive: true });
if (process.env.EMPTY_SOURCE !== source) {
  writeFileSync('.output/public/index.html', `<h1>${source}</h1>`);
}
writeFileSync('.output/public/.nojekyll', '');
if (process.env.BROKEN_SOURCE === source) {
  writeFileSync(
    '.output/link-checker-report.json',
    JSON.stringify([
      {
        route: '/',
        reports: [{ link: '/missing', error: [{ message: '404' }] }]
      }
    ])
  );
}
