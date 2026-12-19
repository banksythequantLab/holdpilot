import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { loadConfig } from './config.js';
import { buildApp } from './server.js';
import { buildLocalApi } from './localApi.js';

// HoldPilot's own .env wins over anything already in the machine's environment, so
// credentials set for other apps on the same machine are never picked up by mistake.
try { Object.assign(process.env, parseEnv(readFileSync('.env', 'utf8'))); } catch { /* no .env file: use the real environment */ }

const cfg = loadConfig();
cfg.jobsFile ??= 'data/jobs.json';
const app = await buildApp({ cfg, logger: true });
await app.listen({ port: cfg.port, host: '0.0.0.0' });

// Typed requests for testing, from this machine only (not routed by the tunnel).
if (cfg.localPort) {
  const local = await buildLocalApi(app.ctx);
  await local.listen({ port: cfg.localPort, host: '127.0.0.1' });
  app.log.info(`Typed requests: http://127.0.0.1:${cfg.localPort}/request`);
}

const missing = ['PUBLIC_HOST', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'HOLDPILOT_NUMBER', 'BUSINESS_NUMBER'].filter((k) => !process.env[k]);
if (missing.length) app.log.warn(`Not set: ${missing.join(', ')}. See .env.example.`);
app.log.info(`HoldPilot ready. Brain: ${app.ctx.brain.usesLlm ? 'LLM + rules' : 'rules only'}.`);
