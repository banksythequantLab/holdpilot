import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { runScenario } from './sim.js';
import { buildApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createFakeTelephony } from '../src/telephony.js';
import { createJobStore } from '../src/jobs.js';

test('live bridge: menu, silent hold, disclosure, briefing, conference, receipt', async () => {
  const r = await runScenario({ userJoins: true });
  assert.equal(r.pressed, '2');
  assert.deepEqual(r.saidDuringHold, [], 'HoldPilot must not speak or press keys during hold');
  assert.match(r.opening, /quick question, I'm an AI assistant calling for Alex Rivera. They'd like to move the Thursday dental cleaning to next week, afternoons\.$/);
  assert.equal(r.telephony.calls[0].to, '+15550000002', 'first call goes to the business');
  assert.equal(r.userCall.to, '+19175550142', 'second call goes back to the caller');
  assert.match(r.briefing, /Maria from Riverside Dental/);
  assert.match(r.briefing, /Press 1 or say yes to join/);
  assert.match(r.userCall.twiml, /<Gather/, 'user must press a key, so voicemail is never bridged');
  assert.equal(JSON.parse(r.bizEnd.handoffData).reason, 'bridge');
  assert.match(r.userJoinXml, /<Conference[^>]*>holdpilot-/);
  assert.match(r.businessDoneXml, /<Conference[^>]*>holdpilot-/);
  assert.equal(r.job.outcome.type, 'bridged');
  assert.equal(r.telephony.texts.length, 1, 'exactly one receipt');
  assert.equal(r.receipt.to, '+19175550142');
  assert.match(r.receipt.body, /connected you with Maria at Riverside Dental/);
});

test('missed ring: asks for a callback and texts when to expect it', async () => {
  const r = await runScenario({ userJoins: false });
  assert.equal(r.job.outcome.type, 'callback');
  assert.equal(r.job.outcome.when, 'between 2 and 3 this afternoon');
  assert.match(r.businessDoneXml, /<Hangup/);
  assert.doesNotMatch(r.businessDoneXml, /Conference/);
  assert.match(r.receipt.body, /Maria at Riverside Dental will call you back between 2 and 3 this afternoon/);
  assert.match(r.receipt.body, /Have ready: date of birth/);
  assert.equal(r.telephony.texts.length, 1);
});

test('caller asks for a callback up front: never put through, only rung back with the result', async () => {
  const r = await runScenario({ userSays: "Reschedule my cleaning to next week, under Alex Rivera. Don't ring me, just get a callback." });
  assert.equal(r.telephony.calls.length, 2, 'the business call, then the result call');
  const report = r.telephony.calls[1];
  assert.equal(report.to, '+19175550142');
  assert.doesNotMatch(report.twiml, /Press 1|<Dial|<Conference/, 'a spoken report, never a bridge');
  assert.match(report.twiml, /Maria at Riverside Dental will call you back between 2 and 3 this afternoon/);
  assert.doesNotMatch(r.opening, /ring/i, 'the request itself is clean');
  assert.equal(r.job.outcome.type, 'callback');
  assert.match(r.receipt.body, /will call you back/);
});

