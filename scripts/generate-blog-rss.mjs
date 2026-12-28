import fs from 'fs';
import path from 'path';

const blogDir = 'blog';
const posts = [];
for (const entry of fs.readdirSync(blogDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const file = path.join(blogDir, entry.name, 'index.html');
  if (!fs.existsSync(file)) continue;
  const html = fs.readFileSync(file, 'utf8');
  const title = ((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim().replace(/&amp;/g, '&').replace(/\s*[|\-–—]\s*Markups( Blog)?$/i, '').trim();
  const desc = ((html.match(/<meta\s+name="description"[\s\S]*?>/i) || [''])[0].match(/content="([^"]*)"/) || [])[1] || '';
  const pub = ((html.match(/"datePublished"\s*:\s*"([^"]+)"/) || [])[1]) || '2026-11-04';
  const mod = ((html.match(/"dateModified"\s*:\s*"([^"]+)"/) || [])[1]) || pub;
  posts.push({ slug: entry.name, title, desc, pub, mod });
}
posts.sort((a, b) => (a.pub < b.pub ? 1 : a.pub > b.pub ? -1 : 0));

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const rfc = (d) => new Date(d + 'T09:00:00Z').toUTCString();
const latest = posts.reduce((m, p) => (p.mod > m ? p.mod : m), posts[0]?.mod || '2026-12-26');

const items = posts.map(p => [
  '    <item>',
  '      <title>' + esc(p.title) + '</title>',
  '      <link>https://markups.dev/blog/' + p.slug + '</link>',
  '      <guid isPermaLink="true">https://markups.dev/blog/' + p.slug + '</guid>',
  '      <description>' + esc(p.desc) + '</description>',
  '      <pubDate>' + rfc(p.pub) + '</pubDate>',
  '    </item>'
].join('\n')).join('\n');

const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n' +
  '  <channel>\n' +
  '    <title>Markups Blog — Markdown guides and troubleshooting</title>\n' +
  '    <link>https://markups.dev/blog</link>\n' +
  '    <description>Practical Markdown guides: troubleshooting, templates, tables, math, Mermaid, and exports.</description>\n' +
  '    <language>en</language>\n' +
  '    <lastBuildDate>' + rfc(latest) + '</lastBuildDate>\n' +
  '    <atom:link href="https://markups.dev/blog/rss.xml" rel="self" type="application/rss+xml" />\n' +
  items + '\n' +
  '  </channel>\n' +
  '</rss>\n';

fs.mkdirSync('public/blog', { recursive: true });
fs.writeFileSync('public/blog/rss.xml', xml);
console.log('rss items:', posts.length, 'bytes:', xml.length);

