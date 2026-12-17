import { checkBusinessNumber } from '../safety.js';

// The owner's conversation with HoldPilot about a real business.
// One structured request is kept and updated turn by turn; the caller's words are never
// glued together into the task. The business is looked up once and only again if the
// caller changes it. Simple facts (today's hours) are answered from the lookup, no call needed.

const NEEDS_NAME = /order|appointment|reservation|booking|account|bill|invoice|prescription|refill|delivery|claim|policy|cancel|reschedul|refund|status|pick ?up|confirm/i;
// Questions (price, stock, whether they do X) default to "get the answer and call me": nobody wants
// to be put on the line to hear a price. Tasks that need the person (book, change, cancel) default to joining.
const INFO_TASK = /\b(find out|ask|check|see (if|whether)|how much|price|cost|in stock|available|availability|do they (have|carry|sell|take|accept)|whether|what (is|are|kind|size|time))\b/i;
const NEEDS_PERSON = /\b(book|schedul|reschedul|appointment|reservation|cancel|change|order|refund|pay|dispute|return|complain)/i;
const CONNECT_ME = /\b(put me (through|on)|connect me|transfer me|patch me|talk to (them|someone|a person) myself|i('ll| will) (talk|speak) to them)\b/i;
const STORE_WORDS = /\b(store|location|branch|address|wrong (one|place)|different (one|place)|other (one|place)|not that one)\b/i;
const BARE_NO = /^(no|nope|nah|no[,.]? (that'?s )?(not|wrong)( right)?|that'?s (not right|wrong))[.!]?$/i;
// "Handle it, don't ring me": HoldPilot finishes the task itself and calls back with the result.
const HANDLE_IT = /\b(handle it|do it yourself|take care of it( yourself)?|you do it|without me|don'?t (connect|ring|put) me|i don'?t want to (be joined|join|be connected))\b/i;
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
  let connect = false;        // the caller asked to be put through
  let interrupted = false;    // the caller spoke over our last line, so they may not have heard it
  let handle = false;         // finish the task without ringing the caller in
  const facts = {};           // details the caller said HoldPilot may give (customer number, reference number)
  const reportMode = () => handle || req.callback || (!connect && INFO_TASK.test(req.task) && !NEEDS_PERSON.test(req.task));

  const shortAddress = (a) => (a || '').split(',')[0];
  const lookupFor = (r) => [r.business, r.location].filter(Boolean).join(' ');
  const tidy = (task) => (task || '').replace(/^just\s+/i, '').replace(/^(quote|price) (the|their) price/i, 'get $2 price').replace(/^quote\b/i, 'get').replace(/\bask (them|you) (if|whether)\b/i, 'ask $2');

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
    const plan = reportMode() ? 'call you back with what they say' : 'ring you when a person picks up';
    const labels = Object.keys(facts);
    const give = labels.length ? ` I'll give them your ${labels.join(' and ')} if they ask.` : '';
    if (readBackCount === 0) {
      const forWhom = req.name ? ` for ${req.name}` : '';
      say(`I found ${found.name} at ${shortAddress(found.address)}. I'll call them${forWhom} to ${req.task}, and ${plan}.${give} Is that right?`);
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
      prefer: reportMode() ? 'report' : 'bridge', // report: HoldPilot gets the answer and calls you with it
      business: found,
      facts: { ...facts },
    });
  }

  return {
    get state() { return state; },
    // The caller started talking over HoldPilot's last line.
    // Only counts if they cut in before most of the line was spoken; a "yes" over the last words is fine.
    onInterrupt(heard = '') { if (String(heard).length < lastLine.length * 0.7) interrupted = true; },

    async onTurn(text) {
      if (state === 'closed') return;
      const missedLast = interrupted;
      interrupted = false;
      if (CONNECT_ME.test(text)) connect = true;
      if (HANDLE_IT.test(text)) { handle = true; connect = false; }
      Object.assign(facts, brain.rules.factsFrom(text));
      // They missed the read-back: the next one is the full version, with the store's address.
      if (missedLast && state === 'confirm') readBackCount = 0;

      // First thing the caller says.
      if (!req) {
        const x = await brain.extractRequest(text);
        if (!x.business && !x.task) return say('Which business should I call, and what do you need from them?');
        req = { business: x.business, location: x.location, task: x.task === 'handle a request' ? '' : tidy(x.task), name: x.name, callback: x.callback };
        return advance();
      }

      // Answer to "which part should I change?"
      if (state === 'whichPart') {
        if (STORE_WORDS.test(text) && !/\b(on|at|in) [A-Z0-9]/.test(text)) {
          const next = candidates.shift();
          if (next) { found = next; readBackCount = 0; state = 'confirm'; return say(`How about ${next.name} at ${shortAddress(next.address)}? Is that the one?`); }
          state = 'ask';
          return say('Which location should I call? A street or neighborhood helps.');
        }
        state = 'confirm';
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
        // They talked over the read-back, so they never heard what they're agreeing to. Say it again first.
        if (state === 'confirm' && missedLast) { readBackCount = 0; return readBack(); }
        if (state === 'confirm') return startJob();
        if (state === 'offerCall') {
          if (NEEDS_NAME.test(req.task) && !req.name) { state = 'askName'; return say(`What name is that under at ${found.name}?`); }
          return readBack();
        }
        return advance();
      }
      if (u.intent === 'no') {
        if (state === 'offerCall') return endWith('Okay, I won\'t call. Goodbye.');
        // A bare "no" to a read-back that has several parts: ask which part, don't guess it was the store.
        if (state === 'confirm' && BARE_NO.test(text.trim()) && !STORE_WORDS.test(text)) {
          state = 'whichPart';
          return say(reportMode()
            ? `Okay. Is it the store that's wrong, or what I should ask?`
            : `Okay. Is it the store that's wrong, or would you rather I just get the answer and call you back?`);
        }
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