// ---- direct tests of the business leg ----
async function bizHarness(env = {}) {
  const cfg = loadConfig({ PUBLIC_HOST: 'sim.local', HOLDPILOT_NUMBER: '+15550000001', BUSINESS_NUMBER: '+15550000002', VALIDATE_TWILIO: '0', SPEECH_MS_PER_CHAR: '0', TURN_SETTLE_MS: '0', SEND_SMS: '1', ...env });
  cfg.finalizeBackupMs = 20;
  const telephony = createFakeTelephony();
  const jobs = createJobStore();
  const app = await buildApp({ cfg, telephony, jobs });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const job = jobs.create({ userNumber: '+19175550142', task: 'move my cleaning appointment', summary: 'move their cleaning appointment', name: 'Alex Rivera', prefer: 'bridge' });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/business`);
  const got = [];
  ws.on('message', (m) => got.push(JSON.parse(m.toString())));
  await new Promise((r) => ws.on('open', r));
  const send = (m) => ws.send(JSON.stringify(m));
  const prompt = (t) => send({ type: 'prompt', voicePrompt: t, last: true });
  const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));
  const post = async (path, form = {}) => (await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: new URLSearchParams(form) })).text();
  return { app, cfg, telephony, job, ws, got, send, prompt, settle, post };
}

test('judge-style request: "ask if they have an opening… and call me back" is a question, reported by call', async () => {
  const r = await runScenario({ userSays: 'Hi, this is Sam Lee. Can you ask Riverside Dental if they have an opening next Tuesday afternoon for a cleaning, and call me back with what they say?' });
  const said = r.lines.filter((l) => l.who === 'HoldPilot').map((l) => l.text).join(' | ');
  assert.match(said, /call you back with what they say/, said);
  assert.doesNotMatch(said, /call them back with the result/i, said);
});

test('menu read out one option at a time still gets the right key', async () => {
  const h = await bizHarness();
  h.send({ type: 'setup', customParameters: { jobId: h.job.id, token: h.job.token } });
  h.prompt('Thank you for calling.'); h.prompt('For billing, press 1.');
  await h.settle();
  assert.equal(h.got.length, 0, 'waits: billing is not the task');
  h.prompt('For scheduling, press 2.');
  await h.settle();
  assert.deepEqual(h.got, [{ type: 'sendDigits', digits: '2' }]);
  h.ws.close(); await h.app.close();
});

test('menu with no matching option fails cleanly after it repeats, and texts why', async () => {
  const h = await bizHarness();
  h.send({ type: 'setup', customParameters: { jobId: h.job.id, token: h.job.token } });
  const menu = 'For pharmacy, press 1. For billing, press 2.';
  h.prompt(menu); await h.settle();
  assert.equal(h.got.length, 0);
  h.prompt(menu); await h.settle();
  assert.equal(JSON.parse(h.got.at(-1).handoffData).reason, 'failed');
  h.ws.close(); await h.settle(120);
  assert.match(h.telephony.texts[0].body, /couldn't finish .*no option in the phone menu matched/);
  await h.app.close();
});

test('wrong job token is refused', async () => {
  const h = await bizHarness();
  const closed = new Promise((r) => h.ws.on('close', r));
  h.send({ type: 'setup', customParameters: { jobId: h.job.id, token: 'wrong' } });
  await closed;
  assert.equal(h.got.length, 0);
  await h.app.close();
});

test('pressing 1 after the rep has gone does not open a conference', async () => {
  const h = await bizHarness();
  const xml = await h.post(`/voice/user-join?job=${h.job.id}&t=${h.job.token}`, { Digits: '1' });
  assert.doesNotMatch(xml, /Conference/);
  assert.match(xml, /no longer on the line/);
  h.ws.close(); await h.app.close();
});

test('saying "yes" joins like pressing 1; "no" does not', async () => {
  const h = await bizHarness();
  let joined = 0;
  h.job.hooks.onUserJoined = () => { joined += 1; return true; };
  h.job.hooks.onUserUnavailable = () => {};
  const yes = await h.post(`/voice/user-join?job=${h.job.id}&t=${h.job.token}`, { SpeechResult: 'Yes.' });
  assert.match(yes, /Conference/);
  const no = await h.post(`/voice/user-join?job=${h.job.id}&t=${h.job.token}`, { SpeechResult: 'No, not now.' });
  assert.doesNotMatch(no, /Conference/);
  assert.equal(joined, 1);
  h.ws.close(); await h.app.close();
});

test('hold limit: gives up and reports it', async () => {
  const h = await bizHarness({ MAX_HOLD_SECONDS: '0.05' });
  h.send({ type: 'setup', customParameters: { jobId: h.job.id, token: h.job.token } });
  h.prompt('Your call is important to us. Please continue to hold.');
  await h.settle(150);
  assert.equal(JSON.parse(h.got.at(-1).handoffData).reason, 'failed');
  assert.match(h.job.outcome.reason, /nobody answered/);
  h.ws.close(); await h.app.close();
});

test('webhooks reject unsigned requests when an auth token is set', async () => {
  const cfg = loadConfig({ PUBLIC_HOST: 'sim.local', TWILIO_AUTH_TOKEN: 'test-token-not-real', VALIDATE_TWILIO: '1' });
  const app = await buildApp({ cfg, telephony: createFakeTelephony() });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const res = await fetch(`http://127.0.0.1:${app.server.address().port}/voice/intake`, { method: 'POST' });
  assert.equal(res.status, 403);
  await app.close();
});

