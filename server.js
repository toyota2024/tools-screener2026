const http = require('http');
const https = require('https');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const PORT = 3000;
// Compatible con Windows y Mac
const DOWNLOADS = process.env.USERPROFILE 
  ? path.join(process.env.USERPROFILE, 'Downloads')
  : path.join(process.env.HOME, 'Downloads');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-api-key, anthropic-version, anthropic-dangerous-direct-browser-access',
};

function httpsPost(hostname, urlPath, headers, body, res) {
  const options = {
    hostname, path: urlPath, method: 'POST',
    headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }
  };
  const req = https.request(options, (r) => {
    let data = '';
    r.on('data', c => data += c);
    r.on('end', () => {
      res.writeHead(r.statusCode, { ...CORS, 'Content-Type': 'application/json' });
      res.end(data);
    });
  });
  req.on('error', e => { res.writeHead(500, CORS); res.end(JSON.stringify({ error: e.message })); });
  req.write(body);
  req.end();
}

function httpsGet(hostname, urlPath, res) {
  const req = https.request({ hostname, path: urlPath, method: 'GET' }, (r) => {
    let data = '';
    r.on('data', c => data += c);
    r.on('end', () => {
      res.writeHead(r.statusCode, { ...CORS, 'Content-Type': 'application/json' });
      res.end(data);
    });
  });
  req.on('error', e => { res.writeHead(500, CORS); res.end(JSON.stringify({ error: e.message })); });
  req.end();
}

// ── Yahoo Finance proxy ──────────────────────────────────────────────────────

const YAHOO_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const yahooState = { crumb: null, cookie: null, fetchingCrumb: false, waiters: [] };

function yahooBaseHeaders(extra = {}) {
  return {
    'User-Agent': YAHOO_UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Referer': 'https://finance.yahoo.com/',
    'Origin': 'https://finance.yahoo.com',
    ...(yahooState.cookie ? { 'Cookie': yahooState.cookie } : {}),
    ...extra,
  };
}

// Fetches consent cookie + crumb, resolves with crumb string or rejects
function fetchYahooCrumb() {
  return new Promise((resolve, reject) => {
    // Step 1: hit fc.yahoo.com to get the consent cookie
    const step1 = https.request(
      { hostname: 'fc.yahoo.com', path: '/', method: 'GET', headers: { 'User-Agent': YAHOO_UA } },
      (r) => {
        const raw = r.headers['set-cookie'] || [];
        const cookies = raw.map(c => c.split(';')[0]).filter(Boolean);
        if (cookies.length) yahooState.cookie = cookies.join('; ');
        r.resume(); // drain

        // Step 2: get crumb
        const step2 = https.request(
          {
            hostname: 'query1.finance.yahoo.com',
            path: '/v1/test/getcrumb',
            method: 'GET',
            headers: yahooBaseHeaders(),
          },
          (r2) => {
            let body = '';
            const enc = r2.headers['content-encoding'];
            const stream = enc === 'gzip' ? r2.pipe(zlib.createGunzip())
                         : enc === 'br'   ? r2.pipe(zlib.createBrotliDecompress())
                         : r2;
            stream.on('data', c => body += c);
            stream.on('end', () => {
              // also capture cookies from this response
              const raw2 = r2.headers['set-cookie'] || [];
              if (raw2.length) {
                const extra = raw2.map(c => c.split(';')[0]).filter(Boolean).join('; ');
                yahooState.cookie = yahooState.cookie ? yahooState.cookie + '; ' + extra : extra;
              }
              const crumb = body.trim();
              if (!crumb || crumb.includes('<html') || r2.statusCode !== 200) {
                return reject(new Error(`getcrumb failed (${r2.statusCode}): ${crumb.slice(0, 120)}`));
              }
              resolve(crumb);
            });
          }
        );
        step2.on('error', reject);
        step2.end();
      }
    );
    step1.on('error', reject);
    step1.end();
  });
}

// Ensure we have a valid crumb; queues concurrent callers so only one fetch runs
function ensureCrumb() {
  return new Promise((resolve, reject) => {
    if (yahooState.crumb) return resolve(yahooState.crumb);
    yahooState.waiters.push({ resolve, reject });
    if (yahooState.fetchingCrumb) return;
    yahooState.fetchingCrumb = true;
    fetchYahooCrumb()
      .then(crumb => {
        yahooState.crumb = crumb;
        yahooState.fetchingCrumb = false;
        yahooState.waiters.forEach(w => w.resolve(crumb));
        yahooState.waiters = [];
      })
      .catch(err => {
        yahooState.fetchingCrumb = false;
        yahooState.waiters.forEach(w => w.reject(err));
        yahooState.waiters = [];
      });
  });
}

