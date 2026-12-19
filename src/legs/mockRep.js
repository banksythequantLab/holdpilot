// "Maria", the scripted rep at the mock clinic. Scripted on purpose so judges get the
// same call at any hour. She does not know or care that the caller is an AI.
export function handleMockRep(socket, ctx) {
  const { cfg } = ctx;
  const send = (m) => socket.readyState === 1 && socket.send(JSON.stringify(m));
  const say = (text) => send({ type: 'text', token: text, last: true });
  const endAfter = (text) => setTimeout(() => send({ type: 'end' }), text.length * cfg.speechMsPerChar + 500);
  let state = 'open';
  let saidWait = false;

  // Only an actual request for a callback, not "they'd like … and call them back with the result".
  const CALLBACK = /\b(could|can|would) (someone|you) call (them|him|her|me) back\b|\bcall (them|him|her|me) back (later|at|between|when)\b|\bcallback\b/i;

  socket.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type !== 'prompt' || !msg.last || state === 'closed') return;
    const t = (msg.voicePrompt || '').trim();
    if (!t) return;

    if (state === 'callback') {
      if (/thank|goodbye|bye|expect/i.test(t)) { state = 'closed'; const s = "You're welcome. Goodbye."; say(s); endAfter(s); }
      return;
    }
    const WAIT = /one moment|bringing|joining|onto the line|on the line|patience/i;
    const REQUEST = /resched|move|appointment|cleaning|book|change|schedul/i;
    if (WAIT.test(t) && !REQUEST.test(t) && !CALLBACK.test(t)) {
      if (!saidWait) { saidWait = true; say("No problem, I'll wait."); }
      return;
    }
    if (CALLBACK.test(t)) {
      state = 'callback';
      return say('Sure. I can call them back between 2 and 3 this afternoon. I will need their date of birth when I call.');
    }
    if (state === 'open') {
      if (REQUEST.test(t)) {
        state = 'offered';
        return say("I can help with that. I have Tuesday at 3 PM or Thursday at 9 AM. Which works, and I'll need the patient's date of birth to confirm.");
      }
      if (/hours|open|location/i.test(t)) return say('We are open 8 to 5, Monday through Friday.');
      return say('Sorry, could you say that again?');
    }
    if (state === 'offered') {
      const day = /tuesday/i.test(t) ? 'Tuesday at 3 PM' : /thursday/i.test(t) ? 'Thursday at 9 AM' : null;
      if (day) {
        state = 'closed';
        const s = `Perfect, you're booked for ${day}. We'll send a confirmation. Thanks for calling ${cfg.businessName}. Goodbye.`;
        say(s); return endAfter(s);
      }
      return say('Take your time. Tuesday at 3 PM or Thursday at 9 AM?');
    }
  });
}
