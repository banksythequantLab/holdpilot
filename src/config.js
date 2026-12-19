// All settings come from the environment (.env). No secrets in code.
export function loadConfig(env = process.env) {
  const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
  const holdpilotNumber = env.HOLDPILOT_NUMBER || '';
  return {
    port: num(env.PORT, 8080),
    publicHost: (env.PUBLIC_HOST || `localhost:${num(env.PORT, 8080)}`).replace(/^\w+:\/\//, '').replace(/\/$/, ''),
    accountSid: env.TWILIO_ACCOUNT_SID || '',
    authToken: env.TWILIO_AUTH_TOKEN || '',
    holdpilotNumber,
    businessNumber: env.BUSINESS_NUMBER || '',
    businessName: env.BUSINESS_NAME || 'Riverside Dental',
    smsFrom: env.SMS_FROM || holdpilotNumber,
    // Texts need A2P 10DLC registration for this number; off until that exists (SEND_SMS=1 to turn on).
    sendSms: env.SEND_SMS === '1',
    messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID || '',
    anthropicKey: env.ANTHROPIC_API_KEY || '',
    llmModel: env.LLM_MODEL || 'claude-haiku-5-5',
    llmTimeoutMs: num(env.LLM_TIMEOUT_MS, 2500),
    maxHoldSeconds: num(env.MAX_HOLD_SECONDS, 300),
    joinTimeoutSeconds: num(env.JOIN_TIMEOUT_SECONDS, 35),
    maxJobsPerCallerPerHour: num(env.MAX_JOBS_PER_CALLER_PER_HOUR, 5),
    mockHoldSeconds: num(env.MOCK_HOLD_SECONDS, 20),
    mockHoldMusicUrl: env.MOCK_HOLD_MUSIC_URL || '',
    validateTwilio: env.VALIDATE_TWILIO !== '0',
    // Speech-to-text delivers one spoken turn in pieces; wait this long for the rest before answering.
    // HoldPilot's one voice (Google Chirp3-HD). Empty = Twilio's defaults.
    voice: env.HOLDPILOT_VOICE === undefined ? 'en-US-Chirp3-HD-Aoede' : env.HOLDPILOT_VOICE,
    turnSettleMs: num(env.TURN_SETTLE_MS, 1000),
    // Callers pause mid-thought ("I don't want a call back." ... "Just ask the questions."): wait a bit longer.
    intakeSettleMs: num(env.INTAKE_SETTLE_MS, 1600),
    // A business's statement that isn't a question: they are usually still talking.
    statementSettleMs: num(env.STATEMENT_SETTLE_MS, 2500),
    // A store's phone assistant pauses ~7 s between pieces of one answer; wait it out unless it asks.
    botStatementSettleMs: num(env.BOT_STATEMENT_SETTLE_MS, 9000),
    // Give up on a store's phone bot that can't answer or connect us after this long.
    botGiveUpMs: num(env.BOT_GIVE_UP_MS, 150000),
    // Silence after they said "let me check": nudge once after this long.
    nudgeAfterMs: num(env.NUDGE_AFTER_MS, 15000),
    // Real-call mode: only these caller numbers may make HoldPilot look up and call a real business.
    ownerNumbers: (env.OWNER_NUMBERS || '').split(',').map((s) => s.trim()).filter(Boolean),
    placesKey: env.GOOGLE_PLACES_API_KEY || '',
    // "lat,lng,radiusMeters" to favour nearby businesses in lookups.
    placesBias: (env.PLACES_BIAS || '40.7695,-74.0204,40000').split(',').map(Number),
    realMaxHoldSeconds: num(env.REAL_MAX_HOLD_SECONDS, 1800),
    realCallsPerDay: num(env.REAL_CALLS_PER_DAY, 10),
    // Ring the caller and read the result out loud (texts need A2P registration to arrive).
    reportByCall: env.REPORT_BY_CALL !== '0',
    // Typed requests for testing, on 127.0.0.1 only. 0 turns it off.
    localPort: num(env.LOCAL_PORT, 8096),
    // Where call history is saved so it survives restarts (the server sets data/jobs.json; tests keep it in memory).
    jobsFile: env.JOBS_FILE || undefined,
    // A missed result call is retried this many times in all, this far apart.
    reportTries: num(env.REPORT_TRIES, 3),
    reportRetryMs: num(env.REPORT_RETRY_MS, 120000),
    // Rough speaking rate, used to let the last sentence finish before ending a session.
    speechMsPerChar: num(env.SPEECH_MS_PER_CHAR, 65),
  };
}

export const httpUrl = (cfg, path) => `https://${cfg.publicHost}${path}`;
export const wsUrl = (cfg, path) => `wss://${cfg.publicHost}${path}`;