test('rep greeting split across pieces: waits for the whole turn, then speaks once', async () => {
  const h = await bizHarness({ TURN_SETTLE_MS: '150' });
  h.send({ type: 'setup', customParameters: { jobId: h.job.id, token: h.job.token } });
  h.prompt('Your call is important to us. Please continue to hold.');
  h.prompt('Thanks for holding. This is Maria with Riverside Dental Scheduling.');
  await h.settle(60);
  h.prompt('How can I help you?');
  await h.settle(60);
  assert.equal(h.got.filter((m) => m.type === 'text').length, 0, 'silent while the rep is still talking');
  await h.settle(200);
  const spoken = h.got.filter((m) => m.type === 'text');
  assert.equal(spoken.length, 1, 'one opening, not a reply per fragment');
  assert.match(spoken[0].token, /^Hi Maria, quick question, I'm an AI assistant calling for Alex Rivera. They'd like to /);
  assert.equal(h.telephony.calls.length, 0, 'did not ring the user just because the rep asked how to help');
  h.ws.close(); await h.app.close();
});

test('rep asks "how can I help" again: restates the request once, then brings the client in', async () => {
  const h = await bizHarness();
  h.send({ type: 'setup', customParameters: { jobId: h.job.id, token: h.job.token } });
  h.prompt('Thanks for holding, this is Maria. How can I help you?');
  await h.settle();
  h.prompt('Sorry, could you say that again?');
  await h.settle();
  assert.match(h.got.at(-1).token, /I'm calling on behalf of Alex Rivera/);
  assert.equal(h.telephony.calls.length, 0);
  h.prompt('Sorry, could you say that again?');
  await h.settle();
  assert.equal(h.telephony.calls.length, 1, 'second time it brings the client in instead of looping');
  h.ws.close(); await h.app.close();
});

// ---- intake ----
async function intakeHarness(env = {}) {
  const cfg = loadConfig({ PUBLIC_HOST: 'sim.local', HOLDPILOT_NUMBER: '+15550000001', BUSINESS_NUMBER: '+15550000002', VALIDATE_TWILIO: '0', SPEECH_MS_PER_CHAR: '0', TURN_SETTLE_MS: '0', SEND_SMS: '1', ...env });
  const telephony = createFakeTelephony();
  const jobs = createJobStore();
  const app = await buildApp({ cfg, telephony, jobs });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const ws = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws/intake`);
  const said = [];
  ws.on('message', (m) => { const x = JSON.parse(m.toString()); if (x.type === 'text') said.push(x.token); });
  await new Promise((r) => ws.on('open', r));
  const send = (m) => ws.send(JSON.stringify(m));
  send({ type: 'setup', from: '+19175550142' });
  const prompt = (t) => send({ type: 'prompt', voicePrompt: t, last: true });
  const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));
  return { app, ws, jobs, telephony, said, prompt, settle, close: async () => { ws.close(); await app.close(); } };
}

test('intake: request split into pieces is heard as one request', async () => {
  const h = await intakeHarness({ TURN_SETTLE_MS: '150', INTAKE_SETTLE_MS: '150' });
  h.prompt('I need to move my Thursday dental cleaning to next week, afternoons.');
  await h.settle(50);
  h.prompt("It's under Alex Rivera.");
  await h.settle(250);
  assert.equal(h.said.length, 1, 'one read-back, not one per piece');
  assert.match(h.said[0], /for Alex Rivera to move their Thursday dental cleaning to next week, afternoons/);
  h.prompt('Yes.');
  await h.settle(250);
  const job = h.jobs.all()[0];
  assert.ok(job, 'job created');
  assert.match(job.task, /move my Thursday dental cleaning.*under Alex Rivera/);
  assert.equal(h.telephony.calls.length, 1);
  await h.close();
});

test('intake: a bare "yes" is never taken as the request', async () => {
  const h = await intakeHarness();
  h.prompt('Yes.');
  await h.settle();
  h.prompt('Yes.');
  await h.settle();
  assert.equal(h.jobs.all().length, 0, 'no job from "yes" alone');
  assert.equal(h.telephony.calls.length, 0);
  assert.match(h.said.at(-1), /What do you need me to do/);
  await h.close();
});

test('intake: extra detail after the read-back is added, not swapped in', async () => {
  const h = await intakeHarness();
  h.prompt('Move my dental cleaning to next week.');
  await h.settle();
  h.prompt("It's under Alex Rivera.");
  await h.settle();
  assert.match(h.said.at(-1), /for Alex Rivera to move their dental cleaning to next week/);
  h.prompt('Yes, that is right.');
  await h.settle();
  assert.match(h.jobs.all()[0].summary, /dental cleaning/);
  await h.close();
});
