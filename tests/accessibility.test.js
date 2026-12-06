const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

test('HTML satisfies core WCAG 2.1 landmarks, ARIA tablist, form labels, and live regions', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');

  assert.ok(html.includes('<html lang="en">'));
  assert.ok(html.includes('class="skip-link"') && html.includes('href="#main-content"'));
  assert.ok(html.includes('id="main-content"'));

  // ARIA tabs and tabpanels
  const tabMatches = html.match(/role="tab"/g) || [];
  const panelMatches = html.match(/role="tabpanel"/g) || [];
  assert.equal(tabMatches.length, 5);
  assert.equal(panelMatches.length, 5);

  // Every input and select has a matching <label for="...">
  const controlIds = [...html.matchAll(/<(?:input|select)\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(controlIds.length >= 8);
  for (const id of controlIds) {
    assert.ok(html.includes(`for="${id}"`), `Missing label for control #${id}`);
  }

  // Live regions and dialog attributes
  assert.ok(html.includes('role="log"') && html.includes('aria-live="polite"'));
  assert.ok(html.includes('role="status"'));
  assert.ok(html.includes('role="dialog"') && html.includes('aria-modal="true"'));
});

test('Frontend assets contain zero inline style attributes for strict CSP compliance', () => {
  const files = ['public/index.html', 'public/js/app.js', 'public/js/charts.js'];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/\bstyle="/.test(content), `Found inline style attribute in ${rel}`);
  }
});

test('CSS includes focus-visible, skip-link, sr-only, and prefers-reduced-motion rules', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/css/styles.css'), 'utf8');
  assert.ok(css.includes(':focus-visible'));
  assert.ok(css.includes('.skip-link'));
  assert.ok(css.includes('.sr-only'));
  assert.ok(css.includes('prefers-reduced-motion'));
});
