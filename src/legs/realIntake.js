import { checkBusinessNumber } from '../safety.js';

// The owner's conversation with HoldPilot about a real business.
// One structured request is kept and updated turn by turn; the caller's words are never
// glued together into the task. The business is looked up once and only again if the
// caller changes it. Simple facts (today's hours) are answered from the lookup, no call needed.

const NEEDS_NAME = /order|appointment|reservation|booking|account|bill|invoice|prescription|refill|delivery|claim|policy|cancel|reschedul|refund|status|pick ?up|confirm/i;
const HOURS_QUESTION = /\b(what time|hours|clos(e|es|ed|ing)|open(s|ing)?)\b/i;

export function createRealIntake({ cfg, brain, places, log, say: rawSay, endWith, startCall }) {
  let lastLine = '';
  const say = (t) => { if (t === lastLine) { log.info({ skippedRepeat: t }, 'not repeating'); return; } lastLine = t; rawSay(t); };
  let state = 'ask';
  let req = null; // { business, location, task, name, callback }
  let found = null; // the lookup result we are offering
  let lookupKey = '';
  let candidates = [];
  let readBackCount = 0;
  let hoursGiven = false;

  const shortAddress = (a) => (a || '').split(',')[0];
  const lookupFor = (r) => [r.business, r.location].filter(Boolean).join(' ');
  const tidy = (task) => (task || '').replace(/^just\s+/i, '').replace(/\bask (them|you) (if|whether)\b/i, 'ask $2');

  async function lookUp() {
    if (!found) say('One moment while I look that up.');
    let results = [];
    try {
      results = await places.search(lookupFor(req));
    } catch (err) {
      log.error(err);
      endWith("Sorry, the business lookup isn't working right now. Please try again in a few minutes.");
      return false;
    }
    results = results.filter((p) => {
      const why = checkBusinessNumber(p.number, cfg);
      if (why) log.info({ skipped: p.name, why }, 'lookup result not callable');
      return !why;
    });
    lookupKey = lookupFor(req).toLowerCase();
    if (!results.length) {
      found = null;
      state = 'ask';
      say(`I couldn't find a phone number for ${req.business}${req.location ? ` in ${req.location}` : ''}. What's the town or street?`);
      return false;
    }
    const same = found && results[0].id === found.id;
    found = { ...results[0], real: true };
    candidates = results.slice(1, 3).map((p) => ({ ...p, real: true }));
    // Same place as before (the caller just added the town): carry on, don't start over.
    if (!same) { readBackCount = 0; hoursGiven = false; }
    return true;
  }

  function readBack() {
    state = 'confirm';
    const plan = req.callback ? 'call you back with what they say' : 'ring you when a person picks up';
    if (readBackCount === 0) {
      const forWhom = req.name ? ` for ${req.name}` : '';
      say(`I found ${found.name} at ${shortAddress(found.address)}. I'll call them${forWhom} to ${req.task}, and ${plan}. Is that right?`);
    } else {
      say(`Okay. I'll call ${found.name} to ${req.task}, and ${plan}. Should I go ahead?`);
    }
    readBackCount += 1;
  }

  // Move the conversation forward from whatever we know now.
  async function advance() {
    if (!req.business) { state = 'ask'; return say('Which business should I call, and what town is it in?'); }
    if (!req.task) { state = 'ask'; return say(`What do you need from ${req.business}?`); }
    if (!places) return endWith("Sorry, I can't look up businesses right now. Please try again later.");
    if (!found || lookupFor(req).toLowerCase() !== lookupKey) {
      if (!(await lookUp())) return undefined;
    }
    if (HOURS_QUESTION.test(req.task) && found.hoursToday && !hoursGiven) {
      hoursGiven = true;
      state = 'offerCall';
      return say(`${found.name} on ${shortAddress(found.address)} is listed as open ${found.hoursToday} today, according to Google. Do you still want me to call them?`);
    }
    if (NEEDS_NAME.test(req.task) && !req.name) {
      state = 'askName';
      return say(`What name is that under at ${found.name}?`);
    }
    return readBack();
  }

  function startJob() {
    state = 'closed';
    startCall({
      task: `${req.task} (${req.business}${req.location ? `, ${req.location}` : ''})`,
      summary: req.task,
      name: req.name || 'my client',
      prefer: req.callback ? 'report' : 'bridge', // report: HoldPilot gets the answer and calls you with it
      business: found,
    });
  }

  return {
    get state() { return state; },

    async onTurn(text) {
      if (state === 'closed') return;

      // First thing the caller says.
      if (!req) {
        const x = await brain.extractRequest(text);
        if (!x.business && !x.task) return say('Which business should I call, and what do you need from them?');
        req = { business: x.business, location: x.location, task: x.task === 'handle a request' ? '' : tidy(x.task), name: x.name, callback: x.callback };
        return advance();
      }

      // Answer to "what name is that under?"
      if (state === 'askName') {
        const short = text.replace(/^(it'?s|it is|under|the name is|name is|my name is)\s+/i, '').replace(/[.!]+$/, '').trim();
        if (short && short.split(/\s+/).length <= 4 && !/^(no|nope|never ?mind)$/i.test(short)) {
          req.name = short;
          return readBack();
        }
      }

      const before = { ...req };
      const u = await brain.updateRequest(req, text);
      log.info({ intent: u.intent }, 'caller reply understood as');

      if (u.intent === 'yes') {
        if (state === 'confirm') return startJob();
        if (state === 'offerCall') {
          if (NEEDS_NAME.test(req.task) && !req.name) { state = 'askName'; return say(`What name is that under at ${found.name}?`); }
          return readBack();
        }
        return advance();
      }
      if (u.intent === 'no') {
        if (state === 'offerCall') return endWith('Okay, I won\'t call. Goodbye.');
        const next = candidates.shift();
        if (state === 'confirm' && next) {
          found = next;
          readBackCount = 0;
          return say(`How about ${next.name} at ${shortAddress(next.address)}? Is that the one?`);
        }
        state = 'ask';
        return say('Okay. What should I change?');
      }
      if (u.intent === 'info_only') {
        if (found?.hoursToday && HOURS_QUESTION.test(`${req.task} ${text}`)) {
          return endWith(`${found.name} on ${shortAddress(found.address)} is listed as open ${found.hoursToday} today, according to Google. Goodbye.`);
        }
        state = state === 'offerCall' ? 'offerCall' : 'confirm';
        return say(`I can't look that up myself, but I can call ${found?.name || req.business} and ask. Should I?`);
      }
      if (u.intent === 'question') {
        return say(`I can call ${found?.name || req.business || 'a business'} for you and wait on hold. Should I go ahead?`);
      }

      // A change: update the request, then carry on from where that leaves us.
      req = { business: u.business, location: u.location, task: tidy(u.task), name: u.name, callback: u.callback };
      const businessChanged = lookupFor(req).toLowerCase() !== lookupFor(before).toLowerCase();
      if (businessChanged) lookupKey = ''; // look up again, but keep the old result to compare with
      if (req.task !== before.task) hoursGiven = false;
      return advance();
    },
  };
}
