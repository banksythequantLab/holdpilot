import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import formbody from '@fastify/formbody';
import twilio from 'twilio';
import { httpUrl, wsUrl } from './config.js';
import { createJobStore, publicView, callPage } from './jobs.js';
import { createBrain } from './brain/index.js';
import { createTelephony } from './telephony.js';
import { createPlaces } from './places.js';
import { isOwner } from './safety.js';
import { finalize, placeReportCall } from './receipt.js';
import * as T from './twiml.js';
import { handleIntake } from './legs/intake.js';
import { handleBusiness } from './legs/business.js';
import { handleMockRep } from './legs/mockRep.js';

export async function buildApp({ cfg, telephony, brain, jobs, places, logger = false } = {}) {
  const app = Fastify({ logger });
  await app.register(formbody);
  await app.register(websocket);

  const ctx = {
    cfg,
    jobs: jobs || createJobStore({ file: cfg.jobsFile }),
    brain: brain || createBrain(cfg, { log: app.log }),
    telephony: telephony || createTelephony(cfg, app.log),
    places: places === undefined ? createPlaces(cfg) : places,
    log: app.log,
  };
  app.decorate('ctx', ctx);

  const xml = (reply, body) => reply.type('text/xml').send(body);
  const checkSignatures = cfg.validateTwilio && Boolean(cfg.authToken);

  // Every HTTP webhook must carry a valid Twilio signature.
  app.addHook('preHandler', async (req, reply) => {
    if (!checkSignatures || req.method !== 'POST') return;
    const ok = twilio.validateRequest(cfg.authToken, req.headers['x-twilio-signature'] || '', httpUrl(cfg, req.url), req.body || {});
    if (!ok) return reply.code(403).send('Twilio request validation failed.');
  });
  // WebSocket upgrades: checked and logged. Set STRICT_WS=1 to reject on mismatch
  // once you have confirmed the check passes on your deployment.
  const wsGuard = (socket, req) => {
    if (!checkSignatures) return true;
    const ok = twilio.validateRequest(cfg.authToken, req.headers['x-twilio-signature'] || '', wsUrl(cfg, req.url), {});
    if (!ok) app.log.warn({ url: req.url }, 'WebSocket signature check did not pass');
    if (!ok && process.env.STRICT_WS === '1') { socket.close(); return false; }
    return true;
  };
  const jobFrom = (req) => {
    const job = ctx.jobs.get(req.query.job);
    return job && job.token === req.query.t ? job : null;
  };

  app.get('/health', async () => ({ ok: true, llm: ctx.brain.usesLlm, lookup: Boolean(ctx.places), realCallers: cfg.ownerNumbers.length, dryRun: Boolean(ctx.telephony.dryRun) }));
  // Read-only view of one job (needs its token). Handy for the demo video and for judges.
  app.get('/jobs/:id', async (req, reply) => {
    const job = ctx.jobs.get(req.params.id);
    if (!job || job.token !== req.query.t) return reply.code(404).send({ error: 'not found' });
    return publicView(job);
  });

  app.get('/call/:id', async (req, reply) => {
    const job = ctx.jobs.get(req.params.id);
    if (!job || job.token !== req.query.t) return reply.code(404).type('text/plain').send('Not found');
    return reply.type('text/html; charset=utf-8').send(callPage(job));
  });

  // ----- user calls HoldPilot -----
  app.post('/voice/intake', async (req, reply) => xml(reply, T.intakeTwiml(cfg, { real: isOwner(req.body?.From, cfg) })));
  app.post('/voice/intake-done', async (req, reply) => xml(reply, T.sayAndHangup('', cfg)));
  app.get('/ws/intake', { websocket: true }, (socket, req) => { if (wsGuard(socket, req)) handleIntake(socket, ctx); });

  // ----- HoldPilot calls the business -----
  app.get('/ws/business', { websocket: true }, (socket, req) => { if (wsGuard(socket, req)) handleBusiness(socket, ctx); });
  app.post('/voice/business-done', async (req, reply) => {
    const job = jobFrom(req);
    let reason = null;
    try { reason = JSON.parse(req.body?.HandoffData || '{}').reason; } catch { /* not JSON */ }
    if (job && req.body?.SessionStatus === 'failed' && !job.outcome) {
      job.outcome = { type: 'failed', reason: 'the voice session failed' };
    }
    // Only a bridge keeps the business on the line; every other ending hangs up.
    if (job && reason === 'bridge') return xml(reply, T.conferenceTwiml(job));
    return xml(reply, T.sayAndHangup('', cfg));
  });
  app.post('/voice/business-status', async (req, reply) => {
    const job = jobFrom(req);
    if (job) {
      const s = req.body?.CallStatus;
      job.log('system', `Business call ended: ${s || 'unknown'}.`);
      if (['busy', 'no-answer', 'failed', 'canceled'].includes(s) && !job.outcome) {
        job.outcome = { type: 'failed', reason: `${job.business?.name || cfg.businessName} did not answer (${s})` };
      }
      await finalize(job, ctx);
    }
    return reply.code(204).send();
  });

  // ----- HoldPilot rings the user back -----
  app.post('/voice/user-join', async (req, reply) => {
    const job = jobFrom(req);
    if (!job) return xml(reply, T.sayAndHangup('', cfg));
    const saidYes = /\b(yes|yeah|yep|join|connect me)\b/i.test(req.body?.SpeechResult || '') && !/\b(no|not|don'?t)\b/i.test(req.body?.SpeechResult || '');
    if (req.body?.Digits === '1' || saidYes) {
      if (job.hooks.onUserJoined?.()) return xml(reply, T.conferenceTwiml(job));
      return xml(reply, T.sayAndHangup(cfg.sendSms ? "Sorry, the representative is no longer on the line. I'll text you what happened." : "Sorry, the representative is no longer on the line. I'll call you back with what happened.", cfg));
    }
    job.hooks.onUserUnavailable?.();
    return xml(reply, T.sayAndHangup(cfg.sendSms ? "Okay. I'll ask them to call you back and text you the details." : "Okay. I'll ask them when they can call you back, and call you with the time.", cfg));
  });
  app.post('/voice/user-declined', async (req, reply) => {
    jobFrom(req)?.hooks.onUserUnavailable?.();
    return xml(reply, T.sayAndHangup(cfg.sendSms ? "I'll ask them to call you back and text you the details." : "I'll ask them when they can call you back, and call you with the time.", cfg));
  });
  app.post('/voice/user-status', async (req, reply) => {
    const job = jobFrom(req);
    job?.log('system', `Your phone: ${req.body?.CallStatus || 'unknown'}${req.body?.CallDuration ? `, ${req.body.CallDuration}s` : ''}.`);
    job?.hooks.onUserUnavailable?.(); // no-op unless we are still waiting for the user
    return reply.code(204).send();
  });

  // The result call: if your phone didn't pick up, try again a couple of minutes later (up to 3 tries).
  app.post('/voice/report-status', async (req, reply) => {
    const job = jobFrom(req);
    const status = req.body?.CallStatus || 'unknown';
    if (job) {
      job.log('system', `Result call: ${status}${req.body?.CallDuration ? `, ${req.body.CallDuration}s` : ''}.`);
      if (['no-answer', 'busy', 'failed'].includes(status) && (job.reportTries || 0) < cfg.reportTries) {
        setTimeout(() => placeReportCall(ctx, job), cfg.reportRetryMs).unref?.();
      }
    }
    return reply.code(204).send();
  });

  // "Is there anything else I can do for you?" at the end of the result call.
  app.post('/voice/report-more', async (req, reply) => {
    const job = jobFrom(req);
    const said = String(req.body?.SpeechResult || '').trim();
    job?.log('system', `Anything else? You said: "${said}"`);
    if (!job || !said || /^(no|nope|nah|that'?s (it|all)|nothing|i'?m (good|all set)|all set|we'?re good|no,? thanks?|no,? thank you|thanks?|thank you)\b/i.test(said)) {
      return xml(reply, T.sayAndHangup('Okay. Goodbye.', cfg));
    }
    return xml(reply, T.followUpTwiml(cfg, job, said));
  });

  // ----- mock clinic on the second number -----
  app.post('/mock/voice', async (req, reply) => xml(reply, T.mockMenuTwiml(cfg, Number(req.query.attempt) || 0)));
  app.post('/mock/menu', async (req, reply) => xml(reply, T.mockAfterMenuTwiml(cfg, req.body?.Digits)));
  app.post('/mock/rep', async (req, reply) => xml(reply, T.mockRepTwiml(cfg)));
  app.get('/ws/mock-rep', { websocket: true }, (socket, req) => { if (wsGuard(socket, req)) handleMockRep(socket, ctx); });

  return app;
}
