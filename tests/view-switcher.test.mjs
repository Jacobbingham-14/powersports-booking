// ============================================================
// THE DEMO VIEW SWITCHER'S GUARD
//
// The switcher ships inside apps/site, which is served verbatim to
// an operator's customers. So the question worth testing is not
// whether it renders — it is whether it STAYS HIDDEN unless a
// deployment deliberately asks for it. A customer must never be
// offered a link to the counter app.
//
// This loads the real shipped file and runs it against fake globals,
// the way a browser would.
// ============================================================
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SOURCE = readFileSync(
  fileURLToPath(new URL('../apps/site/dev/view-switcher.js', import.meta.url)),
  'utf8',
);

/** Run the shipped script against a fake page and report what it drew. */
function render({ hostname, origin, demo, pathname = '/' }) {
  const appended = [];
  const document = {
    currentScript: null,
    readyState: 'complete',
    getElementById: () => null,
    createElement: () => ({
      attachShadow() {
        this.shadow = { innerHTML: '' };
        return this.shadow;
      },
    }),
    body: { appendChild: (element) => appended.push(element) },
    addEventListener: () => {},
  };
  const location = { hostname, origin, pathname, port: '' };
  const window = { SITE_CONFIG: demo ? { demo } : undefined, console };
  window.window = window;

  new Function('window', 'document', 'location', 'URL', SOURCE)(
    window, document, location, URL,
  );

  if (appended.length === 0) return { rendered: false, links: [], current: null };
  const html = appended[0].shadow.innerHTML;
  const links = [...html.matchAll(/<a href="([^"]+)"([^>]*)>([^<]+)</g)].map((m) => ({
    href: m[1],
    label: m[3],
    current: / class="on"/.test(m[2]),
  }));
  return {
    rendered: true,
    tag: /class="tag">([^<]+)/.exec(html)?.[1],
    links,
    current: links.find((l) => l.current)?.label ?? null,
  };
}

const REAL_SITE = { hostname: 'book.example.com', origin: 'https://book.example.com' };
const LOCAL = { hostname: 'localhost', origin: 'http://localhost:8080' };

test('an operator’s real site shows nothing by default', () => {
  const result = render(REAL_SITE);
  assert.equal(result.rendered, false,
    'this is the property that matters: a customer is never offered the counter app');
});

test('every loopback spelling counts as a developer machine', () => {
  for (const hostname of ['localhost', '127.0.0.1', '::1', '[::1]']) {
    const result = render({ hostname, origin: `http://${hostname}:8080` });
    assert.equal(result.rendered, true, `${hostname} should be treated as local`);
    assert.equal(result.tag, 'Dev');
  }
});

test('a demo deployment can turn it on deliberately', () => {
  const result = render({
    ...REAL_SITE,
    demo: { enabled: true, operator: 'https://counter.example.com' },
  });
  assert.equal(result.rendered, true);
  assert.equal(result.tag, 'Demo', 'labelled Demo rather than Dev off a developer machine');
  assert.deepEqual(result.links.map((l) => l.label), ['Customer', 'Widget', 'Counter']);
  assert.equal(result.links[0].href, 'https://book.example.com/',
    'the booking site defaults to wherever the page is served from');
  assert.equal(result.links[2].href, 'https://counter.example.com/');
});

test('without an operator URL the Counter link is omitted, not left dangling', () => {
  const result = render({ ...REAL_SITE, demo: { enabled: true } });
  assert.equal(result.rendered, true);
  assert.deepEqual(result.links.map((l) => l.label), ['Customer', 'Widget'],
    'a dead link in a demo is worse than a missing one');
});

test('it can be switched off even locally', () => {
  assert.equal(render({ ...LOCAL, demo: { enabled: false } }).rendered, false);
});

test('the string forms from an env-substituted config work too', () => {
  assert.equal(render({ ...REAL_SITE, demo: { enabled: 'true' } }).rendered, true);
  assert.equal(render({ ...LOCAL, demo: { enabled: 'false' } }).rendered, false);
  assert.equal(render({ ...REAL_SITE, demo: { enabled: 'auto' } }).rendered, false);
});

test('a malformed operator URL does not take the page down with it', () => {
  const result = render({
    ...REAL_SITE,
    demo: { enabled: true, operator: 'not a url' },
  });
  assert.equal(result.rendered, true, 'the booking site keeps working regardless');
});

test('each page highlights itself', () => {
  assert.equal(render(LOCAL).current, 'Customer');
  assert.equal(render({ ...LOCAL, pathname: '/demo/adventourage.html' }).current, 'Widget');

  // On the counter app's own origin, Counter is the current view.
  assert.equal(
    render({
      hostname: 'counter.example.com',
      origin: 'https://counter.example.com',
      demo: { enabled: true, site: 'https://book.example.com',
              operator: 'https://counter.example.com' },
    }).current,
    'Counter',
  );
});
