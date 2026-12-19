// Deterministic language rules. They run first on every utterance (fast, no network)
// and are the full fallback when no LLM key is configured.

const WORD_DIGITS = { zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', star: '*', pound: '#' };

export function normalize(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}
// Speech-to-text may write "press two"; menus and times are easier to parse as digits.
function digits(text) {
  return normalize(text).replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine)\b/gi, (m) => WORD_DIGITS[m.toLowerCase()]);
}
// "their appointment" -> "your appointment", for anything said or texted to the user.
export function forUser(summary) {
  return String(summary || '').replace(/\btheir\b/gi, 'your').replace(/\bthem\b/gi, 'you').replace(/\bthey're\b/gi, "you're").replace(/\bthey are\b/gi, 'you are');
}

// "For billing, press 1. Press 2 for scheduling." -> [{label:'billing',digit:'1'}, ...]
export function parseMenu(text) {
  const t = digits(text);
  const options = [];
  const seen = new Set();
  const add = (label, digit) => {
    const d = WORD_DIGITS[digit.toLowerCase()] || digit;
    if (seen.has(d)) return;
    seen.add(d);
    // Without punctuation the capture can run long; the option is the last "for ..." clause.
    options.push({ label: label.split(/\b(?:for|to)\b/i).pop().trim().toLowerCase(), digit: d });
  };
  for (const m of t.matchAll(/(?:\bfor|\bto)\s+([^.;?!]+?),?\s+(?:please\s+)?press\s+(\d|star|pound)\b/gi)) add(m[1], m[2]);
  for (const m of t.matchAll(/press\s+(\d|star|pound)\s+(?:for|to)\s+([^.;?!,]+)/gi)) add(m[2], m[1]);
  for (const m of t.matchAll(/press\s+(\d|star|pound)\s+(?:at any time|now|anytime)\s*(?:to|for)?\s*([^.;?!]*)/gi)) add(m[2] || 'a person', m[1]);
  return options;
}

const TOPICS = [
  { key: 'scheduling', task: /resched|schedul|appointment|book|cancel|cleaning|visit|move my|checkup/i, label: /schedul|appointment|book/i },
  { key: 'billing', task: /bill|invoice|charge|payment|refund|balance/i, label: /bill|payment|account/i },
  { key: 'orders', task: /order|ship|deliver|track|package|return/i, label: /order|ship|track|deliver/i },
  { key: 'hours', task: /hours|open|close|location|address|directions/i, label: /hours|location|direction/i },
  { key: 'pharmacy', task: /prescription|refill|pharmac/i, label: /prescription|refill|pharmac/i },
];
const HUMAN_OPTION = /representative|operator|agent|someone|team member|associate|staff|store|a person|live person|all other|anything else|other (questions|inquiries)|front desk/i;

// Pick the menu option for this task. With allowFallback, settle for "representative".
const NEEDS_PERSON = /cancel|change|modify|complain|problem|issue|refund|status|where is|wrong|missing|speak to|talk to/i;

export function chooseOption(options, task, { allowFallback = false } = {}) {
  if (!options.length) return null;
  if (NEEDS_PERSON.test(task)) {
    const person = options.find((o) => HUMAN_OPTION.test(o.label));
    if (person && !options.some((o) => TOPICS.some((tp) => tp.task.test(task) && tp.label.test(o.label)))) return person.digit;
  }
  for (const topic of TOPICS) {
    if (!topic.task.test(task)) continue;
    const hit = options.find((o) => topic.label.test(o.label));
    if (hit) return hit.digit;
  }
  if (!allowFallback) return null;
  const human = options.find((o) => HUMAN_OPTION.test(o.label));
  return human ? human.digit : null;
}

const HOLD = /please wait while|transfer(ring)? (you|your call)|connecting you|introducing|try (it|one|them) today|did you know|be sure to|limited time|order online|our (new|premium)|may be (recorded|monitored)|please (hold|stay on the line|remain on the line|continue to hold)|your call is (very )?important|next available|all (of )?our .{0,30}(busy|helping|assisting)|estimated wait|in the order (it was|they were) received|thank you for (your patience|holding on)|may be (recorded|monitored)/i;
const HUMAN = /\bthis is [A-Z]?\w+|\b\w+ speaking\b|\bmy name is [A-Z]?\w+|how (can|may) I (help|assist)|(may|can) I (help|assist)|what can I do for you|how are you doing today|what can I do for you|thanks? (you )?for holding|who am I speaking|\bhello\?|are you there/i;

// Someone who already picked up puts you on hold or transfers you.
const HOLD_REQUEST = /\b(please (hold|wait while)|hold (on|please)|transfer(ring)? (you|your call)|connecting you( now)?|let me transfer|put you on (a brief )?hold|(a|my) (colleague|teammate|agent|specialist) will (take|help|be with)|i'?m connecting you)\b/i;
// Voice menus that take only a spoken yes/no: "Say yes if you are already a customer",
// "Please confirm with yes", "Please tell yes or no." A sentence back confuses them.
const YES_NO_PROMPT = /\b(say|answer|confirm with|reply|respond with|please (say|tell)) yes\b|\byes or no\b/i;
export const isYesNoPrompt = (t) => YES_NO_PROMPT.test(String(t || ''));
// A recording's "Thank you." is not someone picking up.
export const isBareThanks = (t) => /^(ok(ay)?[,.]? )?(thank you|thanks)( very much)?[.!]?$/i.test(String(t || '').trim());
// A person, not a recording: a greeting, a price said out loud, a short "oh"/"okay"/"yeah".
export const looksHuman = (t) => HUMAN.test(String(t || '')) || /\$\s?\d|^(hello|hi|hey|yes|yeah|yep|okay|ok|oh|um|so)\b/i.test(String(t || '').trim());

// Hold-line ad copy heard after someone answered: they've put us back on hold.
const RECORDING = /\b(did you know|apply now|join our team|careers\.|visit [\w.]+\.(com|org)|[\w-]+\.com\b|message and data rates|equal opportunity employer|we'?re all about|(is|are) committed to|how doers|your call is (very )?important|all (of )?our (representatives|associates|agents)|please (stay|remain) on the line|next available|thank you for (holding|your patience)|in the order (it was )?received)\b/i;
export function isRecording(text, bizName = '') {
  const t = String(text || '');
  if (looksHuman(t) || /\?\s*$/.test(t)) return false;
  if (RECORDING.test(t)) return true;
  // "At The Home Depot, we're..." / "The Home Depot is ...": the business talking about itself in a long sentence.
  const name = String(bizName).replace(/^the\s+/i, '').trim();
  return Boolean(name) && new RegExp(`\\b(at|the) ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(t) && t.split(/\s+/).length >= 7;
}

// What kind of thing just spoke on the business line?
const CLOSED = /(office|we) (is|are) (now |currently )?closed|outside (of )?(our )?(normal |regular )?(business|office) hours|our (business |office )?hours are|leave (us )?a (message|voicemail)|after the (tone|beep)|mailbox is full|no longer in service|has been disconnected|not a working number/i;

export function classify(text) {
  const t = normalize(text);
  if (!t) return 'unknown';
  if (CLOSED.test(t)) return 'closed';
  if (parseMenu(t).length) return 'menu';
  const human = HUMAN.test(t);
  // "Thanks for holding, this is Maria" contains both; a named person wins.
  if (human && /this is|speaking|my name is|(can|may) I (help|assist)|what can I do/i.test(t)) return 'human';
  if (HOLD.test(t)) return 'hold';
  if (human) return 'human';
  return 'unknown';
}

export function repName(text) {
  const m = /\b[Tt]his is ([A-Z][a-z]+)\b/.exec(text) || /\b([A-Z][a-z]+) speaking\b/.exec(text) || /\b[Mm]y name is ([A-Z][a-z]+)\b/.exec(text);
  return m ? m[1] : null;
}

const NEEDS = [
  [/date of birth|birth ?date|\bD\.?O\.?B\b/i, 'date of birth'],
  [/account number/i, 'account number'],
  [/order number/i, 'order number'],
  [/insurance|member id/i, 'insurance details'],
  [/last (4|four)|social security|\bSSN\b/i, 'identity verification'],
  [/card|payment/i, 'payment details'],
  [/zip code|address/i, 'address'],
  [/which (one|day|time|works|would)|what (day|time) works|would (they|he|she|you) (like|prefer)|does .{0,40} work/i, 'your choice of option'],
];
// Identity and payment details count only when they're asked of us. "Just put your credit card on
// there" is a cashier talking to a customer at the register, not a request for HoldPilot's card.
const ASKS_FOR = /\?|\b(can|could|may) (i|we) (get|have|grab|take)\b|\b(i|we)('ll| will| would)? need\b|\b(need|require)s? (the|your|his|her|their|a)\b|\bwhat('s| is) (the|your|his|her|their)\b|\b(give|provide|read|tell) (me|us)\b|\bplease (provide|give|confirm|tell|verify)\b|\bto (verify|confirm|pay|hold)\b|\brequired\b/i;
export function needsFrom(text) {
  const asked = ASKS_FOR.test(text);
  return NEEDS.filter(([re, label]) => re.test(text) && (asked || label === 'your choice of option')).map(([, label]) => label);
}

const WHEN = /(between [^.?!]+? and [^.?!,]+|(?:at|by|around|after|before) \d{1,2}(?::\d\d)?\s?(?:a\.?m\.?|p\.?m\.?|o'clock)?(?: (?:today|tomorrow|this (?:afternoon|morning|evening)))?|(?:later )?(?:today|this (?:afternoon|morning|evening))|tomorrow(?: (?:morning|afternoon|evening))?|within [^.?!,]+|in (?:the next |about )?\d+ (?:minutes?|hours?)|(?:on )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?: (?:morning|afternoon|evening))?)/i;
export function whenFrom(text) {
  const m = WHEN.exec(digits(text));
  return m ? m[1].trim() : null;
}

const CALLBACK = /call(ing)? (him|her|them|you|the patient|the customer) back|call ?back|give (him|her|them) a call|return (the|his|her|their) call/i;
const FILLER = /^(sure|okay|ok|alright|of course|certainly|no problem)[,.!]?$|let me (check|look|pull|see)|one (moment|second)|just a (sec|second|moment|minute)|bear with me|pull(ing)? (that|it|them) up|checking/i;
// Progress reports while they search ("I found several pine trees.") - the answer is still coming.
const PROGRESS = /^(ok(ay)?,? )?(i|we)('ve| have)? (found|see|have|got) (several|a few|some|multiple|a couple|many|two|three|\d+)\b[^?]*\.?$|\b(searching|looking (that|it|for that) up|let me (find|search|pull))\b/i;
// "Would you like me to connect you to the garden center?" - a person there may have the answer.
const TRANSFER_OFFER = /\b(would you like|do you want|want) (me to )?(connect|transfer|put) you (through )?to\b|\b(would you like|do you want|want) to be (connected|transferred|put through) to\b|\b(i can|let me) (connect|transfer) you to\b/i;
const BYE = /anything else|have a (good|great|nice)|good ?bye|\bbye\b|take care/i;
const WAIT_REFUSED = /can'?t (wait|hold)|cannot (wait|hold)|don'?t have time|need to (go|take another)|other (callers|patients|customers) waiting/i;

// Report mode: answer a "which one?" question ourselves and restate what we need.
export function reportNudge(job) {
  return `Any option is fine, whichever fits best. They'd just like to ${String(job.summary || '').replace(/\btheir\b/gi, 'the')}.`;
}

// Details the owner gave HoldPilot to share (customer number, a reference number, email).
// Asked for one of those, HoldPilot answers with it; anything else (card, PIN, date of birth) it never has.
const FACT_ASKS = [
  [/\b(customer|account|client) (number|id|i\.?d\.?)\b/i, ['customer number']],
  [/\b(cancell?ation|request|reference|confirmation|case|ticket|order) (request )?(number|id)\b/i, ['cancellation request number', 'reference number', 'order number']],
  [/\be-?mail\b/i, ['email']],
];
// What the owner says on the intake call: "my customer number is 314 736 537", "the order number is A-1234".
const FACT_SAYS = [
  [/\b(?:customer|account|client) (?:number|id|i\.?d\.?)\s*(?:is|:|it'?s)?\s*/i, 'customer number'],
  [/\bcancell?ation (?:request )?(?:number|id)\s*(?:is|:|it'?s)?\s*/i, 'cancellation request number'],
  [/\border (?:number|id)\s*(?:is|:|it'?s)?\s*/i, 'order number'],
  [/\b(?:reference|confirmation|case|ticket) (?:number|id)\s*(?:is|:|it'?s)?\s*/i, 'reference number'],
];
export function factsFrom(text) {
  const out = {};
  for (const [re, label] of FACT_SAYS) {
    const m = re.exec(String(text || ''));
    if (!m) continue;
    const rest = String(text).slice(m.index + m[0].length);
    const v = /^([A-Za-z]{0,3}[- ]?\d[\d -]{1,30}\d|[A-Za-z]{0,3}-?\d)/.exec(rest);
    if (v) out[label] = v[1].replace(/(\d) (?=\d)/g, '$1').replace(/\s+/g, '').toUpperCase();
  }
  return out;
}
export function spellOut(value) {
  const v = String(value || '');
  if (v.includes('@')) return v;
  return v.split('').map((c) => (c === '-' ? 'dash' : c)).filter((c) => c.trim()).join(' ');
}
// "3 1 4 7 3 6 5 3 7. Is that correct?" - they read back one of our details: confirm it (only if it matches).
export function confirmsFact(job, recent) {
  const facts = Object.values(job.facts || {}).map((v) => String(v).toLowerCase().replace(/[^a-z0-9]/g, '')).filter((v) => v.length >= 4);
  if (!facts.length || !/\b(is that|is this|did i get that|have i got that) (correct|right)\b/i.test(recent)) return false;
  const heard = String(recent).toLowerCase().replace(/[^a-z0-9]/g, '');
  return facts.some((f) => heard.includes(f));
}
export function answerFromFacts(job, text) {
  const facts = job.facts || {};
  const t = normalize(text);
  const said = (job.factsSaid ||= {});
  const parts = [];
  for (const [re, labels] of FACT_ASKS) {
    const label = labels.find((l) => facts[l]);
    if (!label || !re.test(t) || (said[label] || 0) >= 2) continue;
    said[label] = (said[label] || 0) + 1;
    parts.push(`The ${label} is ${spellOut(facts[label])}.`);
  }
  return parts.length ? { type: 'say', text: parts.join(' '), facts: true } : null;
}

// Decide the next move once a human rep is on the line.
// Returns { type: 'wait'|'say'|'bridge'|'ask_callback'|'callback'|'done', ... }
export function decideHuman(job, text) {
  const t = normalize(text);
  const needs = needsFrom(t);
  const when = whenFrom(t);

  const fact = answerFromFacts(job, t);
  if (fact) return fact;
  if (CALLBACK.test(t) && when) return { type: 'callback', when };
  if (TRANSFER_OFFER.test(t) && (job.transfers || 0) < 2) return { type: 'transfer', firm: true };
  if (HOLD_REQUEST.test(t) && !/\?\s*$/.test(t)) return { type: 'hold', firm: true };
  if (job.prefer === 'report' && needs.length) {
    const personal = needs.filter((n) => n !== 'your choice of option' && n !== 'an answer to their question');
    if (personal.length) return { type: 'giveup', needs: personal };
    return { type: 'say', text: reportNudge(job), soft: true };
  }
  if (needs.length) return { type: job.prefer === 'callback' ? 'ask_callback' : 'bridge', needs };
  if (/\b(name|who is this for|who are you calling for)\b.*\?/i.test(t)) return { type: 'say', text: `The name is ${job.name}.` };
  if (/(phone|number).*\?|best number/i.test(t)) return { type: 'say', text: `The best number is ${spokenNumber(job.userNumber)}.` };
  if (/how (can|may) I help|what can I do for you|what (is|was) (this|that) (about|regarding)|sorry,? (could|can) you (say|repeat)/i.test(t) && !needs.length) {
    return { type: 'say', text: job.name === 'my client' || !job.name ? `I'm an AI assistant calling for a customer. They'd like to ${String(job.summary || '').replace(/\btheir\b/gi, 'the')}.` : `I'm calling on behalf of ${job.name}. They'd like to ${job.summary}.` };
  }
  if (PROGRESS.test(t) && t.length < 90 && !/\$|\d+ ?(dollars|cents)/i.test(t)) return { type: 'wait', firm: true };
  if (FILLER.test(t) && t.length < 80) return { type: 'wait' };
  if (BYE.test(t) && t.length < 60) return { type: 'done', answer: null };
  if (/\?\s*$/.test(t)) {
    if (job.prefer === 'report') return { type: 'say', text: reportNudge(job), soft: true };
    return { type: job.prefer === 'callback' ? 'ask_callback' : 'bridge', needs: ['an answer to their question'], soft: true };
  }
  // A plain statement after our request is treated as the answer.
  return { type: 'done', answer: t, soft: true };
}

// While the user's phone is ringing.
export function decideWhileBridging(text) {
  const t = normalize(text);
  if (WAIT_REFUSED.test(t)) return { type: 'ask_callback' };
  if (/^(sure|okay|ok|alright|no problem|of course|i'?ll wait|take your time)\b/i.test(t) && t.length < 60) return { type: 'wait' };
  return { type: 'keepalive' };
}

// After we asked for a callback.
export function decideAfterCallbackAsk(text) {
  const t = normalize(text);
  const when = whenFrom(text);
  // "Is there a question today?" is not a callback time: it has to be a statement that they will call,
  // or a short answer to our "when?" ("Tomorrow at 3.").
  const agrees = CALLBACK.test(t) || /\b(will|'ll|can|could) (call|reach|contact|ring)\b/i.test(t) || t.length < 40;
  if (when && agrees && !/\?\s*$/.test(t)) return { type: 'callback', when };
  if (/\b(no|can'?t|cannot|unable|not able|don'?t do)\b/i.test(text)) return { type: 'done', answer: `No callback available. They said: ${normalize(text)}` };
  return { type: 'say', text: 'Thank you. Roughly what time should they expect the call?' };
}

// ---------- intake helpers ----------

export function extractName(text) {
  const m = /(?:[Ii]t'?s under|[Uu]nder(?: the name(?: of)?)?|[Nn]ame is|[Tt]his is)\s+([A-Z][a-zA-Z'-]+(?:\s[A-Z][a-zA-Z'-]+)?)/.exec(text);
  return m ? m[1] : null;
}

export function prefersCallback(text) {
  return /call ?back|call (me|us) back|(get|ring) back to me|let me know (what|if)|tell me what they say|don'?t (bridge|connect|ring|call|put) me|just text me|i can'?t talk|handle it/i.test(text);
}

// "…, and call me back with what they say" is how to report, not part of the task the business hears.
export function stripReportWish(task) {
  return String(task || '').replace(/[,;]?\s*(and|then)?\s*(call|ring|get back to) (me|them|him|her|us) back\b.*$/i, '').replace(/[,;]?\s*(and|then)?\s*(let (me|them) know|tell (me|them)) (what|if)\b.*$/i, '').trim();
}

// "I need to move my Thursday cleaning, under Alex" -> "move their Thursday cleaning"
export function summarizeTask(text) {
  let s = String(text || '').trim();
  s = s.replace(/[,.]?\s*(?:and\s+)?(?:[Ii]t'?s under|[Uu]nder(?: the name(?: of)?)?|[Tt]he name is|[Mm]y name is|[Tt]his is)\s+[A-Z][a-zA-Z'-]+(?:\s[A-Z][a-zA-Z'-]+)?\.?/g, '');
  s = s.replace(/[,.]?\s*(?:and\s+)?(?:just )?(?:get|ask for|have them give me) a call ?back[^.]*\.?/gi, '');
  s = s.replace(/[,.]?\s*(?:and\s+|but\s+)?(?:please\s+)?don'?t (?:ring|call|connect|bridge) me[^.]*\.?/gi, '');
  s = s.replace(/^(?:hi|hey|hello|yes|yeah)[,.!]?\s*/i, '');
  s = s.replace(/^(?:(?:can|could|would) you\s+)?(?:please\s+)?call(?:ing)?\s+(?:up\s+)?.+?(?:,\s*|\s+(?:and|to)\s+)/i, '');
  s = s.replace(/\?+$/, '');
  s = s.replace(/^(?:i(?:'d| would)? (?:need|want|like)(?: you)? to|can you|could you|please|i need you to|i need|i want)\s+/i, '');
  s = s.replace(/\bmy\b/gi, 'their').replace(/\bI'm\b/g, "they're").replace(/\bI am\b/g, 'they are').replace(/\bme\b/g, 'them');
  s = s.replace(/[.\s]+$/, '');
  return s ? s[0].toLowerCase() + s.slice(1) : 'handle a request';
}

export function isYes(text) {
  return /^(yes|yeah|yep|yup|correct|right|that'?s right|sure|ok|okay|sounds good|go ahead|do it|please do)\b/i.test(String(text).trim());
}
export function isNo(text) {
  return /^(no|nope|nah|wrong|that'?s wrong|not quite|incorrect)\b/i.test(String(text).trim());
}

export function spokenNumber(e164) {
  const d = String(e164 || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (d.length !== 10) return d.split('').join(' ');
  return `${d.slice(0, 3).split('').join(' ')}, ${d.slice(3, 6).split('').join(' ')}, ${d.slice(6).split('').join(' ')}`;
}

// "Call Riverside Dental in Weehawken and move my cleaning" -> business + location.
// Used when no LLM is configured; the LLM extraction is better.
export function extractBusiness(text) {
  const t = normalize(text);
  const m = /\bcall(?:ing)?\s+(?:up\s+)?(?:the\s+)?(.+?)(?:\s+(?:in|on|at|near|over in|out in)\s+([A-Z][\w .'-]+?))?(?:\s+(?:to|and|for|about|because)\b|[,.?!]|$)/i.exec(t);
  if (!m) return null;
  const business = m[1].replace(/\b(for me|please|my|our)\b/gi, '').trim();
  if (!business || business.split(' ').length > 8) return null;
  if (/^(me|us|him|her|them|you|back|it)\b/i.test(business)) return null; // "call me back"
  return { business, location: (m[2] || '').trim() };
}

// Menus that want you to speak: "Please say billing or appointments", "tell me why you're calling".
export function isSpeechMenu(text) {
  return /\b(please )?say ["']?[a-z]+|\byou can say\b|tell me (briefly |in a few words )?(what|why|how)|briefly (describe|tell)|what are you calling about|how can (i|we) direct your call/i.test(normalize(text))
    && !/\b(this is|speaking)\b/i.test(text);
}