function decompressResponse(r) {
  const enc = r.headers['content-encoding'];
  if (enc === 'gzip')  return r.pipe(zlib.createGunzip());
  if (enc === 'br')    return r.pipe(zlib.createBrotliDecompress());
  if (enc === 'deflate') return r.pipe(zlib.createInflate());
  return r;
}

// Proxy a Yahoo Finance path (already includes query string)
function yahooProxy(urlPath, res, retried = false) {
  ensureCrumb()
    .then(crumb => {
      // Append crumb to query string
      const sep = urlPath.includes('?') ? '&' : '?';
      const fullPath = urlPath + sep + 'crumb=' + encodeURIComponent(crumb);

      const req = https.request(
        { hostname: 'query1.finance.yahoo.com', path: fullPath, method: 'GET', headers: yahooBaseHeaders() },
        (r) => {
          // If Yahoo returns 401/403, crumb may be stale — retry once
          if ((r.statusCode === 401 || r.statusCode === 403) && !retried) {
            yahooState.crumb = null;
            yahooState.cookie = null;
            r.resume();
            return yahooProxy(urlPath, res, true);
          }

          let body = '';
          const stream = decompressResponse(r);
          stream.on('data', c => body += c);
          stream.on('end', () => {
            res.writeHead(r.statusCode, { ...CORS, 'Content-Type': 'application/json' });
            res.end(body);
          });
          stream.on('error', e => {
            res.writeHead(500, CORS);
            res.end(JSON.stringify({ error: 'decompress: ' + e.message }));
          });
        }
      );
      req.on('error', e => {
        res.writeHead(500, CORS);
        res.end(JSON.stringify({ error: e.message }));
      });
      req.end();
    })
    .catch(err => {
      res.writeHead(502, CORS);
      res.end(JSON.stringify({ error: 'Yahoo crumb fetch failed: ' + err.message }));
    });
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === 'OPTIONS') { res.writeHead(200, CORS); res.end(); return; }

  if (u.pathname === '/anthropic') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      httpsPost('api.anthropic.com', '/v1/messages', {
        'Content-Type': 'application/json',
        'x-api-key': req.headers['x-api-key'] || '',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': req.headers['anthropic-beta'] || 'web-search-2025-03-05',
        'anthropic-dangerous-direct-browser-access': 'true'
      }, body, res);
    });
    return;
  }

  if (u.pathname === '/alphavantage') {
    httpsGet('www.alphavantage.co', '/query' + u.search, res);
    return;
  }

  // /yahoo?path=/v8/finance/chart/AAPL&interval=1d&range=1mo
  // The 'path' param is the Yahoo Finance path+query to proxy.
  // Alternatively, /yahoo/v8/finance/chart/AAPL?interval=1d works too.
  if (u.pathname === '/yahoo' || u.pathname.startsWith('/yahoo/')) {
    let yahooPath;
    if (u.pathname === '/yahoo') {
      // ?path=/v8/finance/chart/AAPL&interval=1d
      yahooPath = u.searchParams.get('path');
      if (!yahooPath) {
        res.writeHead(400, CORS);
        res.end(JSON.stringify({ error: 'Missing ?path= parameter' }));
        return;
      }
      // Forward any extra query params (except 'path' itself)
      u.searchParams.delete('path');
      const extra = u.searchParams.toString();
      if (extra) yahooPath += (yahooPath.includes('?') ? '&' : '?') + extra;
    } else {
      // /yahoo/v8/finance/chart/AAPL?interval=1d  →  /v8/finance/chart/AAPL?interval=1d
      yahooPath = u.pathname.replace(/^\/yahoo/, '') + u.search;
    }
    yahooProxy(yahooPath, res);
    return;
  }

  const filePath = u.pathname === '/'
    ? path.join(DOWNLOADS, 'infusion_capital_app.html')
    : path.join(DOWNLOADS, u.pathname);

  if (!fs.existsSync(filePath)) { res.writeHead(404, CORS); res.end('Not found: ' + filePath); return; }

  const mime = path.extname(filePath) === '.html' ? 'text/html' : 'text/plain';
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(500, CORS); res.end('Error'); return; }
    res.writeHead(200, { ...CORS, 'Content-Type': mime });
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log('\n╔═══════════════════════════════════════╗');
  console.log('║   INFUSION CAPITAL — Servidor Activo  ║');
  console.log('║   http://localhost:3000               ║');
  console.log('╚═══════════════════════════════════════╝\n');
  console.log('Abre Chrome: http://localhost:3000\n');
  console.log('Downloads folder: ' + DOWNLOADS);
});