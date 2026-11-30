/**
 * Rider Co-Pilot backend.
 *
 * Holds the only copy of the Gemini API key (NFR-11) and fronts Gemini, OSRM,
 * Nominatim and Overpass for the phone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { config, hasGeminiKey } from './config.js';
import { routeRouter } from './routes/route.js';
import { sttRouter } from './routes/stt.js';
import { intentRouter } from './routes/intent.js';
import { confirmRouter } from './routes/confirm.js';
import { audioInfo } from './gemini/transcribe.js';
import { quotaState } from './gemini/client.js';
import { overpassHealth, probeOverpass } from './osm/overpass.js';

const app = express();

app.use(cors({ origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(',') }));
app.use(express.json({ limit: '1mb' }));

/**
 * Every endpoint, gathered so it can be mounted twice.
 *
 * The prefix differs by deployment, and the app should not have to care:
 *
 *   docker compose   nginx proxies /api/ and STRIPS the prefix, so the
 *                    server sees /intent.
 *   npm run dev      the Vite proxy does the same (vite.config.js).
 *   single service   this process serves the built front end itself, so the
 *                    browser's /api/intent arrives here intact - there is no
 *                    proxy in front to strip anything.
 *
 * Mounting at both / and /api means all three work with one build, and no
 * existing setup changes behaviour.
 */
const api = express.Router();

api.get('/health', (_req, res) => {
  res.json({
    ok: true,
    geminiKey: hasGeminiKey(),
    models: { stt: config.gemini.sttModel, tool: config.gemini.toolModel },
    ...audioInfo(),
    // Visible here so a demo that has gone quiet can be explained in one
    // request, rather than by reading the server log.
    quota: quotaState(),
    overpass: {
      ...overpassHealth(),
      // Which mirror this PROCESS is actually using. Worth exposing: `node
      // --env-file --watch` parses .env once in the watcher, so a restarted
      // child keeps the old environment even after .env changes. Editing
      // OVERPASS_BASE and seeing no effect is otherwise indistinguishable
      // from the mirror being down.
      base: config.osm.overpassBases[0],
    },
  });
});

api.use(routeRouter);
api.use(sttRouter);
api.use(intentRouter);
api.use(confirmRouter);

app.use(api);          // behind a proxy that strips /api
app.use('/api', api);  // serving the front end ourselves

/**
 * Serve the built front end, when there is one.
 *
 * Only present in the single-service image, which builds `web/` and copies
 * the result here. Running the server on its own - `npm run dev`, or the
 * docker-compose pair where nginx serves the app - finds no directory and
 * skips all of this, so nothing changes for either.
 */
const WEB_DIST = process.env.WEB_DIST
  || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');

if (fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
  app.use(express.static(WEB_DIST));

  // Single-page app: a reload on /anything, or a shared link carrying query
  // parameters, must serve index.html rather than 404. The API is excluded -
  // an unknown /api path is a real 404 and must say so, not quietly return
  // an HTML page that the client will fail to parse as JSON.
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });
  console.log(`  Serving the front end from ${WEB_DIST}`);
}

app.use((err, _req, res, _next) => {
  console.error('[error]', err.message);
  res.status(err.status || 500).json({ error: err.code || 'server_error', message: err.message });
});

app.listen(config.port, () => {
  console.log(`\n  Rider Co-Pilot server  http://localhost:${config.port}`);
  // Wording matters here: this line is what anyone watching `docker compose
  // up` sees. "MISSING" read like a startup error and implied the app needed
  // a key to run. It does not - the key is optional and always has been.
  if (hasGeminiKey()) {
    console.log('  Gemini key: present');
  } else {
    console.log('  Gemini key: not set (OPTIONAL - the app runs fine without it)');
    console.log('              Speech-to-text falls back to the browser, and the local');
    console.log('              matcher answers without the model. Add GEMINI_API_KEY to');
    console.log('              .env (repo root) only if you want Gemini STT and escalation.');
  }
  console.log(`  STT: ${config.gemini.sttModel}   Tools: ${config.gemini.toolModel}`);

  // Decide Overpass reachability now, not on the rider's first question.
  // Otherwise the first flyover query of a demo pays the full 2.5s budget
  // twice before the breaker opens - and that is the query a judge asks.
  probeOverpass()
    .then((r) => console.log(`  Overpass: ${r.reachable ? 'reachable' : 'unreachable - using scripted flyovers'}\n`))
    .catch(() => console.log('  Overpass: unreachable - using scripted flyovers\n'));
});
