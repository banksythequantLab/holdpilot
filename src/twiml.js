import twilio from 'twilio';
import { httpUrl, wsUrl } from './config.js';

const { VoiceResponse } = twilio.twiml;
const q = (job) => `job=${job.id}&t=${job.token}`;

// HoldPilot uses one voice everywhere: the same Google voice on its live calls (ConversationRelay)
// and on the calls where it only reads something out (<Say>), so the caller hears one assistant.
// ConversationRelay names it "en-US-Chirp3-HD-Aoede"; <Say> wants the provider prefix.
const relayVoice = (cfg) => (cfg.voice ? { ttsProvider: 'Google', voice: cfg.voice } : {});
const sayVoice = (cfg) => (cfg.voice ? { voice: `Google.${cfg.voice}`, language: 'en-US' } : {});

// Caller dials HoldPilot.
export function intakeTwiml(cfg, { real = false } = {}) {
  const r = new VoiceResponse();
  r.connect({ action: httpUrl(cfg, '/voice/intake-done') }).conversationRelay({
    url: wsUrl(cfg, '/ws/intake'),
    welcomeGreeting: real
      ? 'Hi, this is HoldPilot. Which business should I call, and what do you need from them?'
      : `Hi, this is HoldPilot, an AI assistant. I can call ${cfg.businessName} for you, wait on hold, and ring you back when a person picks up. What do you need, and what name is it under?`,
    interruptible: 'any',
    ...relayVoice(cfg),
  });
  return r.toString();
}

// HoldPilot's outbound call to the business. Silent until the brain decides to speak.
export function businessTwiml(cfg, job) {
  const r = new VoiceResponse();
  const relay = r.connect({ action: httpUrl(cfg, `/voice/business-done?${q(job)}`) }).conversationRelay({
    url: wsUrl(cfg, '/ws/business'),
    interruptible: 'any',
    dtmfDetection: true,
    ...relayVoice(cfg),
  });
  relay.parameter({ name: 'jobId', value: job.id });
  relay.parameter({ name: 'token', value: job.token });
  return r.toString();
}

// HoldPilot rings the user: briefing first, then "press 1" so voicemail can never be bridged.
export function userBriefTwiml(cfg, job) {
  const r = new VoiceResponse();
  // Press 1 or just say "yes": a keypress alone was missed twice on real calls.
  const join = { input: 'dtmf speech', numDigits: 1, timeout: 10, speechTimeout: 'auto', hints: 'yes, join, yeah', actionOnEmptyResult: false, action: httpUrl(cfg, `/voice/user-join?${q(job)}`) };
  r.gather(join).say(sayVoice(cfg), `${job.briefing} Press 1 or say yes to join the call now.`);
  r.gather(join).say(sayVoice(cfg), 'To join the call, press 1 or say yes.');
  r.redirect(httpUrl(cfg, `/voice/user-declined?${q(job)}`));
  return r.toString();
}

export function conferenceTwiml(job) {
  const r = new VoiceResponse();
  r.dial().conference({ startConferenceOnEnter: true, endConferenceOnExit: true, beep: false }, `holdpilot-${job.id}`);
  return r.toString();
}

// HoldPilot rings the caller back and reads out the result (twice, slowly enough to note down).
export function reportTwiml(text, cfg = {}, job = null) {
  const r = new VoiceResponse();
  const v = sayVoice(cfg);
  r.pause({ length: 1 });
  r.say(v, text);
  r.pause({ length: 1 });
  r.say(v, `Again: ${text}`);
  // Then offer more help. No answer (or a voicemail) just gets a goodbye.
  if (job && cfg.publicHost) {
    const g = r.gather({ input: 'speech', speechTimeout: 'auto', timeout: 5, actionOnEmptyResult: false, action: httpUrl(cfg, `/voice/report-more?${q(job)}`) });
    g.say(v, 'Is there anything else I can do for you?');
  }
  r.say(v, 'Goodbye.');
  r.hangup();
  return r.toString();
}

// "Anything else?" answered with a new request: start a new HoldPilot conversation on this call,
// with what they just said as their first words.
export function followUpTwiml(cfg, job, request) {
  const r = new VoiceResponse();
  const relay = r.connect({ action: httpUrl(cfg, '/voice/intake-done') }).conversationRelay({
    url: wsUrl(cfg, '/ws/intake'),
    welcomeGreeting: 'Sure.',
    interruptible: 'any',
    ...relayVoice(cfg),
  });
  relay.parameter({ name: 'afterJob', value: job.id });
  relay.parameter({ name: 'afterToken', value: job.token });
  relay.parameter({ name: 'request', value: request });
  return r.toString();
}

export function sayAndHangup(text, cfg = {}) {
  const r = new VoiceResponse();
  if (text) r.say(sayVoice(cfg), text);
  r.hangup();
  return r.toString();
}

// ---------- mock clinic (second Twilio number) ----------

export function mockMenuTwiml(cfg, attempt = 0) {
  const r = new VoiceResponse();
  const g = r.gather({ numDigits: 1, timeout: 6, action: httpUrl(cfg, '/mock/menu') });
  g.say(`Thank you for calling ${cfg.businessName}. For billing, press 1. For scheduling, press 2. For hours and location, press 3.`);
  if (attempt < 2) r.redirect(httpUrl(cfg, `/mock/voice?attempt=${attempt + 1}`));
  else r.hangup();
  return r.toString();
}

export function mockAfterMenuTwiml(cfg, digit) {
  const r = new VoiceResponse();
  if (digit === '3') {
    r.say('We are open 8 to 5, Monday through Friday, at 12 River Road. Goodbye.');
    r.hangup();
    return r.toString();
  }
  if (digit !== '1' && digit !== '2') {
    r.say('Sorry, that is not a valid option.');
    r.redirect(httpUrl(cfg, '/mock/voice'));
    return r.toString();
  }
  const half = Math.max(1, Math.round(cfg.mockHoldSeconds / 2) - 3);
  r.say('All of our team members are helping other patients. Please stay on the line.');
  if (cfg.mockHoldMusicUrl) r.play(cfg.mockHoldMusicUrl);
  else r.pause({ length: half });
  r.say('Your call is important to us. Please continue to hold.');
  if (!cfg.mockHoldMusicUrl) r.pause({ length: half });
  r.redirect(httpUrl(cfg, '/mock/rep'));
  return r.toString();
}

export function mockRepTwiml(cfg) {
  const r = new VoiceResponse();
  r.connect().conversationRelay({
    url: wsUrl(cfg, '/ws/mock-rep'),
    welcomeGreeting: `Thanks for holding, this is Maria with ${cfg.businessName} scheduling. How can I help you?`,
    interruptible: 'any',
  });
  r.hangup();
  return r.toString();
}
