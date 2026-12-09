// Serve the built app with its verbatim shipping headers over loopback while the ordinary /api routes run in
// an in-process synthetic hosted workspace (see hosted-contract-browser-fixture.ts). A browser opened on the
// printed URL drives the real Preview screen; `?check=pixels` or `?check=failure` runs the in-page check below
// and posts its result back. Nothing here reaches the network, a real workspace or a real document.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { createHostedContractBrowserFixture } from './hosted-contract-browser-fixture.ts';

const mime = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript'], ['.mjs', 'text/javascript'],
  ['.css', 'text/css'], ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.woff2', 'font/woff2'], ['.ttf', 'font/ttf'],
  ['.webmanifest', 'application/manifest+json'], ['.json', 'application/json'], ['.txt', 'text/plain; charset=utf-8'],
]);

const dist = resolve(process.env.PROJECTS_INLINE_BROWSER_ASSETS || 'dist');
const headerLines = readFileSync(resolve(dist, '_headers'), 'utf8').trimEnd().split(/\r?\n/);
if (headerLines.shift() !== '/*') throw new Error('Unexpected shipping header scope.');
const headers = Object.fromEntries(headerLines.map(line => {
  const colon = line.indexOf(':');
  if (colon < 1) throw new Error('Unexpected shipping header.');
  return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
}));

const fixture = await createHostedContractBrowserFixture();
const completion = Promise.withResolvers();
const browserResults = [];
let origin = '';

