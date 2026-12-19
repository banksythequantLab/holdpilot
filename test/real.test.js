import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { buildApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createFakeTelephony } from '../src/telephony.js';
import { createJobStore } from '../src/jobs.js';
import { createBrain } from '../src/brain/index.js';
import { checkBusinessNumber } from '../src/safety.js';
import { toE164 } from '../src/places.js';
import { buildReceipt } from '../src/receipt.js';

const OWNER = '+19175550142';
const RIVERSIDE = { id: 'p1', name: 'Riverside Dental', address: '12 River Rd, Weehawken', number: '+12015550100' };
const RIVERSIDE2 = { id: 'p2', name: 'Riverside Dental Group', address: '400 Park Ave, Hoboken', number: '+12015550199' };

function fakePlaces(results) {
  const queries = [];
  return { queries, async search(q) { queries.push(q); return results; } };
}

async function harness({ env = {}, places = fakePlaces([RIVERSIDE, RIVERSIDE2]), llm = null, from = OWNER } = {}) {
  const cfg = loadConfig({
    PUBLIC_HOST: 'sim.local', HOLDPILOT_NUMBER: '+15550000001', BUSINESS_NUMBER: '+15550000002',
    OWNER_NUMBERS: `${OWNER},+19175550199`, VALIDATE_TWILIO: '0', SPEECH_MS_PER_CHAR: '0', TURN_SETTLE_MS: '0', ...env,
  });
  cfg.finalizeBackupMs = 20;
  const telephony = createFakeTelephony();
  const jobs = createJobStore();
  const brain = createBrain(cfg, { llm });
  const app = await buildApp({ cfg, telephony, jobs, brain, places });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));
  const open = async (path) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    const got = [];
    ws.on('message', (m) => got.push(JSON.parse(m.toString())));
    await new Promise((r) => ws.on('open', r));
    return { ws, got, send: (m) => ws.send(JSON.stringify(m)), prompt: (t) => ws.send(JSON.stringify({ type: 'prompt', voicePrompt: t, last: true })), said: () => got.filter((m) => m.type === 'text').map((m) => m.token) };
  };
  const post = async (path, form = {}) => (await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: new URLSearchParams(form) })).text();
  const intake = await open('/ws/intake');
  intake.send({ type: 'setup', from });
  return { app, cfg, telephony, jobs, places, settle, open, post, intake, close: async () => { intake.ws.close(); await app.close(); } };
}

