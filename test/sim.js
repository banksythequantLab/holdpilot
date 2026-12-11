// A tiny pretend phone network. It plays Twilio's part: it fetches TwiML from the
// webhooks, opens the ConversationRelay WebSockets, and carries speech between
// HoldPilot's business leg and the mock clinic. No real calls, texts or keys.
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { buildApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createFakeTelephony } from '../src/telephony.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const says = (xml) => [...xml.matchAll(/<Say[^>]*>([^<]*)<\/Say>/g)].map((m) => m[1].replace(/&apos;/g, "'").replace(/&amp;/g, '&'));
const attr = (xml, name) => (new RegExp(`${name}="([^"]*)"`).exec(xml) || [])[1]?.replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function leg(url) {
  const ws = new WebSocket(url);
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    const i = waiters.findIndex((w) => w.types.includes(m.type));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m); else inbox.push(m);
  });
  return {
    ws,
    open: () => new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); }),
    send: (m) => ws.send(JSON.stringify(m)),
    prompt(text) { ws.send(JSON.stringify({ type: 'prompt', voicePrompt: text, lang: 'en-US', last: true })); },
    next(types, ms = 1500) {
      types = [].concat(types);
      const i = inbox.findIndex((m) => types.includes(m.type));
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve) => {
        const w = { types, resolve };
        waiters.push(w);
        setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); resolve(null); } }, ms);
      });
    },
    close: () => ws.close(),
  };
}

