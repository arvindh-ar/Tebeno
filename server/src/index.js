/**
 * Rider Co-Pilot backend.
 *
 * Holds the only copy of the Gemini API key (NFR-11) and fronts Gemini, OSRM,
 * Nominatim and Overpass for the phone.
 */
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

app.get('/health', (_req, res) => {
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

app.use(routeRouter);
app.use(sttRouter);
app.use(intentRouter);
app.use(confirmRouter);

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
