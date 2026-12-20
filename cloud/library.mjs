// The project library only uses the authenticated Worker and project storage.
// Bundle the same templates and assets as Flask so it can open during a rollout.
import shell from '../templates/projects.html?raw';
import header from '../templates/forge-header.html?raw';
import list from '../templates/project-list.html?raw';
import script from '../static/projects.js?raw';
import styles from '../static/wizard.css?raw';
import normal from '../static/fonts/poppins.woff2?inline';
import bold from '../static/fonts/poppins-semibold.woff2?inline';
import headings from '../static/fonts/space-grotesk.woff2?inline';
import icon from '../static/baywatch.webp?inline';

const page = shell.replace("{% include 'project-list.html' %}", () => list)
  .replace("{% include 'forge-header.html' %}", () => header)
  .replaceAll('/static/baywatch.webp', icon);
const css = styles.replace('fonts/poppins.woff2',normal)
  .replace('fonts/poppins-semibold.woff2',bold)
  .replace('fonts/space-grotesk.woff2',headings);

export function library(request) {
  if (!['GET','HEAD'].includes(request.method)) return null;
  const url = new URL(request.url);
  const reply = (body,type) => new Response(request.method === 'HEAD' ? null : body, {
    headers: {'Content-Type': type+'; charset=utf-8', 'Cache-Control':'private, no-store'}
  });
  if (url.pathname === '/' && !url.searchParams.get('project')) return reply(page,'text/html');
  if (url.pathname === '/static/projects.js') return reply(script,'text/javascript');
  if (url.pathname === '/static/wizard.css') return reply(css,'text/css');
  return null;
}