const server = createServer(async (req, res) => {
  try {
    const { pathname, search } = new URL(req.url, origin || 'http://127.0.0.1');
    if (pathname === '/__finish-proof' && req.method === 'POST' && req.headers.origin === undefined) {
      res.writeHead(204).end();
      completion.resolve();
      return;
    }
    if (pathname === '/__inline-result' && req.method === 'POST' && req.headers.origin === origin) {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 16384) { res.writeHead(413).end(); return; }
      }
      const result = JSON.parse(body);
      browserResults.push(result);
      console.log('Inline browser result ' + JSON.stringify(result));
      res.writeHead(204).end();
      return;
    }
    if (pathname.startsWith('/api/')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const answer = await fixture.fetchApi(new Request(origin + pathname + search, {
        method: req.method, headers: { ...req.headers, origin, host: undefined },
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
      }));
      res.writeHead(answer.status, { ...headers, ...Object.fromEntries(answer.headers) });
      res.end(Buffer.from(await answer.arrayBuffer()));
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }
    if (pathname === '/__inline-proof.js') {
      res.writeHead(200, { ...headers, 'content-type': 'text/javascript' });
      res.end(`(${browserCheck.toString()})(${JSON.stringify({
        jobId: fixture.jobId, templateId: fixture.templateId, inputs: fixture.explicitInputs,
      })});`);
      return;
    }
    const path = resolve(dist, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!path.startsWith(dist + sep) || !mime.has(extname(path))) {
      res.writeHead(404).end();
      return;
    }
    const bytes = readFileSync(path);
    res.writeHead(200, { ...headers, 'content-type': mime.get(extname(path)) });
    res.end(extname(path) === '.html'
      ? bytes.toString().replace('<head>', '<head><script src="/__inline-proof.js"></script>') : bytes);
  } catch (error) {
    res.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
origin = 'http://127.0.0.1:' + server.address().port;
const timeout = setTimeout(() => completion.reject(new Error('Browser proof window ended.')), 30 * 60_000);
try {
  console.log(`Inline viewer proof at ${origin}/`);
  console.log('Open it with ?check=pixels at desktop and phone widths, then ?check=failure. Each posts to the runner and shows #inline-proof-result.');
  console.log('POST to /__finish-proof at this origin when done.');
  await completion.promise;
  if (!process.env.PROJECTS_INLINE_BROWSER_ASSETS) {
    for (const [mode, width] of [['pixels', 1440], ['pixels', 360], ['failure', null]]) {
      if (!browserResults.some(report => report.mode === mode && (width === null || report.width === width) && report.passed)) {
        throw new Error(`Missing passing browser result for ${mode}${width === null ? '' : ` at ${width}px`}.`);
      }
    }
  }
} finally {
  clearTimeout(timeout);
  server.close();
  server.closeAllConnections();
}

// Executes in a real browser under the unmodified shipping policy. It is a loopback test asset only.
// It drives the ordinary connected Preview screen (job, Contract view, approved template, explicit entries) and
// then inspects what the shared inline viewer drew and what the real download button hands out.
function browserCheck(fixture) {
  const violations = [];
  document.addEventListener('securitypolicyviolation', ({ effectiveDirective, blockedURI, sourceFile, lineNumber, target }) => {
    // The test browser injects its own overlay element, which the shipping style policy refuses. That is the
    // browser automation, not the app, so it is not counted.
    if (target?.nodeName === 'BROWSEROS-AGENT-OVERLAY') return;
    violations.push([effectiveDirective, blockedURI, sourceFile ? new URL(sourceFile).pathname : '', lineNumber, target?.nodeName]);
  });
  window.inlineContractProof = { violations };
  const mode = new URLSearchParams(location.search).get('check');
  if (!['pixels', 'failure'].includes(mode)) return;

  // The Worker's own answer is what the browser downloads, so remember the digest it reported.
  let reportedSha256;
  const nativeFetch = window.fetch;
  window.fetch = async (...args) => {
    const answer = await nativeFetch(...args);
    if (String(args[0] instanceof Request ? args[0].url : args[0]).includes('/api/operations/paper.contract')) {
      void answer.clone().json().then(body => { if (body?.result?.paper?.sha256) reportedSha256 = body.result.paper.sha256; }, () => {});
    }
    return answer;
  };

  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const wait = (read, label, ms = 30_000) => new Promise((resolve, reject) => {
    const until = performance.now() + ms;
    const poll = () => {
      let result;
      try { result = read(); } catch { result = null; }
      if (result) resolve(result);
      else if (performance.now() >= until) reject(new Error('Did not see ' + label));
      else setTimeout(poll, 50);
    };
    poll();
  });
  const button = text => [...document.querySelectorAll('button')].find(node => node.textContent === text && !node.disabled);
  const canvas = page => document.querySelector(`[data-contract-preview] div:not([hidden]) > canvas[aria-label^="Working Contract PDF page ${page} of "]`);
  const sha256 = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('');
  const label = text => [...document.querySelectorAll('label')].find(node => node.textContent.trim().startsWith(text));
  const setNative = (node, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
  };

  // Hold page 2's actual worker request and return its reply only after page 3 is on screen.
  let releasePage;
  let oldReply = false;
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...rest) {
    if (message?.action === 'GetPage' && message.data?.pageIndex === 1) {
      const listen = event => {
        if (event.data?.callbackId !== message.callbackId) return;
        this.removeEventListener('message', listen);
        oldReply = true;
      };
      this.addEventListener('message', listen);
      releasePage = () => post.call(this, message, ...rest);
      return;
    }
    return post.call(this, message, ...rest);
  };
  if (mode === 'failure') window.Worker = class { constructor() { throw new Error('Fixture worker failed to start'); } };

  function pagePixels(node) {
    const { width, height } = node;
    const rect = node.getBoundingClientRect();
    assert(rect.width > 200 && rect.height > 200 && rect.left >= 0 && rect.right <= innerWidth, 'PDF canvas is clipped or empty');
    const { data } = node.getContext('2d').getImageData(0, 0, width, height);
    let draftTop = 0;
    let draftBottom = 0;
    let body = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        if (data[i] > data[i + 1] + 35 && data[i] > data[i + 2] + 35) {
          if (y < height * 0.12) draftTop++;
          else if (y >= height * 0.9) draftBottom++;
        }
        if (y >= height * 0.12 && y < height * 0.6 && data[i] < 160 && data[i + 1] < 160 && data[i + 2] < 160) body++;
      }
    }
    assert(draftTop > 300 && draftBottom > 300, 'The draft marks are missing or faint: ' + JSON.stringify({ draftTop, draftBottom, body }));
    assert(body > 1500, 'The document body is missing or faint: ' + JSON.stringify({ draftTop, draftBottom, body }));
    return { width, height, cssWidth: Math.round(rect.width), draftTop, draftBottom, body };
  }

  async function run() {
    await wait(() => document.querySelector('a[href="#/job/' + fixture.jobId + '"]'), 'the synthetic job');
    location.hash = '#/job/' + fixture.jobId + '/preview';
    (await wait(() => button('Contract'), 'the Contract view')).click();
    const template = await wait(() => label('Template')?.querySelector('select'), 'the template choice');
    await frames();
    const baseline = [...violations];
    const start = performance.now();
    setNative(template, fixture.templateId);
    const notice = await wait(() => label('Cancellation notice')?.querySelector('select'), 'the notice choice');
    setNative(notice, [...notice.options].find(option => /^Does not apply/.test(option.textContent)).value);
    document.querySelectorAll('details').forEach(node => { node.open = true; });
    const names = ['Client name', 'Client contact', 'Contractor legal name', 'Job site', 'Scope reference', 'Initial deposit',
      'Draw schedule', 'Additional client line', 'Allowance item', 'Allowance scope', 'Allowance agreed markup'];
    const values = Object.values(fixture.inputs);
    assert(values.length === names.length, 'The fixture entries changed');
    for (let index = 0; index < names.length; index++) {
      const input = await wait(() => label(names[index])?.querySelector('input'), 'the ' + names[index] + ' entry');
      setNative(input, values[index]);
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    }
    const download = await wait(() => button('Download working PDF'), 'the verified PDF download', 60_000);
    let pages = [];
    if (mode === 'pixels') {
      pages = [pagePixels(await wait(() => canvas(1), 'the first rendered page'))];
      button('Next page').click();
      const release = await wait(() => releasePage, 'the suspended page 2 request');
      button('Next page').click();
      const current = await wait(() => canvas(3), 'the newer page');
      pages.push(pagePixels(current));
      release();
      await wait(() => oldReply, 'the delayed page 2 reply');
      await frames();
      assert(canvas(3) === current && !canvas(2), 'The late page replaced the newer page');
    } else {
      await wait(() => document.querySelector('[data-contract-preview] [role="alert"]'), 'the inline failure');
      assert(!document.querySelector('[data-contract-preview] canvas'), 'The viewer showed a canvas after failure');
      assert(button('Download working PDF') === download, 'The download changed after the failure');
    }

    // Inspect the exact blob and filename the real button hands out. Suppress saving a copy on each replay.
    const prepare = URL.createObjectURL;
    const click = HTMLAnchorElement.prototype.click;
    let blob;
    let fileName;
    URL.createObjectURL = value => { blob = value; return prepare(value); };
    HTMLAnchorElement.prototype.click = function () { fileName = this.download; };
    try { download.click(); } finally {
      URL.createObjectURL = prepare;
      HTMLAnchorElement.prototype.click = click;
    }
    assert(/^contract-.+-draft\.pdf$/.test(fileName), 'Download name changed: ' + fileName);
    const downloadSha256 = await sha256(await blob.arrayBuffer());
    assert(reportedSha256 && downloadSha256 === reportedSha256, 'The download bytes differ from the verified PDF');
    assert(violations.length === baseline.length, 'New CSP violation in render/download: ' + JSON.stringify(violations));
    const requests = performance.getEntriesByType('resource').filter(entry => entry.startTime >= start);
    const worker = requests.some(entry => /\/assets\/pdf\.worker\.min-[^/]+\.mjs$/.test(new URL(entry.name).pathname));
    assert(mode === 'failure' || worker, 'The real same-origin module worker did not load');
    for (const entry of requests) {
      const url = new URL(entry.name);
      assert(url.origin === location.origin && (/^\/assets\//.test(url.pathname) || url.pathname.startsWith('/api/')), 'Unexpected request: ' + entry.name);
    }
    const shell = document.querySelector('.app-shell');
    return {
      mode, width: innerWidth, pages, downloadSha256, fileName, viewerCsp: violations.length - baseline.length,
      shellScrollsSideways: shell ? shell.scrollWidth > shell.clientWidth : null,
      requests: requests.map(entry => new URL(entry.name).pathname),
    };
  }

  void run().then(report => show({ passed: true, ...report }), error => show({ passed: false, mode, width: innerWidth, error: String(error), violations }));
  function show(report) {
    const result = document.createElement('pre');
    result.id = 'inline-proof-result';
    result.textContent = JSON.stringify(report);
    document.body.append(result);
    void nativeFetch('/__inline-result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: result.textContent });
  }
}