export async function runScenario({
  userSays = 'I need to move my Thursday dental cleaning to next week, afternoons. It\'s under Alex Rivera.',
  userJoins = true,
  userAfterJoin = 'Hi Maria, Tuesday at 3 works.',
  env = {},
  print = null,
} = {}) {
  const cfg = loadConfig({
    PUBLIC_HOST: 'sim.local', HOLDPILOT_NUMBER: '+15550000001', BUSINESS_NUMBER: '+15550000002',
    VALIDATE_TWILIO: '0', SPEECH_MS_PER_CHAR: '0', JOIN_TIMEOUT_SECONDS: '5', TURN_SETTLE_MS: '0', SEND_SMS: '1', ...env,
  });
  cfg.finalizeBackupMs = 30;
  const bus = new EventEmitter();
  const telephony = createFakeTelephony();
  const place = telephony.placeCall;
  telephony.placeCall = async (c) => { const sid = await place(c); bus.emit('call', c); return sid; };

  const app = await buildApp({ cfg, telephony });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const post = async (path, form = {}) => (await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: new URLSearchParams(form) })).text();
  const wsBase = `ws://127.0.0.1:${port}`;
  const lines = [];
  const line = (who, text) => { lines.push({ who, text }); print?.(`${who.padEnd(10)} ${text}`); };
  const out = { cfg, telephony, lines };

  try {
    // 1. You call HoldPilot.
    const intakeXml = await post('/voice/intake');
    line('HoldPilot', attr(intakeXml, 'welcomeGreeting'));
    const intake = leg(`${wsBase}/ws/intake`);
    await intake.open();
    intake.send({ type: 'setup', from: '+19175550142', to: cfg.holdpilotNumber, direction: 'inbound' });
    line('You', userSays); intake.prompt(userSays);
    line('HoldPilot', (await intake.next('text', 4000)).token);
    const firstCall = new Promise((r) => bus.once('call', r));
    line('You', 'Yes.'); intake.prompt('Yes.');
    line('HoldPilot', (await intake.next('text')).token);
    out.intakeEnd = await intake.next('end');
    intake.close();
    line('', '--- you hang up ---');

    // 2. HoldPilot calls the clinic.
    const bizCall = await firstCall;
    const jobId = /name="jobId" value="([^"]+)"/.exec(bizCall.twiml)[1];
    const token = /name="token" value="([^"]+)"/.exec(bizCall.twiml)[1];
    out.jobId = jobId; out.token = token;
    const q = `job=${jobId}&t=${token}`;
    const biz = leg(`${wsBase}/ws/business`);
    await biz.open();
    biz.send({ type: 'setup', from: cfg.holdpilotNumber, to: cfg.businessNumber, direction: 'outbound-api', customParameters: { jobId, token } });

    // 3. Phone menu.
    for (const s of says(await post('/mock/voice'))) { line('Clinic IVR', s); biz.prompt(s); }
    const press = await biz.next('sendDigits');
    out.pressed = press?.digits;
    line('HoldPilot', `[presses ${press?.digits}]`);

    // 4. Hold. HoldPilot must stay silent.
    const holdXml = await post('/mock/menu', { Digits: press?.digits || '' });
    out.saidDuringHold = [];
    for (const s of says(holdXml)) {
      line('Clinic IVR', s); biz.prompt(s);
      const spoke = await biz.next(['text', 'sendDigits'], 120);
      if (spoke) out.saidDuringHold.push(spoke);
    }
    line('', '--- hold ---');

    // 5. A rep picks up.
    const repXml = await post('/mock/rep');
    const rep = leg(`${wsBase}/ws/mock-rep`);
    await rep.open();
    rep.send({ type: 'setup', from: cfg.holdpilotNumber, to: cfg.businessNumber, direction: 'inbound' });
    const greeting = attr(repXml, 'welcomeGreeting');
    line('Maria', greeting); biz.prompt(greeting);

    // 6. Carry speech both ways until HoldPilot rings you or ends the call.
    let userCall = null;
    bus.once('call', (c) => { userCall = c; });
    let bizEnd = null;
    const relay = async (rounds) => {
      for (let i = 0; i < rounds && !bizEnd; i += 1) {
        const m = await biz.next(['text', 'end'], 600);
        if (!m) break;
        if (m.type === 'end') { bizEnd = m; break; }
        line('HoldPilot', m.token); rep.prompt(m.token);
        const r = await rep.next('text', 300);
        if (r) { line('Maria', r.token); biz.prompt(r.token); }
        if (userCall && !out.bridgeStarted) { out.bridgeStarted = true; break; }
      }
    };
    await relay(8);
    out.opening = lines.find((l) => l.who === 'HoldPilot' && /AI assistant calling for/.test(l.text))?.text;

    if (userCall) {
      out.userCall = userCall;
      const briefing = says(userCall.twiml).join(' ');
      line('', '--- your phone rings ---');
      line('HoldPilot', `(to you) ${briefing}`);
      out.briefing = briefing;
      if (userJoins) {
        line('You', '[press 1]');
        out.userJoinXml = await post(`/voice/user-join?${q}`, { Digits: '1' });
        bizEnd = await biz.next('end');
        out.businessDoneXml = await post(`/voice/business-done?${q}`, { HandoffData: bizEnd?.handoffData || '', SessionStatus: 'ended' });
        line('', '--- you and Maria are connected; HoldPilot leaves ---');
        line('You', userAfterJoin); rep.prompt(userAfterJoin);
        const r = await rep.next('text');
        if (r) line('Maria', r.token);
      } else {
        line('You', '[no answer]');
        await post(`/voice/user-declined?${q}`);
        await relay(6);
        if (!bizEnd) bizEnd = await biz.next('end');
        out.businessDoneXml = await post(`/voice/business-done?${q}`, { HandoffData: bizEnd?.handoffData || '', SessionStatus: 'ended' });
      }
    } else {
      if (!bizEnd) bizEnd = await biz.next('end');
      out.businessDoneXml = await post(`/voice/business-done?${q}`, { HandoffData: bizEnd?.handoffData || '', SessionStatus: 'ended' });
    }
    out.bizEnd = bizEnd;
    biz.close(); rep.close();

    // 7. Call over: the receipt goes out.
    await post(`/voice/business-status?${q}`, { CallStatus: 'completed' });
    await sleep(60);
    out.job = await (await fetch(`http://127.0.0.1:${port}/jobs/${jobId}?t=${token}`)).json();
    out.receipt = telephony.texts.at(-1);
    line('', '--- text message ---');
    line('SMS', out.receipt?.body);
    return out;
  } finally {
    await app.close();
  }
}
