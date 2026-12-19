import { businessTwiml } from '../twiml.js';
import { httpUrl } from '../config.js';
import { extractName, prefersCallback, isYes, isNo } from '../brain/rules.js';
import { finalize } from '../receipt.js';
import { checkBusinessNumber, isOwner } from '../safety.js';
import { createRealIntake } from './realIntake.js';

// The user's call to HoldPilot: collect the task, confirm once, let them hang up.
// Owner numbers: HoldPilot looks the business up and calls it for real.
// Everyone else: the Riverside Dental demo.
export function handleIntake(socket, ctx) {
  const { cfg, jobs, brain, log, places } = ctx;
  const send = (m) => socket.readyState === 1 && socket.send(JSON.stringify(m));
  const say = (text) => { send({ type: 'text', token: text, last: true }); log.info({ holdpilot: text }, 'HoldPilot said'); };
  const endAfter = (text) => setTimeout(() => send({ type: 'end', handoffData: JSON.stringify({ reason: 'intake-complete' }) }), text.length * cfg.speechMsPerChar);
  const demoBusiness = { name: cfg.businessName, number: cfg.businessNumber, address: '', real: false };

  let from = null;
  let real = false;
  let state = 'ask';
  let draft = null;
  let candidates = []; // lookup results not yet offered
  let parts = []; // everything the caller has said about the request so far
  let askedName = false;
  let givenName = '';
  let buf = [];
  let bufTimer = null;
  let realIntake = null;

  // Speech-to-text may cut one sentence into several pieces. Wait for a pause, then act once.
  // Turns are handled one at a time, in order: a reply that arrives while the last one is still
  // being worked out waits its turn instead of racing it.
  let chain = Promise.resolve();
  const queue = (text) => {
    buf.push(text);
    if (bufTimer) clearTimeout(bufTimer);
    const flush = () => {
      bufTimer = null; const whole = buf.join(' '); buf = [];
      chain = chain.then(() => onTurn(whole)).catch((err) => log.error(err));
    };
    if (!cfg.turnSettleMs) return flush();
    bufTimer = setTimeout(flush, cfg.intakeSettleMs || cfg.turnSettleMs);
  };

  function readBack() {
    const plan = draft.prefer === 'callback' ? 'ask them to call you back'
      : draft.prefer === 'report' ? 'call you back with what they say' : 'ring you when a person picks up';
    const forWhom = draft.name === 'my client' ? '' : ` for ${draft.name}`;
    const where = draft.business.address ? ` at ${draft.business.address}` : '';
    const found = real ? `I found ${draft.business.name}${where}. ` : 'Got it. ';
    const callThem = real ? 'call them' : `call ${draft.business.name}`;
    say(`${found}I'll ${callThem}${forWhom} to ${draft.summary}, and ${plan}. Is that right?`);
  }

  function offerNext() {
    const next = candidates.shift();
    if (!next) return false;
    draft.business = next;
    state = 'confirm';
    say(`How about ${next.name}${next.address ? ` at ${next.address}` : ''}? Is that the one?`);
    return true;
  }

  async function buildDraft(whole) {
    if (!real) {
      const summary = await brain.summarizeTask(whole);
      if (summary === 'handle a request') return null;
      return {
        task: whole, summary,
        name: extractName(whole) || 'my client',
        // "Ask them if…, and call me back with what they say": a question to get answered, reported by call.
        // Only "have them call me back" asks the business itself to call.
        prefer: /\b(have|ask|get) (them|someone|her|him) (to )?call me\b/i.test(whole) ? 'callback'
          : (/^(find out|ask|check|see)\b/i.test(summary) || /what they say|let me know|tell me/i.test(whole)) ? 'report'
          : prefersCallback(whole) ? 'callback' : 'bridge',
        business: demoBusiness,
      };
    }
    const x = await brain.extractRequest(whole);
    if (!x.business) { say('Which business should I call, and what town is it in?'); return 'asked'; }
    if (!x.task || x.task === 'handle a request') { say(`What do you need from ${x.business}?`); return 'asked'; }
    if (!x.name && !extractName(whole) && !givenName) { askedName = true; say(`What name is that under at ${x.business}?`); return 'asked'; }
    if (!places) { say("Sorry, I can't look up businesses right now. Please try again later."); return 'stop'; }
    let found = [];
    try {
      found = await places.search([x.business, x.location].filter(Boolean).join(' '));
    } catch (err) {
      log.error(err);
      say("Sorry, the business lookup isn't working right now. Please try again in a few minutes.");
      return 'stop';
    }
    found = found.filter((p) => {
      const why = checkBusinessNumber(p.number, cfg);
      if (why) log.info({ skipped: p.name, why }, 'lookup result not callable');
      return !why;
    });
    if (!found.length) {
      say(`I couldn't find a phone number for ${x.business}${x.location ? ` in ${x.location}` : ''}. What's the town or street?`);
      return 'asked';
    }
    candidates = found.slice(1, 3).map((p) => ({ ...p, real: true }));
    return {
      task: whole,
      summary: x.task,
      name: x.name || extractName(whole) || givenName || 'my client',
      prefer: x.callback || prefersCallback(whole) ? 'callback' : 'bridge',
      business: { ...found[0], real: true },
    };
  }

  async function onTurn(text) {
    if (state === 'closed') return;
    if (realIntake) {
      log.info({ intake: text, state: realIntake.state }, 'caller said');
      return realIntake.onTurn(text);
    }
    if (state === 'working') { parts.push(text); return; } // heard while looking up; kept for the next read-back
    log.info({ intake: text, state }, 'caller said');

    if (state === 'confirm' && isYes(text)) {
      if (real && jobs.realCallsToday() >= cfg.realCallsPerDay) {
        state = 'closed';
        const t = "You've reached today's limit for real calls. Please try again tomorrow.";
        say(t); endAfter(t); return;
      }
      state = 'closed';
      const job = jobs.create({ userNumber: from, ...draft });
      job.log('You', draft.task);
      const t = job.prefer === 'bridge'
        ? "On it. You can hang up. I'll ring you when a person picks up."
        : "On it. You can hang up. I'll call you back with what they say.";
      say(t); endAfter(t);
      startBusinessCall(job, ctx).catch((err) => log.error(err));
      return;
    }
    if (state === 'confirm' && isNo(text) && text.split(/\s+/).length <= 4) {
      if (real && offerNext()) return;
      state = 'ask'; parts = []; draft = null; candidates = [];
      say(real ? 'Okay. Which business should I call, and what do you need?' : 'Okay. Tell me again what you need.');
      return;
    }
    // A bare "yes", "okay" or "hello" is not a request.
    if (!parts.length && (isYes(text) || isNo(text) || /^(hi|hello|hey|um+|uh+)[.!?]?$/i.test(text))) {
      say(real ? 'Which business should I call, and what do you need?' : 'What do you need me to do, and what name is it under?');
      return;
    }

    // Answer to "what name is that under?": a short reply is the name.
    if (askedName) {
      askedName = false;
      const short = text.replace(/^(it'?s|it is|under|the name is|name is)\s+/i, '').replace(/[.!]+$/, '').trim();
      if (short && short.split(/\s+/).length <= 4) givenName = short;
    }

    // New request, or more detail / a correction: add it and work out the whole thing again.
    parts.push(text);
    state = 'working';
    if (real) say('One moment while I look that up.');
    const result = await buildDraft(parts.join(' '));
    if (socket.readyState !== 1) return;
    if (result === 'stop') { state = 'closed'; endAfter('x'.repeat(80)); return; }
    if (result === 'asked') { state = 'ask'; return; }
    // No task yet ("Hi, this is Sam Lee."): keep what they said (the name) and ask for the task.
    if (!result) { state = 'ask'; say(real ? 'Sorry, I missed that. What do you need me to do?' : `What would you like me to ask ${cfg.businessName}?`); return; }
    draft = result;
    state = 'confirm';
    readBack();
  }

  socket.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'setup') {
      from = msg.from;
      // A follow-up on HoldPilot's own result call: the caller is the person that job belongs to
      // (checked by the job's token), and what they said to "anything else?" is their first turn.
      const p = msg.customParameters || {};
      let firstRequest = null;
      if (p.afterJob) {
        const prev = jobs.get(p.afterJob);
        if (prev && prev.token === p.afterToken) { from = prev.userNumber; firstRequest = String(p.request || '').trim() || null; }
      }
      if (firstRequest) setTimeout(() => { if (state !== 'closed') queue(firstRequest); }, 0);
      real = isOwner(from, cfg);
      if (real) {
        realIntake = createRealIntake({
          cfg, brain, places, log, say,
          endWith: (t) => { state = 'closed'; say(t); endAfter(t); },
          startCall: (draft) => {
            if (jobs.realCallsToday() >= cfg.realCallsPerDay) {
              const t = "You've reached today's limit for real calls. Please try again tomorrow.";
              state = 'closed'; say(t); endAfter(t); return;
            }
            state = 'closed';
            const job = jobs.create({ userNumber: from, ...draft });
            job.log('You', draft.task);
            const t = job.prefer !== 'bridge'
              ? "On it. You can hang up. I'll call you back with what they say."
              : "On it. You can hang up. I'll ring you when a person picks up.";
            say(t); endAfter(t);
            startBusinessCall(job, ctx).catch((err) => log.error(err));
          },
        });
      }
      if (!/^\+\d{8,15}$/.test(from || '')) {
        const t = "I can't see your number, so I couldn't call you back. Please call from a number with caller ID.";
        say(t); state = 'closed'; endAfter(t);
      } else if (!jobs.allowed(from, cfg.maxJobsPerCallerPerHour)) {
        const t = "You've reached the hourly limit. Please try again later.";
        say(t); state = 'closed'; endAfter(t);
      }
      return;
    }
    if (msg.type === 'interrupt') { log.info({ intakeInterrupted: msg.utteranceUntilInterrupt }, 'caller spoke over HoldPilot'); realIntake?.onInterrupt(msg.utteranceUntilInterrupt); return; }
    if (msg.type !== 'prompt' || !msg.last || state === 'closed') return;
    const text = (msg.voicePrompt || '').trim();
    if (text) queue(text);
  });

  socket.on('close', () => { if (bufTimer) clearTimeout(bufTimer); });
}

export async function startBusinessCall(job, ctx) {
  const { cfg, telephony } = ctx;
  const biz = job.business;
  if (!biz?.number) {
    job.outcome = { type: 'failed', reason: 'no phone number for the business' };
    return finalize(job, ctx);
  }
  // Final check right before dialing: only demo or looked-up numbers that pass the safety rules.
  const why = biz.real ? checkBusinessNumber(biz.number, cfg) : (biz.number === cfg.businessNumber ? null : 'it is not the demo number');
  if (why) {
    job.outcome = { type: 'failed', reason: `HoldPilot won't call that number because ${why}` };
    return finalize(job, ctx);
  }
  try {
    job.businessCallSid = await telephony.placeCall({
      to: biz.number,
      twiml: businessTwiml(cfg, job),
      statusCallback: httpUrl(cfg, `/voice/business-status?job=${job.id}&t=${job.token}`),
    });
    job.log('system', `Calling ${biz.name}${biz.real ? ` (${biz.address}, ${biz.number})` : ''}.`);
  } catch (err) {
    job.outcome = { type: 'failed', reason: `the call to ${biz.name} could not be placed` };
    job.log('system', `placeCall failed: ${err.message}`);
    await finalize(job, ctx);
  }
}
