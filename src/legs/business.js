import { userBriefTwiml } from '../twiml.js';
import { httpUrl } from '../config.js';
import { finalize } from '../receipt.js';

// HoldPilot's outbound call to the business.
// Phases: menu -> hold -> human -> (bridging -> bridged | ask_callback) -> ended
// Which part of a store is most likely to know.
export function departmentFor(job) {
  const t = `${job.task || ''} ${job.summary || ''}`.toLowerCase();
  if (/tree|plant|garden|flower|mulch|soil|seed|wreath|poinsettia|shrub|grass/.test(t)) return 'the garden center';
  if (/lumber|plywood|wood|board|stud/.test(t)) return 'the lumber department';
  if (/paint|stain/.test(t)) return 'the paint department';
  if (/appliance|fridge|refrigerator|washer|dryer|stove|oven|dishwasher/.test(t)) return 'appliances';
  if (/pharmac|prescription/.test(t)) return 'the pharmacy';
  if (/cancel|refund|account|billing|contract|subscription|charge|invoice/.test(t)) return 'a customer service agent';
  return 'someone in the store who can check';
}

export function handleBusiness(socket, ctx) {
  const { cfg, jobs, brain, telephony, log } = ctx;
  const R = brain.rules;
  const send = (m) => socket.readyState === 1 && socket.send(JSON.stringify(m));
  const timers = new Set();
  const later = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; };

  let job = null;
  let phase = 'menu';
  let ended = false;
  let lastRepLine = '';
  let prevRepLine = '';
  let keepalives = 0;
  const menu = new Map(); // digit -> label, accumulated across prompts
  let lastSaid = '';
  let opening = null; // written by Claude while we wait on the menu and hold
  let openingAt = 0;
  let menuText = '';
  let menuBusy = false;
  let menuDirty = false;
  const biz = () => job.business || { name: cfg.businessName };
  // Rep speech arrives in fragments ("Thanks for holding, this is Maria." ... "How can I help?").
  // Collect fragments until the rep pauses, then act on the whole turn.
  let buf = [];
  let bufTimer = null;
  let nudgeTimer = null;
  let nudges = 0;
  let unanswered = '';   // what they've said that we haven't replied to yet
  let turnSeq = 0;
  let saidAt = 0;
  let saidUntil = 0;      // roughly when our last line finishes playing
  let bufStartedAt = 0;   // when the turn being collected started
  let unansweredSince = 0;
  const queue = (text, then) => {
    if (nudgeTimer) { clearTimeout(nudgeTimer); timers.delete(nudgeTimer); nudgeTimer = null; }
    if (!buf.length) bufStartedAt = Date.now();
    buf.push(text);
    if (bufTimer) { clearTimeout(bufTimer); timers.delete(bufTimer); }
    const flush = () => { bufTimer = null; const joined = buf.join(' '); buf = []; then(joined); };
    if (!cfg.turnSettleMs) return flush();
    const statementWait = job?.botRep ? Math.max(cfg.statementSettleMs || 0, cfg.botStatementSettleMs || 0) : (cfg.statementSettleMs || 0);
    const settle = /\?\s*$/.test(text) ? Math.min(300, cfg.turnSettleMs) : (phase === 'human' ? Math.max(cfg.turnSettleMs, statementWait) : cfg.turnSettleMs);
    bufTimer = later(flush, settle);
  };

  // Lines to a business are never cut off. Store phone assistants talk in bursts; with barge-in on,
  // their next burst stopped HoldPilot before one word played, and they kept saying "I didn't hear anything".
  const say = (text, { interruptible = false } = {}) => {
    lastSaid = text;
    saidAt = Date.now();
    saidUntil = saidAt + text.length * (cfg.speechMsPerChar || 0);
    const msg = { type: 'text', token: text, last: true };
    if (interruptible === false) msg.interruptible = false;
    send(msg);
    job.log('HoldPilot', text);
  };
  // The one-breath opening leaves out "the call is transcribed"; it rides on our next line instead.
  const sayNext = (text, opts) => {
    if (job.noticeDue && phase === 'human') { job.noticeDue = false; text = `${text} By the way, this call is transcribed.`; }
    say(text, opts);
  };
  const setPhase = (p) => { phase = p; job.setStatus(p); };
  const end = (reason, afterText = '') => {
    if (ended) return;
    ended = true;
    // Let the last sentence play before handing the call back to Twilio.
    later(() => send({ type: 'end', handoffData: JSON.stringify({ reason }) }), afterText.length * cfg.speechMsPerChar);
  };
  const finish = (outcome, text) => { job.outcome = outcome; if (text) say(text); end(outcome.type, text || ''); };
  const fail = (reason) => finish({ type: 'failed', reason });
  const them = () => (job.name === 'my client' ? 'my client' : job.name);
  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  // "cancel their order" -> "cancel the order": reads right from the business's side.
  const forBusiness = (summary) => summary.replace(/\btheir\b/gi, 'the');
  const addNeeds = (list = []) => { for (const n of list) if (!job.needs.includes(n)) job.needs.push(n); };

  function onSetup(msg) {
    const p = msg.customParameters || {};
    job = jobs.get(p.jobId);
    if (!job || job.token !== p.token) { job = null; socket.close(); return; }
    brain.openingLine?.(job).then((o) => { opening = o; }).catch(() => {});
    job.setStatus('menu');
    job.hooks.onUserJoined = () => {
      if (phase !== 'bridging' || ended) return false;
      setPhase('bridged');
      job.outcome = { type: 'bridged', lastRepLine };
      ended = true;
      send({ type: 'end', handoffData: JSON.stringify({ reason: 'bridge' }) });
      return true;
    };
    job.hooks.onUserUnavailable = () => { if (phase === 'bridging' && !ended) askCallback(); };
    const maxHold = job.business?.real ? cfg.realMaxHoldSeconds : cfg.maxHoldSeconds;
    later(() => {
      if (phase === 'menu' || phase === 'hold') fail(`nobody answered within ${Math.round(maxHold / 60)} minutes`);
    }, maxHold * 1000);
  }

  // A store's phone bot rarely has the answer (trees on the lot aren't in its search), but it can
  // usually put us through to a person. Ask for one straight away, and don't argue with the bot.
  function viaPerson(action, heard) {
    if (!job.botRep || action.picked || action.facts || ['transfer', 'hold', 'wait', 'bridge', 'callback', 'ask_callback'].includes(action.type)) return action;
    if (/\$\s?\d|\d+\s*(dollars|bucks)|\bfor \d{2,4}(\.\d\d)?\b/i.test(heard)) return action; // it gave a price
    if ((job.personAsks || 0) < 2) {
      job.personAsks = (job.personAsks || 0) + 1;
      return { type: 'say', text: job.personAsks === 1
        ? (departmentFor(job) === 'a customer service agent' ? 'Could you connect me to a customer service agent, please?' : `Could you connect me to ${departmentFor(job)}, or a store associate, please?`)
        : `I'd like to speak with a person, please. Can you transfer me to ${departmentFor(job)}?` };
    }
    // Asked twice in plain words and still a bot: try what phone menus listen for, then 0.
    if ((job.personAsks || 0) < 4) {
      job.personAsks += 1;
      return job.personAsks === 3 ? { type: 'say', text: 'Representative.' } : { type: 'press', digits: '0' };
    }
    if (job.botSince && Date.now() - job.botSince > cfg.botGiveUpMs) {
      return { type: 'done', answer: "Their phone assistant couldn't find it and didn't connect me to a person." };
    }
    return action;
  }

  function toHuman(text) {
    setPhase('human');
    // Already introduced to this party (no transfer since): don't say the whole opening again,
    // just answer what they said. A phone bot's yes/no step and its next prompt are one party.
    // Someone coming back from hold with the answer ("Oh, the big ones are $89") already heard our
    // question: answer them rather than start over.
    if (job.introduced && (job.introducedAt === (job.transfers || 0) || /\$\s?\d/.test(text))) {
      respond(text).catch((err) => log.error(err));
      return;
    }
    job.introduced = true;
    job.introducedAt = job.transfers || 0;
    job.repName = R.repName(text) || job.repName;
    lastRepLine = text;
    const hi = job.repName ? `Hi ${job.repName}` : 'Hi';
    const who = job.name === 'my client' ? 'a customer' : job.name;
    // Written ahead of time (during the menu and hold), so there is no model round trip
    // between "how can I help" and our first word. Short and plain, because people hang up on
    // long robotic openings. Real businesses also hear that the call is transcribed.
    const notice = job.business?.real ? ' The call is transcribed.' : '';
    // The written line must not greet again ("..., I'm an AI assistant calling for a customer. Hi, do you...").
    const clean = opening && opening
      .replace(/([.!?]\s+)(?:hi|hello|hey)(?: there)?[,!.]?\s+(\w)/i, (_, p, c) => p + c.toUpperCase())
      .replace(/^(?:hi|hello|hey)(?: there)?[,!.]?\s+/i, '');
    // "Hi Assim, how much is…": the written line's first word follows the greeting in lower case.
    const lead = clean && !/^I\b|^I'm\b/.test(clean) ? clean[0].toLowerCase() + clean.slice(1) : clean;
    const line = lead
      ? `${hi}, ${lead}`
      : `${hi}, quick question, I'm an AI assistant calling for ${who}. They'd like to ${forBusiness(job.summary)}.${notice}`;
    // Not interruptible: a "Hello?" from the other end must not cut it off after two words.
    say(line, { interruptible: false });
    if (lead && notice) job.noticeDue = true;
    openingAt = Date.now();
    job.openingAt = openingAt;
  }

  function startBridge() {
    setPhase('bridging');
    say(`One moment please. I'm bringing ${them()} onto the line for that.`);
    const who = job.repName || 'a representative';
    // Short: you have seconds to say yes. What they need, not what they said.
    const needs = job.needs.filter((n) => n !== 'an answer to their question');
    job.briefing = `HoldPilot here. ${cap(who)} from ${biz().name} is on the line${needs.length ? ` and needs your ${needs.join(' and ')}` : ' and needs you'}.`;
    telephony.placeCall({
      to: job.userNumber,
      twiml: userBriefTwiml(cfg, job),
      statusCallback: httpUrl(cfg, `/voice/user-status?job=${job.id}&t=${job.token}`),
      timeout: cfg.joinTimeoutSeconds, // how long your phone rings
    }).then((sid) => { job.userCallSid = sid; job.log('system', 'Ringing you with a briefing.'); })
      .catch((err) => { job.log('system', `Could not ring the user: ${err.message}`); job.hooks.onUserUnavailable(); });
    const wait = cfg.joinTimeoutSeconds * 1000 + job.briefing.length * cfg.speechMsPerChar + 8000;
    later(() => job.hooks.onUserUnavailable(), wait);
  }

  function askCallback() {
    setPhase('ask_callback');
    say(`${cap(them())} can't join the call right now. Could someone call them back at ${R.spokenNumber(job.userNumber)}? When should they expect the call?`);
  }

  const confirmCallback = (when) =>
    finish({ type: 'callback', when }, `Thank you. I'll let them know to expect your call ${when}. Goodbye.`);

  async function onUtterance(text) {
    job.log(biz().name, text);
    job.lastHeardAt = Date.now();
    log.info({ job: job.id, phase, heard: text }, 'business line');
    // "I'm the store assistant" / "virtual assistant", heard at any point: a phone bot, not a person.
    if (/\b(store|virtual|automated|digital|ai) assistant\b/i.test(text) && !job.botRep) { job.botRep = true; job.botSince = Date.now(); }

    // They read back a detail we gave ("3 1 4 ... Is that correct?"): confirm it right away, in any phase.
    job.recentHeard = `${job.recentHeard || ''} ${text}`.slice(-200);
    if (/\b(correct|right)\?\s*$/i.test(text) && R.confirmsFact(job, job.recentHeard)) {
      job.recentHeard = '';
      unanswered = '';
      say('Yes, that is correct.');
      return;
    }
    // A voice menu asking for a spoken yes/no: answer "Yes." and nothing else, in any phase.
    // (The only ones we meet ask to consent to recording or whether you are already a customer.)
    if (R.isYesNoPrompt(text) && !/\bsay no\b/i.test(text.replace(/yes or no/i, '')) && !((phase === 'human' || phase === 'greeting') && /\?/.test(text))) {
      // A bare "yes or no?" right after we answered is the same question nagging, not a new one.
      const explicit = /\b(say|confirm with|answer|reply|respond with) yes\b/i.test(text);
      if (Date.now() - (job.lastYesAt || 0) < 4000 && (!explicit || text === job.lastYesText)) return;
      job.lastYesAt = Date.now();
      job.lastYesText = text;
      say('Yes.');
      if (phase === 'greeting' || phase === 'human') setPhase('menu');
      return;
    }
    if ((phase === 'menu' || phase === 'hold') && R.isBareThanks(text)) return;
    // The person put us back on hold (ad copy, "your call is important"): wait quietly, and whoever
    // picks up next gets the opening again.
    if (phase === 'human' && R.isRecording(text, biz().name)) {
      job.transfers = (job.transfers || 0) + 1;
      job.botRep = false;
      job.repName = null;
      unanswered = '';
      if (nudgeTimer) { clearTimeout(nudgeTimer); timers.delete(nudgeTimer); nudgeTimer = null; }
      job.log('system', 'Back on hold.');
      setPhase('hold');
      return;
    }
    // A phone bot asking for the customer number before it lets us through: give it, if we have it.
    if (phase === 'menu' || phase === 'hold') {
      const fact = R.answerFromFacts(job, text);
      if (fact) { say(fact.text); return; }
    }
    if (phase === 'menu' || phase === 'hold') {
      const speechMenu = R.isSpeechMenu(text);
      // After a transfer, recordings ("Thank you for calling", "Please wait while we transfer your call")
      // play before anyone picks up. Only a real greeting ("How can I help?", "This is Pat") counts as a person.
      const afterTransfer = phase === 'hold' && job.transfers > 0 && !R.looksHuman(text) && R.classify(text) !== 'closed';
      const kind = speechMenu ? 'menu' : afterTransfer ? 'hold' : await brain.classify(text, phase);
      if (ended || (phase !== 'menu' && phase !== 'hold')) return;
      if (kind === 'closed') return fail(`${biz().name} is closed or went to voicemail ("${text.slice(0, 80)}")`);
      if (kind === 'menu') {
        const options = R.parseMenu(text);
        const looped = options.some((o) => menu.has(o.digit)) || (speechMenu && menuText.includes(text));
        for (const o of options) menu.set(o.digit, o.label);
        menuText = `${menuText} ${text}`.trim().slice(-600);
        if (menuBusy) { menuDirty = true; return; } // already deciding; re-decide with the new part
        menuBusy = true;
        let choice = null;
        do {
          menuDirty = false;
          const all = [...menu].map(([digit, label]) => ({ digit, label }));
          choice = await brain.chooseMenu(job, all, menuText, { looped });
        } while (!choice && menuDirty && !ended);
        menuBusy = false;
        if (ended || (phase !== 'menu' && phase !== 'hold')) return;
        // A menu that asks you to speak, and nothing better to say: ask for a person.
        if (!choice && speechMenu && looped) choice = { say: 'representative' };
        if (choice?.press) {
          send({ type: 'sendDigits', digits: choice.press });
          job.log('HoldPilot', `[pressed ${choice.press}${menu.get(choice.press) ? ` for ${menu.get(choice.press)}` : ''}]`);
        } else if (choice?.say) {
          say(choice.say);
        } else if (choice?.fail) {
          return fail('no option in the phone menu matched the task');
        } else {
          return; // wait for the rest of the menu
        }
        menu.clear();
        menuText = '';
        setPhase('hold');
        return;
      }
      if (kind === 'human' || (phase === 'hold' && (job.transfers > 0 ? R.looksHuman(text) : kind === 'unknown' && /\?\s*$|^hello\b/i.test(text)))) {
        setPhase('greeting');
        return queue(text, (whole) => { if (!ended) toHuman(whole); });
      }
      if (kind === 'hold') setPhase('hold');
      return; // hold messages, music fragments, greetings: stay silent
    }

    // We asked for a callback, but they're transferring us to someone else: wait quietly on hold,
    // and the next person gets the full opening (and another chance to bring the caller in).
    if (phase === 'ask_callback' && (R.classify(text) === 'hold' || /connecting you|transferr?ing you|please hold|next available/i.test(text))) {
      job.transfers = (job.transfers || 0) + 1;
      job.botRep = false;
      setPhase('hold');
      return;
    }
    if (phase === 'greeting') return queue(text, (whole) => { if (!ended) toHuman(whole); });
    return queue(text, (whole) => respond(whole).catch((err) => log.error(err)));
  }

  async function respond(text) {
    if (ended) return;
    if (phase === 'human') {
      prevRepLine = lastRepLine;
      lastRepLine = text;
      job.repName = job.repName || R.repName(text);
      // Decide on everything they've said since our last reply, and drop this decision if they
      // say more while we're deciding: one reply to the whole turn, not one per piece.
      if (!unanswered) unansweredSince = bufStartedAt || Date.now();
      unanswered = unanswered ? `${unanswered} ${text}` : text;
      const mySeq = ++turnSeq;
      const heard = unanswered;
      const action = viaPerson(await brain.decideHuman(job, heard), heard);
      if (ended || phase !== 'human' || mySeq !== turnSeq) return;
      if (action.type !== 'wait') unanswered = '';
      // They started this while our last line was still playing: it isn't a reply to it, and our
      // line already covers the request. Let them answer it before we talk again.
      const overlapped = unansweredSince <= saidUntil && unansweredSince >= saidAt - 2500;
      if (action.type === 'say' && !action.facts && overlapped) return;
      // Nor do we hang up on words that started while we were still asking: give them the chance to answer.
      if ((action.type === 'done' || action.type === 'giveup') && overlapped && !/\$\s?\d|\d+\s*(dollars|bucks)/i.test(heard)) return;
      switch (action.type) {
        case 'wait':
          // If they go quiet after "let me look", check in once rather than sit in silence forever.
          if (cfg.nudgeAfterMs && nudges < 1) {
            if (nudgeTimer) { clearTimeout(nudgeTimer); timers.delete(nudgeTimer); }
            nudgeTimer = later(() => {
              nudgeTimer = null;
              if (ended || phase !== 'human') return;
              nudges += 1;
              say(`Are you still there? I'm just looking to ${forBusiness(job.summary)}.`);
            }, job.botRep ? Math.max(cfg.nudgeAfterMs, 30000) : cfg.nudgeAfterMs);
          }
          return;
        case 'say':
          // "How can I help?" arriving right after our opening was said over it, not a new question.
          if (Date.now() - openingAt < 8000 && /(how|can|may) (can |may )?I help|what can I do for you/i.test(text) && !/\?.*\?/.test(text)) return undefined;
          // Never repeat ourselves word for word; if we'd have to, the client is needed.
          if (action.text === lastSaid) {
            addNeeds(['an answer to their question']);
            if (job.prefer === 'report') return finish({ type: 'answer', answer: `They couldn't answer: ${text}` }, 'Okay, thank you for your help. Goodbye.');
            return job.prefer === 'callback' ? askCallback() : startBridge();
          }
          return sayNext(action.text);
        case 'hold':
          // "Please hold" / "let me transfer you": wait quietly for the next person, then introduce again.
          job.log('system', 'They put the call on hold.');
          if (job.botRep) { job.transfers = (job.transfers || 0) + 1; job.botRep = false; } // the bot is passing us on
          if (nudgeTimer) { clearTimeout(nudgeTimer); timers.delete(nudgeTimer); nudgeTimer = null; }
          job.repName = null;
          return setPhase('hold');
        case 'press':
          send({ type: 'sendDigits', digits: action.digits });
          job.log('HoldPilot', `[pressed ${action.digits}]`);
          return undefined;
        case 'transfer':
          // Go with their transfer and wait for the next person like we waited on hold.
          job.transfers = (job.transfers || 0) + 1;
          job.botRep = false;
          job.log('system', 'Accepting their transfer.');
          say('Yes, please. Thank you.');
          job.repName = null;
          return setPhase('hold');
        case 'bridge': addNeeds(action.needs || R.needsFrom(text)); return startBridge();
        case 'ask_callback': addNeeds(action.needs || R.needsFrom(text)); return askCallback();
        case 'callback': return confirmCallback(action.when);
        case 'giveup':
          addNeeds(action.needs);
          return finish({ type: 'answer', answer: `They need ${job.needs.join(', ') || 'more details'} from you before they can help.` }, "Okay, I'll pass that along. Thank you. Goodbye.");
        case 'done':
          return finish({ type: 'answer', answer: action.answer || prevRepLine || text }, 'Thank you, that is everything I needed. Goodbye.');
        default: return;
      }
    }

    if (phase === 'bridging') {
      const d = R.decideWhileBridging(text);
      if (d.type === 'ask_callback') return askCallback();
      if (d.type === 'keepalive' && keepalives < 2) { keepalives += 1; say("Thanks for your patience. They're joining now."); }
      return;
    }

    if (phase === 'ask_callback') {
      addNeeds(R.needsFrom(text));
      const d = R.decideAfterCallbackAsk(text);
      if (d.type === 'callback') return confirmCallback(d.when);
      if (d.type === 'done') return finish({ type: 'answer', answer: d.answer }, 'Understood. Thank you. Goodbye.');
      return say(d.text);
    }
  }

  socket.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'setup') return onSetup(msg);
    if (!job) return;
    if (msg.type === 'prompt' && msg.last && (msg.voicePrompt || '').trim() && !ended) {
      onUtterance(msg.voicePrompt.trim()).catch((err) => log.error(err));
    } else if (msg.type === 'interrupt') {
      job.log('system', `Rep spoke over HoldPilot after: "${msg.utteranceUntilInterrupt}"`);
    } else if (msg.type === 'error') {
      job.log('system', `Voice session error: ${msg.description}`);
    }
  });

  socket.on('close', () => {
    for (const t of timers) clearTimeout(t);
    if (!job || phase === 'bridged') return; // bridged calls finalize when the call completes
    // A person picked up, heard our opening and hung up without a word: try once more, a minute later.
    const hungUpOnUs = phase === 'human' && job.business?.real && !ended && job.openingAt
      && Date.now() - job.openingAt < (cfg.hangupWindowMs ?? 30000) && !(job.lastHeardAt > job.openingAt) && !job.retried;
    if (hungUpOnUs) {
      job.retried = true;
      job.retryPending = true;
      job.log('system', 'They hung up right after our opening. Trying once more in a minute.');
      Object.assign(job, { introduced: false, transfers: 0, botRep: false, botSince: null, personAsks: 0, repName: null, outcome: null, openingAt: null, noticeDue: false });
      setTimeout(() => {
        job.retryPending = false;
        import('./intake.js').then(({ startBusinessCall }) => startBusinessCall(job, ctx)).catch((err) => log.error(err));
      }, cfg.hangupRetryMs ?? 60000);
      return;
    }
    if (!job.outcome) job.outcome = { type: 'failed', reason: `the line dropped during: ${phase}` };
    // Normally the call-status webhook finalizes; this is the backup.
    setTimeout(() => finalize(job, ctx).catch((err) => log.error(err)), cfg.finalizeBackupMs ?? 4000);
  });
}
