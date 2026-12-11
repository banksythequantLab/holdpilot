import twilio from 'twilio';

// Thin wrapper so tests and the simulator can swap in a fake.
export function createTelephony(cfg, log = console) {
  if (!cfg.accountSid || !cfg.authToken) {
    log.warn?.('Twilio credentials missing: running in dry-run mode, no real calls or texts.');
    return createFakeTelephony();
  }
  const client = twilio(cfg.accountSid, cfg.authToken);
  return {
    dryRun: false,
    async placeCall({ to, twiml, statusCallback, timeout }) {
      const call = await client.calls.create({
        to, from: cfg.holdpilotNumber, twiml,
        statusCallback, statusCallbackEvent: ['completed'], statusCallbackMethod: 'POST',
        ...(timeout ? { timeout } : {}), // seconds to let the phone ring
      });
      return call.sid;
    },
    async sendSms({ to, body }) {
      const params = { to, body };
      if (cfg.messagingServiceSid) params.messagingServiceSid = cfg.messagingServiceSid;
      else params.from = cfg.smsFrom;
      const msg = await client.messages.create(params);
      return msg.sid;
    },
  };
}

export function createFakeTelephony() {
  const calls = [];
  const texts = [];
  return {
    dryRun: true, calls, texts,
    async placeCall(c) { calls.push(c); return `CAfake${calls.length}`; },
    async sendSms(t) { texts.push(t); return `SMfake${texts.length}`; },
  };
}
