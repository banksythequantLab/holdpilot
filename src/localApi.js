// A typed way in, for testing: the same owner conversation as a phone call, but with text.
// It listens on 127.0.0.1 only (a port the public tunnel does not route), so only someone
// already on this machine can use it.
import Fastify from 'fastify';
import { createRealIntake } from './legs/realIntake.js';
import { startBusinessCall } from './legs/intake.js';
import { callPage } from './jobs.js';

// Run one typed request through the owner intake. Returns what HoldPilot said and, if it
// started a call, the job. With confirm: true, a read-back is answered "Yes." automatically.
// With business: {name, number, address}, that number is called instead of a Places lookup
// (for help lines Places doesn't list); the usual number safety check still applies.
// With facts: {"customer number": "...", ...}, HoldPilot may say those when asked. With handle: true, it does
// the whole task itself and calls back with the result, instead of ringing the owner in.
export async function runTextRequest(ctx, { text, from, confirm = false, replies = [], business, facts, handle = false }) {
  const { cfg, brain, jobs, log } = ctx;
  let { places } = ctx;
  if (business?.number) {
    const fixed = { id: `given:${business.number}`, name: business.name || 'the business', address: business.address || '', number: business.number };
    places = { search: async () => [fixed] };
  }
  const said = [];
  let job = null;
  let ended = false;
  const intake = createRealIntake({
    cfg, brain, places, log,
    say: (t) => said.push(t),
    endWith: (t) => { said.push(t); ended = true; },
    startCall: (draft) => {
      if (jobs.realCallsToday() >= cfg.realCallsPerDay) { said.push("You've reached today's limit for real calls."); ended = true; return; }
      job = jobs.create({ userNumber: from, ...draft, ...(handle ? { prefer: 'report' } : {}), facts: { ...(draft.facts || {}), ...(facts || {}) } });
      job.log('You', `${draft.task} (typed)`);
      said.push('On it.');
      ended = true;
      startBusinessCall(job, ctx).catch((err) => log.error(err));
    },
  });
  const turns = [text, ...replies];
  for (const t of turns) {
    if (ended) break;
    await intake.onTurn(t);
  }
  if (!ended && confirm && /\?$/.test(said.at(-1) || '') && intake.state === 'confirm') await intake.onTurn('Yes.');
  return { said, state: ended ? 'done' : intake.state, job: job && { id: job.id, token: job.token, business: job.business, prefer: job.prefer } };
}

export async function buildLocalApi(ctx) {
  const { cfg, jobs } = ctx;
  const app = Fastify({ logger: false });
  const owner = (cfg.ownerNumbers || [])[0];

  // POST /request {"text": "Call Home Depot in Clifton and ask ...", "confirm": true, "to": "+1..."}
  app.post('/request', async (req, reply) => {
    const { text, confirm = false, replies = [], to, business, facts, handle } = req.body || {};
    if (!text) return reply.code(400).send({ error: 'text is required' });
    const from = to || owner;
    if (!(cfg.ownerNumbers || []).includes(from)) return reply.code(400).send({ error: 'results can only go to an owner number' });
    return runTextRequest(ctx, { text, from, confirm, replies, business, facts, handle });
  });

  // GET /calls: every call since the server started, newest first, each linked to its page.
  app.get('/calls', async (req, reply) => {
    const list = jobs.all ? jobs.all() : [];
    const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const rows = list.slice().reverse().map((j) => `<li><a href="/call/${j.id}">${esc(j.business?.name)}</a> · ${esc(new Date(j.createdAt).toLocaleString('en-US', { timeZone: 'America/New_York' }))} · ${esc(j.summary)} · <i>${esc(j.outcome?.type || j.status)}</i></li>`).join('');
    return reply.type('text/html; charset=utf-8').send(`<!doctype html><meta charset="utf-8"><title>HoldPilot calls</title><body style="font:15px system-ui;max-width:900px;margin:24px auto"><h1>HoldPilot calls</h1><ul>${rows || '<li>No calls yet.</li>'}</ul>`);
  });
  app.get('/call/:id', async (req, reply) => {
    const job = jobs.get(req.params.id);
    if (!job) return reply.code(404).type('text/plain').send('Not found');
    return reply.type('text/html; charset=utf-8').send(callPage(job));
  });

  // GET /jobs/:id: the full transcript, no token needed from this machine.
  app.get('/jobs/:id', async (req, reply) => {
    const job = jobs.get(req.params.id);
    if (!job) return reply.code(404).send({ error: 'not found' });
    return { id: job.id, status: job.status, prefer: job.prefer, business: job.business, outcome: job.outcome, transcript: job.transcript };
  });

  return app;
}
