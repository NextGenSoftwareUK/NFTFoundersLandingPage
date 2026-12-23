// Deep audit SITE-1/SITE-2: what the page downloads before anyone scrolls. Run: node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const html = fs.readFileSync('index.html', 'utf8').replace(/<!--[\s\S]*?-->/g, '');
const images = [...html.matchAll(/<img\b[^>]*?\bsrc="(img\/[^"]+)"[^>]*>/g)];

test('every local image exists, with the same letter case', () => {
  const onDisk = new Set(fs.readdirSync('img').map(name => 'img/' + name));
  assert.deepStrictEqual(images.map(m => m[1]).filter(src => !onDisk.has(src)), []);
});

test('the page and its eager images are under 1 MB', () => {
  const eager = new Set(images.filter(m => !m[0].includes('loading="lazy"')).map(m => m[1]));
  const bytes = [...eager].reduce((sum, src) => sum + fs.statSync(src).size, fs.statSync('index.html').size);
  assert.ok(bytes < 1024 * 1024, `${bytes} bytes`);
});

test('no video player loads with the page', () => {
  assert.doesNotMatch(html, /<iframe\b[^>]*youtube/);
});

test('no image is larger than 400 KB unless it loads lazily', () => {
  const heavy = images.filter(m => fs.statSync(m[1]).size > 400 * 1024 && !m[0].includes('loading="lazy"'));
  assert.deepStrictEqual(heavy.map(m => m[1]), []);
});