test('owner: looks the business up, reads back name and address, dials the looked-up number', async () => {
  const h = await harness();
  h.intake.prompt("Call Riverside Dental in Weehawken and move my Thursday cleaning to next week. It's under Alex Rivera.");
  await h.settle();
  assert.equal(h.places.queries[0], 'Riverside Dental Weehawken');
  assert.match(h.intake.said().at(-1), /I found Riverside Dental at 12 River Rd\. I'll call them for Alex Rivera to move their Thursday cleaning to next week/);
  h.intake.prompt('Yes.');
  await h.settle();
  assert.equal(h.telephony.calls.length, 1);
  assert.equal(h.telephony.calls[0].to, '+12015550100', 'dials the number from the lookup');
  const job = h.jobs.all()[0];
  assert.equal(job.business.real, true);
  await h.close();
});

test('owner: "no" offers the next match instead of dialing the wrong place', async () => {
  const h = await harness();
  h.intake.prompt('Call Riverside Dental in Weehawken and move my cleaning to next week, under Alex Rivera.');
  await h.settle();
  h.intake.prompt('No.');
  await h.settle();
  assert.match(h.intake.said().at(-1), /Is it the store that's wrong/, 'a bare no asks which part');
  h.intake.prompt('The store.');
  await h.settle();
  assert.match(h.intake.said().at(-1), /How about Riverside Dental Group at 400 Park Ave\?/);
  h.intake.prompt('Yes.');
  await h.settle();
  assert.equal(h.telephony.calls[0].to, '+12015550199');
  await h.close();
});

test('owner: "no, wrong store" goes straight to the next match', async () => {
  const h = await harness();
  h.intake.prompt('Call Riverside Dental in Weehawken and move my cleaning to next week, under Alex Rivera.');
  await h.settle();
  h.intake.prompt('No, wrong store.');
  await h.settle();
  assert.match(h.intake.said().at(-1), /How about Riverside Dental Group at 400 Park Ave\?/);
  await h.close();
});

test('owner: asks which business when none was named', async () => {
  const h = await harness();
  h.intake.prompt('I need to move my cleaning to next week.');
  await h.settle();
  assert.match(h.intake.said().at(-1), /Which business should I call/);
  assert.equal(h.places.queries.length, 0);
  await h.close();
});

test('non-owner: always the demo clinic, never a lookup or a real number', async () => {
  const h = await harness({ from: '+13125550000' });
  h.intake.prompt('Call Riverside Dental in Weehawken and move my cleaning to next week, under Pat Lee.');
  await h.settle();
  assert.equal(h.places.queries.length, 0, 'no lookup for strangers');
  h.intake.prompt('Yes.');
  await h.settle();
  assert.equal(h.telephony.calls[0].to, '+15550000002', 'demo number only');
  await h.close();
});

test('lookup results with unsafe numbers are skipped', async () => {
  const h = await harness({ places: fakePlaces([{ ...RIVERSIDE, number: '+12019115555' }, { ...RIVERSIDE2, number: OWNER }]) });
  h.intake.prompt('Call Riverside Dental in Weehawken and move my cleaning, under Alex Rivera.');
  await h.settle();
  assert.match(h.intake.said().at(-1), /couldn't find a phone number/);
  await h.close();
});

test('daily cap on real calls', async () => {
  const h = await harness({ env: { REAL_CALLS_PER_DAY: '0' } });
  h.intake.prompt('Call Riverside Dental in Weehawken and move my cleaning, under Alex Rivera.');
  await h.settle();
  h.intake.prompt('Yes.');
  await h.settle();
  assert.equal(h.telephony.calls.length, 0);
  assert.match(h.intake.said().at(-1), /today's limit/);
  await h.close();
});

test('safety rules for dialed numbers', () => {
  const cfg = loadConfig({ HOLDPILOT_NUMBER: '+15550000001', BUSINESS_NUMBER: '+15550000002', OWNER_NUMBERS: OWNER });
  assert.equal(checkBusinessNumber('+12015550100', cfg), null);
  assert.match(checkBusinessNumber('+12019115555', cfg), /service/);
  assert.match(checkBusinessNumber('+19885551234', cfg), /crisis/);
  assert.match(checkBusinessNumber('+19005551234', cfg), /premium/);
  assert.match(checkBusinessNumber(OWNER, cfg), /our own/);
  assert.match(checkBusinessNumber('+442071234567', cfg), /not a US/);
  assert.equal(toE164('+1 201-555-0100'), '+12015550100');
  assert.equal(toE164('(201) 555-0100'), '+12015550100');
});

// ---- business leg in real mode ----
async function realBusinessLeg(h, { prefer = 'bridge' } = {}) {
  const job = h.jobs.create({ userNumber: OWNER, task: 'move my cleaning', summary: 'move their cleaning to next week', name: 'Alex Rivera', prefer, business: { ...RIVERSIDE, real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(30);
  return { job, leg };
}

test('real call: a closed / voicemail message ends the call and says why', async () => {
  const h = await harness();
  const { job, leg } = await realBusinessLeg(h);
  leg.prompt('Thank you for calling. Our office is currently closed. Please leave a message after the tone.');
  await h.settle();
  assert.equal(job.outcome.type, 'failed');
  assert.match(job.outcome.reason, /closed or went to voicemail/);
  assert.equal(leg.got.filter((m) => m.type === 'text').length, 0, 'never speaks into a voicemail');
  leg.ws.close(); await h.close();
});

test('real call: speech menu answered by Claude\'s choice', async () => {
  const llm = { chooseMenu: async () => ({ say: 'appointments' }), classifyLine: async () => null, decideHuman: async () => null, extractRequest: async () => null, summarizeTask: async () => null };
  const h = await harness({ llm });
  const { leg } = await realBusinessLeg(h);
  leg.prompt('Please tell me briefly what you are calling about.');
  await h.settle();
  assert.deepEqual(leg.said(), ['appointments']);
  leg.ws.close(); await h.close();
});

test('real call: Claude cannot override the identity rule', async () => {
  // Claude (fake) wants to say a date of birth; the rules still bring the client in.
  const llm = { decideHuman: async () => ({ type: 'say', text: 'It is January 1st 1980.' }), chooseMenu: async () => null, classifyLine: async () => null, extractRequest: async () => null, summarizeTask: async () => null };
  const h = await harness({ llm });
  const { job, leg } = await realBusinessLeg(h);
  leg.prompt('Thanks for calling, this is Dana. How can I help?');
  await h.settle();
  leg.prompt("Sure, what's the patient's date of birth?");
  await h.settle();
  assert.ok(!leg.said().some((t) => /1980/.test(t)), 'never says an identity detail');
  assert.equal(h.telephony.calls.at(-1).to, OWNER, 'rings the client instead');
  assert.ok(job.needs.includes('date of birth'));
  leg.ws.close(); await h.close();
});

test('real call: opening includes the transcription notice; receipt names the real business', async () => {
  const h = await harness();
  const { job, leg } = await realBusinessLeg(h);
  leg.prompt('Thanks for holding, this is Dana. How can I help you?');
  await h.settle();
  assert.match(leg.said()[0], /^Hi Dana, quick question, I'm an AI assistant calling for Alex Rivera. They'd like to move the cleaning to next week\. The call is transcribed\.$/);
  job.outcome = { type: 'callback', when: 'after 3 today' };
  assert.match(buildReceipt(job, h.cfg), /Dana at Riverside Dental will call you back after 3 today/);
  leg.ws.close(); await h.close();
});

test('owner: asks for the name before calling a real business', async () => {
  const h = await harness();
  h.intake.prompt("Call Domino's in Union City and cancel my order.");
  await h.settle();
  assert.match(h.intake.said().at(-1), /What name is that under at Riverside Dental\?/);
  h.intake.prompt('Alex Rivera.');
  await h.settle();
  assert.match(h.intake.said().at(-1), /I'll call them for Alex Rivera to cancel their order/);
  assert.equal(h.places.queries.length, 1, 'looked up once, not again after the name');
  await h.close();
});

// ---- replay of the T.J. Maxx call (Dec 9) ----
const TJ = { id: 't1', name: 'T.J. Maxx', address: '21 Mill Creek Dr, Secaucus', number: '+12018670200', hoursToday: '9:30 AM – 9:30 PM' };

test('hours question: answered from the lookup, no name asked, no call unless wanted', async () => {
  const h = await harness({ places: fakePlaces([TJ]) });
  h.intake.prompt('Can you call TJ Maxx in Secaucus and find out what time they close tonight?');
  await h.settle();
  const said = h.intake.said();
  assert.ok(!said.some((t) => /What name/.test(t)), 'no name needed for store hours');
  assert.match(said.at(-1), /T\.J\. Maxx on 21 Mill Creek Dr is listed as open 9:30 AM – 9:30 PM today, according to Google\. Do you still want me to call them\?/);
  h.intake.prompt('No.');
  await h.settle();
  assert.match(h.intake.said().at(-1), /won't call/);
  assert.equal(h.telephony.calls.length, 0);
  await h.close();
});

test('"just give me the time" ends with the answer, no call', async () => {
  const h = await harness({ places: fakePlaces([TJ]) });
  h.intake.prompt('Call TJ Maxx in Secaucus and find out what time they close tonight.');
  await h.settle();
  h.intake.prompt('Just give me the time.');
  await h.settle();
  assert.match(h.intake.said().at(-1), /open 9:30 AM – 9:30 PM today.*Goodbye/);
  assert.equal(h.telephony.calls.length, 0);
  await h.close();
});

test('corrections update the request instead of being glued onto it, and nothing repeats in full', async () => {
  const h = await harness();
  h.intake.prompt('Call Riverside Dental and move my cleaning to next week, under Alex Rivera.');
  await h.settle();
  h.intake.prompt('In Weehawken, New Jersey.');
  await h.settle();
  const said = h.intake.said();
  assert.equal(h.places.queries.at(-1), 'Riverside Dental Weehawken, New Jersey', 'location added to the lookup');
  assert.ok(said.every((t) => !/In Weehawken, New Jersey\./.test(t)), 'caller words never pasted into the plan');
  assert.match(said.at(-1), /to move their cleaning to next week/);
  h.intake.prompt('Ask them about Tuesday instead.');
  await h.settle();
  assert.match(h.intake.said().at(-1), /^Okay\. I'll call Riverside Dental to ask them about Tuesday instead, and call you back with what they say\. Should I go ahead\?$/);
  assert.equal(h.places.queries.length, 2, 'no new lookup when only the task changed');
  h.intake.prompt('Yes.');
  await h.settle();
  assert.equal(h.telephony.calls.length, 1);
  await h.close();
});

test('adding the town after the read-back finds the same store and does not start over', async () => {
  const h = await harness({ places: fakePlaces([TJ]) });
  h.intake.prompt('Call TJ Maxx in Secaucus and find out what time they close tonight.');
  await h.settle();
  h.intake.prompt('Yes.');
  await h.settle();
  const before = h.intake.said().length;
  h.intake.prompt('In Secaucus, New Jersey.');
  await h.settle();
  const after = h.intake.said().slice(before);
  assert.equal(after.length, 1, 'one reply, no "one moment" and no second hours announcement');
  assert.match(after[0], /^Okay\. I'll call T\.J\. Maxx to find out what time they close tonight, and call you back with what they say\. Should I go ahead\?$/);
  await h.close();
});

// ---- replay of the T.J. Maxx coat call (Dec 9, 3:12 PM) ----
test('associate answers "May I help you?": quick, uncuttable, Claude-written opening', async () => {
  const llm = { openingLine: async () => "I'm an AI assistant calling for a customer. Do you have winter coats in stock?", decideHuman: async () => null, chooseMenu: async () => null, classifyLine: async () => null, extractRequest: async () => null, summarizeTask: async () => null };
  const h = await harness({ llm, env: { TURN_SETTLE_MS: '1000' } });
  const job = h.jobs.create({ userNumber: OWNER, task: 'ask if they have winter coats', summary: 'ask if they have winter coats in stock', name: 'my client', prefer: 'bridge', business: { ...TJ, real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(50);
  const t0 = Date.now();
  leg.prompt('Thank you for calling TJ Maxx. May I help you?');
  while (!leg.got.some((m) => m.type === 'text') && Date.now() - t0 < 2000) await h.settle(20);
  const first = leg.got.find((m) => m.type === 'text');
  assert.ok(Date.now() - t0 < 700, `answered in ${Date.now() - t0} ms, not after a long pause`);
  assert.equal(first.token, "Hi, I'm an AI assistant calling for a customer. Do you have winter coats in stock?");
  assert.equal(first.interruptible, false, 'a "Hello?" cannot cut the opening off');
  assert.ok(!/my client|just ask/i.test(first.token));
  leg.ws.close(); await h.close();
});

test('intake never says the exact same line twice in a row', async () => {
  const h = await harness({ places: fakePlaces([TJ]) });
  h.intake.prompt('Can you call TJ Maxx in Secaucus and ask if they have winter coats?');
  await h.settle();
  h.intake.prompt('Just ask them if there are coats in stock.');
  await h.settle();
  h.intake.prompt('Just ask them if there are coats in stock.');
  await h.settle();
  const said = h.intake.said();
  for (let i = 1; i < said.length; i += 1) assert.notEqual(said[i], said[i - 1], `repeated: ${said[i]}`);
  assert.ok(!said.some((t) => /to just ask/i.test(t)), 'no "just ask them" in the plan');
  await h.close();
});

// ---- replay of the Home Depot tree call (Dec 10, 2:48 PM) ----
test('"don\'t hand it back to me, just ask" switches to calling back with the answer', async () => {
  const llm = { updateRequest: async (cur, reply) => (/^(do it|yes)/i.test(reply) ? { ...cur, intent: 'yes' } : { ...cur, intent: 'change', callback: true }), extractRequest: async () => ({ business: 'Home Depot', location: '', task: 'find out what their tallest tree is and how much it costs', name: '', callback: false }), decideHuman: async () => null, chooseMenu: async () => null, classifyLine: async () => null, summarizeTask: async () => null };
  const HD = { id: 'h1', name: 'The Home Depot', address: '1055 Paterson Plank Rd, Secaucus', number: '+12012711200' };
  const h = await harness({ llm, places: fakePlaces([HD]) });
  h.intake.prompt('Can you please call Home Depot and find out what their tallest tree is and how much it costs?');
  await h.settle();
  h.intake.prompt("I don't need you to hand it back to me when the person picks up. Just ask the size and price.");
  await h.settle();
  assert.match(h.intake.said().at(-1), /and call you back with what they say\. Should I go ahead\?$/);
  h.intake.prompt('Do it.');
  await h.settle();
  assert.match(h.intake.said().at(-1), /I'll call you back with what they say/);
  assert.equal(h.jobs.all()[0].prefer, 'report');
  await h.close();
});

test('an answer from the business is read back to the caller by phone', async () => {
  const llm = { decideHuman: async () => ({ type: 'done', answer: 'The tallest tree is the 9 foot Grand Duchess balsam fir for $549.' }), openingLine: async () => "I'm an AI assistant calling for a customer. What is your tallest tree, and how much does it cost?", chooseMenu: async () => null, classifyLine: async () => null, extractRequest: async () => null, summarizeTask: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'tallest tree and price', summary: 'find out what their tallest tree is and how much it costs', name: 'my client', prefer: 'callback', business: { id: 'h1', name: 'The Home Depot', address: '1055 Paterson Plank Rd', number: '+12012711200', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt("Thank you for calling the Secaucus Home Depot. I'm the store assistant. How can I help?");
  await h.settle();
  leg.prompt('How can I help?');
  await h.settle();
  assert.equal(leg.said().filter((t) => /AI assistant/.test(t)).length, 1, 'introduces itself once');
  leg.prompt('The tallest option is the 9 foot Grand Duchess balsam fir for $549.');
  await h.settle();
  leg.ws.close();
  await h.settle(150);
  const report = h.telephony.calls.find((c) => c.to === OWNER);
  assert.ok(report, 'the caller is rung with the result');
  assert.match(report.twiml, /HoldPilot here, about your call to The Home Depot\. The tallest tree is the 9 foot Grand Duchess balsam fir for \$549\./);
  assert.match(report.twiml, /Again:/);
  await h.close();
});

// ---- replay of the Lowe's tree call (Dec 10, 5:08 PM) ----
const LOWES = { id: 'l1', name: "Lowe's Home Improvement", address: 'North Bergen', number: '+12013921230', real: true };
function lowesJob(h) {
  return h.jobs.create({ userNumber: OWNER, task: 'tallest pine tree and price', summary: 'get the price of their tallest pine tree', name: 'Alex', prefer: 'report', business: LOWES });
}
const quietLlm = { decideHuman: async () => null, openingLine: async () => null, chooseMenu: async () => null, classifyLine: async () => null, extractRequest: async () => null, summarizeTask: async () => null };

test('report mode: product questions are answered by HoldPilot, never a callback request or a transfer', async () => {
  const llm = { ...quietLlm, summarizeCall: async () => "Lowe's automated assistant couldn't give a price without an item or model number." };
  const h = await harness({ llm });
  const job = lowesJob(h);
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt("Hi, this is Sam at Lowe's. How can I help you today?");
  await h.settle();
  leg.prompt('Which size do you want, 6.5 or 7.5 feet? And do you want it pre-lit?');
  await h.settle();
  leg.prompt("I'm not able to look up prices without an item number or model number.");
  await h.settle();
  leg.ws.close();
  await h.settle(150);
  const all = leg.said().join(' | ');
  assert.doesNotMatch(all, /call (them|you|him|her) back|can't join/i, 'never asks the store for a callback');
  assert.ok(!h.telephony.calls.some((c) => /conference/i.test(c.twiml || '')), 'never bridges');
  assert.match(all, /Any option is fine/);
  const report = h.telephony.calls.find((c) => c.to === OWNER);
  assert.ok(report, 'the caller is rung with what was learned');
  assert.match(report.twiml, /couldn't give a price without an item or model number/);
  assert.doesNotMatch(report.twiml, /No callback available/);
  await h.close();
});

test('report mode: even if Claude says "bridge", HoldPilot ends and reports instead', async () => {
  const llm = { ...quietLlm, decideHuman: async () => ({ type: 'bridge', needs: ['an answer to their question'] }), summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = lowesJob(h);
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt('Thanks for calling Lowe\'s, this is Pat. What can I do for you?');
  await h.settle();
  leg.prompt('Do you want the Fraser fir or the balsam?');
  await h.settle();
  leg.ws.close();
  await h.settle(150);
  assert.notEqual(h.jobs.get(job.id).outcome.type, 'bridged');
  assert.doesNotMatch(leg.said().join(' '), /call (them|you) back/i);
  await h.close();
});

test('report mode: a request for the account number ends the call and tells the caller what they need', async () => {
  const llm = { ...quietLlm, summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = lowesJob(h);
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt("Lowe's, this is Pat, how can I help?");
  await h.settle();
  leg.prompt('I can help, I just need the account number first.');
  await h.settle();
  leg.ws.close();
  await h.settle(150);
  const report = h.telephony.calls.find((c) => c.to === OWNER);
  assert.ok(report);
  assert.match(report.twiml, /need account number from you/);
  await h.close();
});

test('texts are off unless SEND_SMS=1 (A2P not registered); the result still comes by phone', async () => {
  const llm = { decideHuman: async () => ({ type: 'done', answer: 'It is $89.98.' }), openingLine: async () => null, chooseMenu: async () => null, classifyLine: async () => null, extractRequest: async () => null, summarizeTask: async () => null, summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'price', summary: 'get the price of the tallest tree', name: 'Alex', prefer: 'report', business: { id: 'h1', name: 'The Home Depot', address: 'Secaucus', number: '+12012711200', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt('Home Depot, how can I help?');
  await h.settle();
  leg.prompt('It is $89.98.');
  await h.settle();
  leg.ws.close();
  await h.settle(150);
  assert.equal((h.telephony.sms || h.telephony.texts || []).length, 0, 'no text sent');
  assert.ok(h.telephony.calls.some((c) => c.to === OWNER), 'rung with the result');
  assert.ok(!job.transcript.some((l) => /texted/.test(l.text)), 'log does not claim a text was sent');
  await h.close();
});

// ---- replay of the Manhattan Home Depot call (Dec 11, 1:20 PM) ----
const HD_MIDTOWN = { id: 'hm', name: 'The Home Depot', address: '40 W 23rd St, New York', number: '+12129293199' };
const HD_EAST = { id: 'he', name: 'The Home Depot', address: '410 E 61st St, New York', number: '+12122090500' };

test('a price question defaults to "call you back with the answer", not ringing you in', async () => {
  const h = await harness({ places: fakePlaces([HD_MIDTOWN, HD_EAST]) });
  h.intake.prompt('Call the Home Depot in Manhattan and find out what their tallest pine tree for sale is and how much it costs.');
  await h.settle();
  assert.match(h.intake.said().at(-1), /and call you back with what they say\. Is that right\?$/);
  h.intake.prompt('Yes.');
  await h.settle();
  assert.equal(h.jobs.all()[0].prefer, 'report');
  assert.equal(h.telephony.calls[0].to, HD_MIDTOWN.number);
  await h.close();
});

test('asking to be put through keeps you on the line, even for a question', async () => {
  const h = await harness({ places: fakePlaces([HD_MIDTOWN, HD_EAST]) });
  h.intake.prompt('Call the Home Depot in Manhattan and ask if they have pine trees, and put me through when someone picks up.');
  await h.settle();
  assert.match(h.intake.said().at(-1), /ring you when a person picks up/);
  await h.close();
});

test('a "yes" to a read-back the caller talked over is not taken: it is read back again', async () => {
  const h = await harness({ places: fakePlaces([HD_MIDTOWN, HD_EAST]) });
  h.intake.prompt('Call the Home Depot in Manhattan and find out the price of their tallest pine tree.');
  await h.settle();
  const readBack = h.intake.said().at(-1);
  h.intake.send({ type: 'interrupt', utteranceUntilInterrupt: '' });
  h.intake.prompt('Just ask the questions.');
  await h.settle();
  assert.equal(h.telephony.calls.length, 0, 'no call yet: they never heard the read-back');
  assert.match(h.intake.said().at(-1), /The Home Depot at 40 W 23rd St/);
  h.intake.prompt('Yes.');
  await h.settle();
  assert.equal(h.telephony.calls[0].to, HD_MIDTOWN.number);
  assert.ok(readBack);
  await h.close();
});

test('a "yes" said over the last words of the read-back is fine', async () => {
  const h = await harness({ places: fakePlaces([HD_MIDTOWN, HD_EAST]) });
  h.intake.prompt('Call the Home Depot in Manhattan and find out the price of their tallest pine tree.');
  await h.settle();
  const readBack = h.intake.said().at(-1);
  h.intake.send({ type: 'interrupt', utteranceUntilInterrupt: readBack.slice(0, -10) });
  h.intake.prompt('Yes.');
  await h.settle();
  assert.equal(h.telephony.calls.length, 1);
  await h.close();
});

test('goes quiet after "let me look": HoldPilot checks in once, not repeatedly', async () => {
  const h = await harness({ llm: { ...quietLlm, summarizeCall: async () => null }, env: { NUDGE_AFTER_MS: '60' } });
  const job = h.jobs.create({ userNumber: OWNER, task: 'price', summary: 'get the price of the tallest pine tree', name: 'my client', prefer: 'report', business: { ...HD_EAST, real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt("Home Depot, this is Pat. How can I help?");
  await h.settle();
  leg.prompt('I found several pine trees.');
  await h.settle(300);
  const nudges = leg.said().filter((t) => /Are you still there\?/.test(t));
  assert.equal(nudges.length, 1);
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

// ---- replay of the Paramus Home Depot call (Dec 11, 4:22 PM) ----
test('store assistant offers the garden center: HoldPilot takes the transfer and asks the person there', async () => {
  const llm = { ...quietLlm, summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'tallest live tree price', summary: 'find out how much their tallest live tree costs', name: 'my client', prefer: 'report', business: { id: 'hp', name: 'The Home Depot', address: 'Paramus', number: '+12012623344', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt("Thank you for calling the Paramus Home Depot. I'm the store assistant. How can I help?");
  await h.settle();
  leg.prompt("Fresh cut trees are sold on the store's lot while supplies last, and I can't see how many are left. Would you like me to connect you to the garden center to check?");
  await h.settle();
  assert.match(leg.said().at(-1), /^Yes, please/);
  assert.equal(h.jobs.get(job.id).status, 'hold', 'waits for the next person like a hold');
  leg.prompt('Garden center, this is Mike. How can I help?');
  await h.settle();
  assert.match(leg.said().at(-1), /^Hi Mike, quick question, I'm an AI assistant calling for a customer/, 'introduces itself to the new person');
  leg.prompt('Our tallest Fraser fir on the lot is 9 feet, for $129.');
  await h.settle();
  leg.ws.close();
  await h.settle(150);
  const report = h.telephony.calls.find((c) => c.to === OWNER);
  assert.match(report.twiml, /9 feet, for \$129/);
  assert.doesNotMatch(leg.said().join(' '), /my client/);
  await h.close();
});

test('one voice: the live calls and the read-out calls use the same Google voice', async () => {
  const { intakeTwiml, businessTwiml, reportTwiml, userBriefTwiml } = await import('../src/twiml.js');
  const cfg = loadConfig({ PUBLIC_HOST: 'sim.local' });
  const job = { id: 'j1', token: 't', briefing: 'HoldPilot here.' };
  assert.match(intakeTwiml(cfg, { real: true }), /ttsProvider="Google" voice="en-US-Chirp3-HD-Aoede"/);
  assert.match(businessTwiml(cfg, job), /ttsProvider="Google" voice="en-US-Chirp3-HD-Aoede"/);
  assert.match(reportTwiml('It is $54.97.', cfg), /<Say voice="Google\.en-US-Chirp3-HD-Aoede" language="en-US">It is \$54\.97\.<\/Say>/);
  assert.match(userBriefTwiml(cfg, job), /voice="Google\.en-US-Chirp3-HD-Aoede"/);
});

// ---- replay of the Jersey City Home Depot call (Dec 11, 5:35 PM) ----
test('every line to a business is said whole (never cut off by their next burst)', async () => {
  const h = await harness({ llm: { ...quietLlm, summarizeCall: async () => null } });
  const job = h.jobs.create({ userNumber: OWNER, task: 'price', summary: 'get the price of the tallest pine tree', name: 'my client', prefer: 'report', business: { id: 'jc', name: 'The Home Depot', address: 'Jersey City', number: '+12019636513', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt("Thank you for calling the Holland Tunnel Home Depot. I'm the store assistant.");
  await h.settle();
  leg.prompt('How can I help?');
  await h.settle();
  leg.prompt('Could you specify the type, size, or whether you are looking for a live or artificial tree?');
  await h.settle();
  const texts = leg.got.filter((m) => m.type === 'text');
  assert.ok(texts.length >= 2);
  assert.ok(texts.every((m) => m.interruptible === false), 'no line can be cut off');
  assert.equal(h.jobs.get(job.id).botRep, true, 'recognised the store assistant as a phone bot');
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

// ---- replay of the Jersey City garden-center call (Dec 12, 3:35 PM) ----
test('"largest tree" answered with only a price: HoldPilot asks how big before hanging up', async () => {
  const llm = { ...quietLlm, decideHuman: async (job, t) => (/\d/.test(t) ? { type: 'done', answer: `It costs $${t.replace(/\D/g, '')}.` } : null), summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'cost of largest live tree', summary: 'ask about the cost of their largest live tree', name: 'my client', prefer: 'report', business: { id: 'jc', name: 'The Home Depot', address: 'Jersey City', number: '+12019636513', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt('Thank you for choosing Home Depot garden center. How may I help you?');
  await h.settle();
  leg.prompt('169.');
  await h.settle();
  assert.match(leg.said().at(-1), /how big is that one\?/);
  assert.equal(h.jobs.get(job.id).status, 'human', 'still on the line');
  leg.prompt("That's the 8 foot Fraser fir.");
  await h.settle();
  leg.ws.close();
  await h.settle(100);
  assert.notEqual(h.jobs.get(job.id).status, 'human');
  await h.close();
});

// ---- replay of the Clifton transfer (Dec 12, 4:41 PM) ----
test('after a transfer, recordings are hold; "please hold" waits quietly; the person who answers hears the AI disclosure', async () => {
  const llm = { ...quietLlm, classifyLine: async () => 'human', summarizeCall: async () => null };
  const h = await harness({ llm, env: { NUDGE_AFTER_MS: '80' } });
  const job = h.jobs.create({ userNumber: OWNER, task: 'price', summary: 'find out the cost of the largest live pine tree', name: 'my client', prefer: 'report', business: { id: 'cl', name: 'The Home Depot', address: 'Clifton', number: '+19734724600', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt("Thank you for calling the Clifton Home Depot. I'm the store assistant. How can I help?");
  await h.settle();
  leg.prompt('Would you like me to connect you to the garden center to check?');
  await h.settle();
  const before = leg.said().length;
  leg.prompt('Thank thank you for calling.');
  await h.settle();
  leg.prompt('Please wait while we transfer your call to the');
  await h.settle(200);
  assert.equal(leg.said().length, before, 'says nothing to recordings, and no "are you still there?"');
  leg.prompt('Thanks for calling Home Depot. How can I help you?');
  await h.settle();
  assert.match(leg.said().at(-1), /I'm an AI assistant calling for a customer/);
  leg.prompt('Yes. Home Depot. Please hold.');
  await h.settle(200);
  assert.equal(h.jobs.get(job.id).status, 'hold', '"please hold" puts HoldPilot back on hold quietly');
  assert.doesNotMatch(leg.said().at(-1), /still there/);
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

test('a missed result call is tried again, up to 3 times in all', async () => {
  const h = await harness({ env: { REPORT_RETRY_MS: '20' } });
  const job = h.jobs.create({ userNumber: OWNER, task: 'price', summary: 'get the price', name: 'my client', prefer: 'report', business: { id: 'x', name: 'The Home Depot', address: 'Clifton', number: '+19734724600', real: true } });
  job.outcome = { type: 'answer', answer: 'It is $169.' };
  job.spokenReport = 'HoldPilot here. It is $169.';
  const { placeReportCall } = await import('../src/receipt.js');
  await placeReportCall({ cfg: h.cfg, telephony: h.telephony }, job);
  for (let i = 0; i < 4; i++) {
    await h.post(`/voice/report-status?job=${job.id}&t=${job.token}`, { CallStatus: 'no-answer' });
    await h.settle(60);
  }
  const rings = h.telephony.calls.filter((c) => c.to === OWNER);
  assert.equal(rings.length, 3);
  await h.post(`/voice/report-status?job=${job.id}&t=${job.token}`, { CallStatus: 'completed' });
  await h.close();
});

// ---- replay of the Secaucus call (Dec 13, 11:25 AM) ----
test('the opening greets once, even when the written line starts its question with "Hi"', async () => {
  const llm = { ...quietLlm, openingLine: async () => "quick question, I'm an AI assistant calling for a customer. Hi, do you happen to know how much your largest living pine tree costs?", summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'price', summary: 'find out the cost of the largest living pine tree', name: 'my client', prefer: 'report', business: { id: 'se', name: 'The Home Depot', address: 'Secaucus', number: '+12012711200', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt("Thank you for calling the Secaucus Home Depot. I'm the store assistant. How can I help?");
  await h.settle();
  assert.equal(leg.said()[0], "Hi, quick question, I'm an AI assistant calling for a customer. do you happen to know how much your largest living pine tree costs?".replace('. do', '. Do'));
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

// ---- "Is there anything else I can do for you?" after the result ----
test('the result call ends by offering more help; "no" says goodbye; a new request starts a new HoldPilot conversation', async () => {
  const h = await harness();
  const job = h.jobs.create({ userNumber: OWNER, task: 'price', summary: 'get the price', name: 'my client', prefer: 'report', business: { id: 'x', name: "Lowe's", address: 'North Bergen', number: '+12016620932', real: true } });
  job.spokenReport = 'HoldPilot here. It is $189.';
  const { placeReportCall } = await import('../src/receipt.js');
  await placeReportCall({ cfg: h.cfg, telephony: h.telephony }, job);
  const twiml = h.telephony.calls.at(-1).twiml;
  assert.match(twiml, /<Gather[^>]*input="speech"[^>]*action="https:\/\/sim\.local\/voice\/report-more\?job=/);
  assert.match(twiml, /Is there anything else I can do for you\?<\/Say><\/Gather><Say[^>]*>Goodbye\.<\/Say><Hangup\/>/);

  const no = await h.post(`/voice/report-more?job=${job.id}&t=${job.token}`, { SpeechResult: "No, that's all, thanks." });
  assert.match(no, /Okay\. Goodbye\./);
  assert.doesNotMatch(no, /ConversationRelay/);

  const more = await h.post(`/voice/report-more?job=${job.id}&t=${job.token}`, { SpeechResult: 'Yes, call Riverside Dental in Weehawken and move my cleaning to next week, under Alex Rivera.' });
  assert.match(more, /<ConversationRelay[^>]*url="wss:\/\/sim\.local\/ws\/intake"/);
  assert.match(more, /<Parameter name="afterJob" value="[^"]+"\/>/);

  // The follow-up conversation: Twilio's setup carries the parameters; HoldPilot's own number is "from".
  const leg = await h.open('/ws/intake');
  leg.send({ type: 'setup', from: '+15550000001', customParameters: { afterJob: job.id, afterToken: job.token, request: 'Call Riverside Dental in Weehawken and move my cleaning to next week, under Alex Rivera.' } });
  await h.settle(150);
  assert.match(leg.said().at(-1), /I found Riverside Dental at 12 River Rd/, 'treats the caller as the owner and handles the request');
  leg.ws.close();
  await h.close();
});

test('a follow-up with a wrong token is not trusted as the owner', async () => {
  const h = await harness();
  const job = h.jobs.create({ userNumber: OWNER, task: 'price', summary: 'get the price', name: 'my client', prefer: 'report', business: { id: 'x', name: "Lowe's", address: 'North Bergen', number: '+12016620932', real: true } });
  const leg = await h.open('/ws/intake');
  leg.send({ type: 'setup', from: '+15550000999', customParameters: { afterJob: job.id, afterToken: 'wrong', request: 'Call Riverside Dental in Weehawken.' } });
  await h.settle(150);
  assert.doesNotMatch(leg.said().join(' '), /I found Riverside Dental/);
  leg.ws.close();
  await h.close();
});

// ---- replay of the Jersey City Lowe's call (Dec 14, 9:53 AM) ----
test('a "which kind?" question is answered ("any is fine"), never ended on', async () => {
  const llm = { ...quietLlm, decideHuman: async () => ({ type: 'done', answer: 'They did not give a price.' }), summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'price', summary: 'find out how much their largest live tree costs', name: 'my client', prefer: 'report', business: { id: 'jl', name: "Lowe's", address: 'Jersey City', number: '+12012343170', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt("Hi, this is Sam at Lowe's. What can I help you with today?");
  await h.settle();
  leg.prompt('To price the tallest live tree we carry, what kind of live tree do you mean? Fresh cut, like Fraser fir or balsam fir, or a live potted tree?');
  await h.settle();
  assert.match(leg.said().at(-1), /^Any option is fine/);
  assert.equal(h.jobs.get(job.id).status, 'human', 'still on the call');
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

test('a typed request runs the same owner conversation and starts the call', async () => {
  const { runTextRequest } = await import('../src/localApi.js');
  const h = await harness();
  const r = await runTextRequest(h.app.ctx, { text: 'Call Riverside Dental in Weehawken and move my cleaning to next week, under Alex Rivera.', from: OWNER, confirm: true });
  assert.match(r.said.join(' '), /I found Riverside Dental at 12 River Rd/);
  assert.equal(r.state, 'done');
  assert.ok(r.job?.id);
  await h.settle(60);
  assert.equal(h.telephony.calls[0].to, '+12015550100');
  await h.close();
});

test('a typed request with a given number calls that number, in bridge mode for a cancellation', async () => {
  const { runTextRequest } = await import('../src/localApi.js');
  const h = await harness();
  const r = await runTextRequest(h.app.ctx, { text: 'Call IONOS and cancel my contract and ask for a refund, under Alex Rivera.', from: OWNER, confirm: true, business: { name: 'IONOS customer service', number: '+12015550177' } });
  assert.match(r.said.join(' '), /I found IONOS customer service/);
  assert.match(r.said.join(' '), /ring you when a person picks up/);
  assert.equal(r.job?.prefer, 'bridge');
  await h.settle(60);
  assert.equal(h.telephony.calls[0].to, '+12015550177');
  await h.close();
});

test('IONOS-style voice menu: spoken yes/no prompts get a bare "Yes.", and a recorded "Thank you." is not a person', async () => {
  const llm = { ...quietLlm, classifyLine: async (t) => (/^thank you/i.test(t) ? 'human' : null), summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'cancel the contract and request a refund', summary: 'cancel the contract and request a refund', name: 'Alex Rivera', prefer: 'bridge', business: { id: 'io', name: 'IONOS customer service', address: '', number: '+14844247392', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt('Welcome to iONOS. This conversation is being recorded. Please confirm with yes that you consent to the recording.');
  await h.settle();
  assert.equal(leg.said().at(-1), 'Yes.');
  leg.prompt('Thank you.');
  await h.settle();
  assert.equal(leg.said().length, 1, 'no opening to a recording');
  leg.prompt('Say yes if you are already an IONOS customer.');
  await h.settle();
  assert.equal(leg.said().at(-1), 'Yes.');
  leg.prompt('Or say no if you are not currently an IONOS customer.');
  await h.settle();
  assert.equal(leg.said().length, 2, 'the "say no if" half gets no answer');
  assert.ok(leg.said().every((l) => l === 'Yes.'));
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

test('caller can\'t join, then the business transfers: HoldPilot waits quietly, and the new agent gets the opening, not a callback question', async () => {
  const llm = { ...quietLlm, decideHuman: async () => ({ type: 'bridge', needs: ['identity verification'] }), summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'confirm the cancellation and request a refund', summary: 'confirm the cancellation and request a refund', name: 'Alex Rivera', prefer: 'bridge', business: { id: 'io2', name: 'IONOS customer service', address: '', number: '+14844247392', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt('Hi, this is Sam. How can I help you?');
  await h.settle();
  leg.prompt("I can't process that here without verification. Would you like a colleague to verify you another way?");
  await h.settle();
  assert.match(leg.said().at(-1), /bringing Alex Rivera onto the line/);
  job.hooks.onUserUnavailable();
  await h.settle();
  assert.match(leg.said().at(-1), /can't join the call right now/);
  const before = leg.said().length;
  for (const line of ["I'm connecting you with one of our agents.", 'Please hold.', 'We are receiving a high volume of calls.', 'We are connecting you to the next available teammate.']) {
    leg.prompt(line);
    await h.settle();
  }
  assert.equal(leg.said().length, before, 'silent on hold');
  leg.prompt('Thank you for contacting Ionis. My name is Joe. How can I assist? Is there a question today?');
  await h.settle(400);
  const after = leg.said().slice(before).join(' ');
  assert.match(after, /AI assistant/);
  assert.doesNotMatch(after, /expect your call today/);
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

test('handle mode with facts: HoldPilot gives the customer number to the bot and the agent, and never rings the owner', async () => {
  const llm = { ...quietLlm, updateRequest: async () => null, decideHuman: async () => ({ type: 'wait' }), summarizeCall: async () => null };
  const h = await harness({ llm });
  const { runTextRequest } = await import('../src/localApi.js');
  const r = await runTextRequest(h.app.ctx, { text: 'Call IONOS and confirm the cancellation of my contracts and ask for a refund, under Alex Rivera.', from: OWNER, confirm: true, handle: true, facts: { 'customer number': '314736537', 'cancellation request number': 'K-149402620-4' }, business: { name: 'IONOS customer service', number: '+12015550177' } });
  assert.equal(r.job.prefer, 'report');
  await h.settle(60);
  const job = h.jobs.get(r.job.id);
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt("Welcome to IONOS. I'm your AI assistant. Before we start, I just need to confirm it's you. Please tell me your customer number to continue.");
  await h.settle();
  assert.equal(leg.said().at(-1), 'The customer number is 3 1 4 7 3 6 5 3 7.');
  leg.prompt('Thanks. What is the cancellation request number?');
  await h.settle(400);
  assert.match(leg.said().join(' '), /cancellation request number is K dash 1 4 9 4 0 2 6 2 0 dash 4/);
  leg.prompt('3 1 4 7 3 6 5 3 7.');
  await h.settle();
  leg.prompt('Is that correct?');
  await h.settle();
  assert.equal(leg.said().at(-1), 'Yes, that is correct.');
  assert.equal(h.telephony.calls.filter((c) => c.to === OWNER).length, 0, 'never rings the owner in');
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

test('bridge mode with facts: the customer number is given by rule even when Claude would ring the owner', async () => {
  const llm = { ...quietLlm, decideHuman: async () => ({ type: 'bridge', needs: ['account number'] }), summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'confirm the cancellation', summary: 'confirm the cancellation', name: 'Alex Rivera', prefer: 'bridge', business: { id: 'io3', name: 'IONOS customer service', address: '', number: '+14844247392', real: true } });
  job.facts = { 'customer number': '314736537' };
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt('Hi, this is Sam. How can I help you?');
  await h.settle();
  leg.prompt('Sure. Please tell me your customer number to continue.');
  await h.settle(400);
  assert.match(leg.said().join(' '), /The customer number is 3 1 4 7 3 6 5 3 7\./);
  assert.equal(h.telephony.calls.filter((c) => c.to === OWNER).length, 0, 'no ring-in for a detail HoldPilot has');
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

test('by phone: the caller gives a customer number and says "handle it", and HoldPilot keeps both', async () => {
  const { runTextRequest } = await import('../src/localApi.js');
  const h = await harness();
  const r = await runTextRequest(h.app.ctx, { text: 'Call Riverside Dental in Weehawken and cancel my cleaning, under Alex Rivera. My account number is 55 12 3. Handle it yourself, don\'t connect me.', from: OWNER, confirm: true });
  assert.match(r.said.join(' '), /call you back with what they say\. I'll give them your customer number if they ask\./);
  assert.equal(r.job.prefer, 'report');
  assert.deepEqual(h.jobs.get(r.job.id).facts, { 'customer number': '55123' });
  await h.close();
});

test('one introduction per party: a phone bot\'s next prompt gets an answer, not the opening again', async () => {
  const llm = { ...quietLlm, classifyLine: async () => 'human', decideHuman: async () => ({ type: 'wait' }), summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'confirm the cancellation', summary: 'confirm the cancellation', name: 'Alex Rivera', prefer: 'report', business: { id: 'io4', name: 'IONOS customer service', address: '', number: '+14844247392', real: true }, facts: { 'customer number': '314736537' } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt('Are you already our customer?');
  await h.settle(400);
  leg.prompt('Please tell yes or no.');
  await h.settle();
  leg.prompt("Welcome to IONOS. I'm your AI assistant. Before we start, I just need to confirm it's you.");
  await h.settle(400);
  leg.prompt('Please tell me your customer number to continue.');
  await h.settle(400);
  const said = leg.said();
  assert.equal(said.filter((l) => /AI assistant calling for/.test(l)).length, 1, `opening once: ${said.join(' | ')}`);
  assert.ok(said.includes('Yes.'));
  assert.match(said.join(' '), /The customer number is 3 1 4 7 3 6 5 3 7\./);
  // A real handoff to a colleague counts as a new party: the agent gets the opening.
  leg.prompt('Understood. A colleague will take it from here.');
  await h.settle(400);
  leg.prompt('Thank you for contacting IONOS, my name is Joe. How can I assist?');
  await h.settle(400);
  assert.equal(leg.said().filter((l) => /AI assistant calling for/.test(l)).length, 2);
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

test('call page: a readable record of the call, token-protected', async () => {
  const h = await harness();
  const job = h.jobs.create({ userNumber: OWNER, task: 'price of a tree', summary: 'find out the price of a tree', name: 'my client', prefer: 'report', business: { id: 'cp', name: 'Garden <Shop>', address: '1 Main St', number: '+12015550100', real: true } });
  job.log('HoldPilot', 'Hi, quick question.');
  job.log('Garden <Shop>', 'It is $89.');
  const ok = await h.app.inject({ method: 'GET', url: `/call/${job.id}?t=${job.token}` });
  assert.equal(ok.statusCode, 200);
  assert.match(ok.body, /Garden &lt;Shop&gt;/);
  assert.match(ok.body, /It is \$89\./);
  const bad = await h.app.inject({ method: 'GET', url: `/call/${job.id}?t=wrong` });
  assert.equal(bad.statusCode, 404);
  await h.close();
});

test('a bot that ignores "connect me to a person" gets "Representative." and then 0', async () => {
  const llm = { ...quietLlm, decideHuman: async () => ({ type: 'say', text: 'I am looking for the price of your largest live tree.' }), summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'price of largest live tree', summary: 'find out how much their largest live tree costs', name: 'my client', prefer: 'report', business: { id: 'jl2', name: "Lowe's", address: 'Jersey City', number: '+12012343170', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt("Hi, I'm Lowe's virtual store assistant. What can I help you with today?");
  await h.settle();
  for (const q of ['What item are you looking for?', 'Can you tell me the item name?', 'What product can I look up?', 'Which item would you like?']) {
    leg.prompt(q);
    await h.settle();
  }
  const said = leg.said();
  assert.ok(said.includes('Representative.'), said.join(' | '));
  assert.ok(leg.got.some((m) => m.type === 'sendDigits' && m.digits === '0'), 'pressed 0');
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

test('one-breath opening: AI disclosure first, the transcription notice rides on the next line', async () => {
  const llm = { ...quietLlm, openingLine: async () => 'quick question from an AI assistant: how much is your largest live Christmas tree?', decideHuman: async () => ({ type: 'say', text: 'Thanks. And how tall is that one?' }), summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'tree price', summary: 'find out how much their largest live tree costs', name: 'my client', prefer: 'report', business: { id: 'hd9', name: 'The Home Depot', address: 'North Bergen', number: '+12015550188', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(60);
  leg.prompt('Thanks for calling Home Depot, this is Dana. How can I help you?');
  await h.settle(400);
  assert.equal(leg.said()[0], 'Hi Dana, quick question from an AI assistant: how much is your largest live Christmas tree?');
  leg.prompt('It is eighty nine dollars.');
  await h.settle(400);
  assert.equal(leg.said()[1], 'Thanks. And how tall is that one? By the way, this call is transcribed.');
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

test('a person hangs up right after the opening: HoldPilot calls once more, and only once', async () => {
  const llm = { ...quietLlm, openingLine: async () => 'quick question from an AI assistant: do you have live Christmas trees?', summarizeCall: async () => null };
  const h = await harness({ llm });
  h.app.ctx.cfg.hangupRetryMs = 50;
  const job = h.jobs.create({ userNumber: OWNER, task: 'trees', summary: 'find out if they have live trees', name: 'my client', prefer: 'report', business: { id: 'hd8', name: 'The Home Depot', address: 'North Bergen', number: '+12015550188', real: true } });
  for (let round = 1; round <= 2; round += 1) {
    const leg = await h.open('/ws/business');
    leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
    await h.settle(60);
    leg.prompt('Service desk, how may I help you?');
    await h.settle(400);
    leg.ws.close(); // they hang up without a word
    await h.settle(300);
  }
  const toStore = h.telephony.calls.filter((c) => c.to === '+12015550188').length;
  assert.equal(toStore, 1, 'one retry call (the first call was not placed by the harness)');
  assert.equal(job.retried, true);
  await h.settle(4500);
  assert.ok(job.receiptSent, 'after the second hang-up the owner gets the result');
  await h.close();
});

test('no goodbye on words that began while HoldPilot was still asking', async () => {
  const llm = { ...quietLlm, openingLine: async () => 'quick question from an AI assistant: how much is your largest live tree?', decideHuman: async (job, heard) => (/credit card/.test(heard) ? { type: 'say', text: 'Sorry, how much does your biggest live Christmas tree cost?' } : { type: 'done', text: "Okay, I'll pass that along. Thank you. Goodbye." }), summarizeCall: async () => null };
  const h = await harness({ llm, env: { SPEECH_MS_PER_CHAR: '20' } });
  const job = h.jobs.create({ userNumber: OWNER, task: 'tree price', summary: 'find out how much their largest live tree costs', name: 'my client', prefer: 'report', business: { id: 'hd7', name: 'The Home Depot', address: 'Secaucus', number: '+12015550188', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(60);
  leg.prompt('Garden center, how may I help you?');
  await h.settle(2500);
  leg.prompt('Just put your credit card on there.');
  for (let i = 0; i < 100 && leg.said().length < 2; i += 1) await h.settle(50);
  assert.equal(leg.said().length, 2);
  leg.prompt('Uh-huh, yeah.'); // starts while our second line is still playing
  await h.settle(400);
  assert.ok(!leg.said().some((l) => /Goodbye/.test(l)), leg.said().join(' | '));
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

test('put back on hold after "How may I help you?": HoldPilot goes quiet, then hears the price', async () => {
  const llm = { ...quietLlm, openingLine: async () => 'quick question from an AI assistant: how much is your largest live tree?', decideHuman: async (job, heard) => (/\$89/.test(heard) ? { type: 'done', answer: 'The largest live tree is $89.', text: 'Great, thank you. Goodbye.' } : { type: 'say', text: 'Sorry, I am looking for the price of your biggest live tree.' }), summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'tree price', summary: 'find out how much their largest live tree costs', name: 'my client', prefer: 'report', business: { id: 'hd6', name: 'The Home Depot', address: 'Secaucus', number: '+12015550188', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(60);
  leg.prompt('Secaucus Home Depot. How may I help you?');
  await h.settle(400);
  const before = leg.said().length;
  for (const r of ["At The Home Depot, we're all about the next generation.", 'The next generation of home improvement materials.', 'Did you know if your home was built before 1978,', 'Apply now at careers.homedepot.com.']) {
    leg.prompt(r);
    await h.settle(300);
  }
  assert.equal(leg.said().length, before, `quiet on hold: ${leg.said().slice(before).join(' | ')}`);
  leg.prompt('Garden center. Oh, the big ones, nine feet, are $89.');
  await h.settle(500);
  assert.match(leg.said().join(' '), /Goodbye/);
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

test('call history survives a restart (jobs saved to disk)', async () => {
  const { createJobStore } = await import('../src/jobs.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'hp-'));
  const file = join(dir, 'jobs.json');
  const a = createJobStore({ file });
  const done = a.create({ userNumber: OWNER, task: 't', summary: 'find out the price', name: 'my client', prefer: 'report', business: { name: 'Shop', number: '+12015550100', real: true } });
  done.log('Shop', 'It is $89.');
  done.setStatus('finished');
  const live = a.create({ userNumber: OWNER, task: 't', summary: 'still on hold', name: 'my client', prefer: 'report', business: { name: 'Shop', number: '+12015550100', real: true } });
  live.setStatus('hold');
  await new Promise((r) => setTimeout(r, 3300));
  const b = createJobStore({ file });
  assert.equal(b.get(done.id).transcript[0].text, 'It is $89.');
  assert.equal(b.get(done.id).token, done.token);
  assert.equal(b.get(live.id).status, 'finished');
  assert.match(b.get(live.id).outcome.reason, /restarted/);
  b.get(done.id).log('system', 'still works'); // methods come back too
  rmSync(dir, { recursive: true, force: true });
});

test("a store's phone bot: HoldPilot asks for the right department first, and the person who answers hears the full opening", async () => {
  const llm = { ...quietLlm, decideHuman: async () => ({ type: 'say', text: 'I am looking for the price of your largest live tree.' }), summarizeCall: async () => null };
  const h = await harness({ llm });
  const job = h.jobs.create({ userNumber: OWNER, task: 'price of largest live tree', summary: 'find out how much their largest live tree costs', name: 'my client', prefer: 'report', business: { id: 'jl', name: "Lowe's", address: 'Jersey City', number: '+12012343170', real: true } });
  const leg = await h.open('/ws/business');
  leg.send({ type: 'setup', customParameters: { jobId: job.id, token: job.token } });
  await h.settle(40);
  leg.prompt("Thanks for calling the Jersey City Lowe's. Hi, I'm Lowe's virtual store assistant. What can I help you with today?");
  await h.settle();
  leg.prompt('I can help with product pricing. What item are you looking for?');
  await h.settle();
  assert.match(leg.said().at(-1), /^Could you connect me to the garden center, or a store associate, please\?$/);
  leg.prompt('Sure. Connecting you now.');
  await h.settle();
  assert.equal(h.jobs.get(job.id).status, 'hold');
  leg.prompt('Garden center, this is Dana. How can I help you?');
  await h.settle();
  assert.match(leg.said().at(-1), /^Hi Dana, quick question, I'm an AI assistant calling for a customer/);
  leg.ws.close();
  await h.settle(100);
  await h.close();
});

test('"largest" asked and the bot lists size ranges: HoldPilot names the biggest one', async () => {
  const { pickLargestSize } = await import('../src/brain/index.js');
  const job = { prefer: 'report', task: 'price of largest live tree', summary: 'find out how much their largest live Christmas tree costs' };
  const r = pickLargestSize(job, 'For example, Fraser fir, 7 to 8 feet? 8 to 10 feet, or 10 to 12 feet? What size do you mean by the largest live tree?', { type: 'say', text: 'Either is fine.' });
  assert.equal(r.text, 'The biggest one, 10 to 12 feet, please. Any kind is fine.');
  assert.equal(pickLargestSize({ ...job, sizePicks: 2 }, 'Is it 8 to 10 feet?', { type: 'say' }), null, 'at most twice');
  assert.equal(pickLargestSize({ ...job, summary: 'find out the price of their cheapest tree', task: 'cheapest' }, 'Is it 8 to 10 feet?', { type: 'say' }), null, 'only when the request says largest/tallest');
});
