import Anthropic from '@anthropic-ai/sdk';

// Claude, used for the parts of a real call that rules can't handle well. Every method
// returns null on error, timeout or a malformed answer, and the caller falls back to rules.

const RULES = `Rules you never break:
- You are an AI assistant and say so if asked. Never pretend to be the client.
- Never provide or guess identity details (date of birth, account or member numbers, SSN, card numbers), never make payments, never choose between options for the client, never agree to terms or cancellations.
- When the business needs identity, a choice, approval or anything you were not given, the client must handle it.`;

const HUMAN_SYSTEM = `You are HoldPilot, an AI phone assistant on a live call with a person at a business, calling on behalf of a client.
${RULES}
- Speak in one or two short, natural sentences. No lists. Answer only with facts given below.
- Never say "my client". Ask the business directly and plainly, the way a person on the phone would.
- Ask only for what the task says. Never add conditions or details the client did not give (potted, a size, a brand, a color).
- If what they say is plainly meant for someone else where they are (a customer at the register: "just put your card there"; a coworker), it is not an answer to you: reply {"type":"wait"} and let them finish.
- If they misheard you (they repeat back a word you never said, like "TELUS" for "tallest"), never repeat the word they misheard: say it again in different, plainer words ("your biggest Christmas tree, the one with the most feet of height").
- With a store's automated assistant, use short, common words its search would match (biggest, Christmas tree, price).
Reply with ONLY a JSON object in one of these shapes:
{"type":"wait"}                         the person is looking something up, put you on a brief hold, or is transferring you, or is reporting progress without the answer yet (e.g. "I found several options"), or made a statement that neither answers the task nor asks you anything (they are usually still talking)
{"type":"say","text":"..."}             answer a simple question or restate the request, using only the facts given
{"type":"transfer"}                     they offer to transfer you to a department or person who may know (accept it: someone there can answer)
{"type":"bridge","needs":["..."]}       the client must join now; needs = what the business needs from them
{"type":"ask_callback"}                 ask the business to call the client back instead
{"type":"callback","when":"..."}        the business agreed to call back; when = their words for the time
{"type":"done","answer":"..."}          the task is complete or the question is answered; answer = the result in one sentence`;

const MENU_SYSTEM = `You are HoldPilot, an AI assistant navigating a business's automated phone menu for a client.
${RULES}
- Never enter account numbers, dates of birth, PINs or other identity details. If the menu asks for them, choose the representative option, or wait if there is none.
- Prefer the option that matches the task; otherwise the option to reach a person (representative, operator, "all other questions", 0).
Reply with ONLY a JSON object:
{"press":"2"}            press one key (digits, * or #)
{"say":"appointments"}   speak a short phrase, only if the menu asks you to say something
{"wait":true}            the menu has not finished, or nothing fits yet`;

const LINE_SYSTEM = `Classify what was just heard on a phone line where an assistant is waiting on hold for a business.
Reply with ONLY one word:
menu    - an automated menu listing options
hold    - a recorded hold message, an announcement, or anything automated
human   - a live person has picked up and is speaking to the caller
closed  - the business is closed, or it is voicemail asking to leave a message
unknown - cannot tell`;

const EXTRACT_SYSTEM = `A caller is asking a phone assistant to call a business for them. Extract the request.
Reply with ONLY a JSON object:
{"business":"name of the business to call, as said","location":"town, neighbourhood or street if said, else empty","task":"what to do, as a short verb phrase in the third person using 'their' (example: move their Thursday dental cleaning to next week)","name":"the name the matter is under, if said, else empty","callback":true or false (true if they do not want to be connected or handed the call, or only want the information relayed back to them)}
Use empty strings for anything not said. Do not invent details.`;

const UPDATE_SYSTEM = `A phone assistant read a plan back to a caller and the caller replied. Decide what the reply means.
Reply with ONLY a JSON object:
{"intent":"yes|no|change|info_only|question","business":"...","location":"...","task":"...","name":"...","callback":true|false}
- yes: they approve the plan as is.
- no: they reject it without saying what to change.
- change: they correct or add something; return the FULL updated fields (copy unchanged fields from the current plan).
- info_only: they only want a fact (like opening hours) and not a phone call.
- question: they ask something else.
task is a short verb phrase in the third person using 'their'. callback is true when they say they don't want to be connected, put on the line or handed the call, or just want the answer relayed back. Never invent details.`;

const parseJson = (raw) => JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));

export function createLlm(cfg, log = null) {
  if (!cfg.anthropicKey) return null;
  const client = new Anthropic({ apiKey: cfg.anthropicKey, timeout: cfg.llmTimeoutMs, maxRetries: 0 });

  // Thinking is turned off: these are short, latency-critical replies, and newer models
  // otherwise spend the whole token budget thinking and return no answer at all.
  let thinkingParam = { thinking: { type: 'disabled' } };
  async function ask(system, user, maxTokens = 200, timeout = cfg.llmTimeoutMs) {
    const body = { model: cfg.llmModel, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }], ...thinkingParam };
    let msg;
    try {
      msg = await client.messages.create(body, { timeout });
    } catch (err) {
      // A model that refuses the setting: drop it, give thinking room, and try once more.
      if (err?.status === 400 && /thinking/i.test(err.message || '') && thinkingParam.thinking) {
        thinkingParam = {};
        log?.warn({ err: err.message }, 'model refused thinking:disabled; retrying without it');
        msg = await client.messages.create({ ...body, thinking: undefined, max_tokens: maxTokens + 1024 }, { timeout: timeout + 3000 });
      } else {
        log?.warn({ err: err?.message, status: err?.status }, 'Claude call failed; using rules');
        throw err;
      }
    }
    const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    if (!text || msg.stop_reason === 'max_tokens') log?.warn({ stop: msg.stop_reason }, 'Claude reply empty or cut off; using rules');
    return text;
  }
  const facts = (job) => `Business: ${job.business?.name || 'the business'}
Client name: ${job.name === 'my client' ? 'not given; call them "a customer"' : job.name}
Client callback number: ${job.userNumber}
Client prefers: ${job.prefer === 'report' ? 'NOT to join and NOT to be called back by the business. HoldPilot only gathers the information and reports it back itself. Never ask for a callback or a transfer. If asked to choose between options (live or artificial, size, style, color), never pick one and never invent a preference the client did not state: say either is fine and repeat what the client wants, for example "Either is fine, I am just looking for" and then the task in its own words (largest stays largest, tallest stays tallest). If they cannot answer, reply done and put what they said in answer.' : job.prefer === 'callback' ? 'a callback from the business, not to join the call' : 'to join the call when needed'}
Task: ${job.summary}`;

  return {
    async decideHuman(job, utterance) {
      try {
        const recent = job.transcript.slice(-10).map((l) => `${l.who}: ${l.text}`).join('\n');
        const raw = await ask(HUMAN_SYSTEM, `${facts(job)}\n\nCall so far:\n${recent}\n\nThe person just said: "${utterance}"\nYour JSON action:`);
        const a = parseJson(raw);
        const ok = ['wait', 'say', 'bridge', 'ask_callback', 'callback', 'done'].includes(a.type);
        if (!ok || (a.type === 'say' && !a.text) || (a.type === 'callback' && !a.when)) return null;
        return a;
      } catch {
        return null;
      }
    },
    async chooseMenu(job, menuText) {
      try {
        const a = parseJson(await ask(MENU_SYSTEM, `${facts(job)}\n\nThe menu said: "${menuText}"\nYour JSON action:`, 60));
        if (a.press && /^[0-9*#]$/.test(String(a.press))) return { press: String(a.press) };
        if (a.say && typeof a.say === 'string' && a.say.length < 60) return { say: a.say };
        if (a.wait) return { wait: true };
        return null;
      } catch {
        return null;
      }
    },
    async classifyLine(text) {
      try {
        const w = (await ask(LINE_SYSTEM, `Heard: "${text}"`, 5)).toLowerCase().replace(/[^a-z]/g, '');
        return ['menu', 'hold', 'human', 'closed', 'unknown'].includes(w) ? w : null;
      } catch {
        return null;
      }
    },
    async extractRequest(utterance) {
      try {
        const a = parseJson(await ask(EXTRACT_SYSTEM, utterance, 200, Math.max(cfg.llmTimeoutMs, 4000)));
        const s = (v) => (typeof v === 'string' ? v.trim() : '');
        return { business: s(a.business), location: s(a.location), task: s(a.task).replace(/[."]+$/, ''), name: s(a.name), callback: a.callback === true };
      } catch {
        return null;
      }
    },
    async updateRequest(current, reply) {
      try {
        const a = parseJson(await ask(UPDATE_SYSTEM, `Current plan: ${JSON.stringify(current)}\nCaller replied: "${reply}"\nYour JSON:`, 200, Math.max(cfg.llmTimeoutMs, 4000)));
        const s = (v, d) => (typeof v === 'string' && v.trim() ? v.trim() : d);
        if (!['yes', 'no', 'change', 'info_only', 'question'].includes(a.intent)) return null;
        return {
          intent: a.intent,
          business: s(a.business, current.business), location: s(a.location, current.location),
          task: s(a.task, current.task).replace(/[."]+$/, ''), name: s(a.name, current.name),
          callback: typeof a.callback === 'boolean' ? a.callback : current.callback,
        };
      } catch {
        return null;
      }
    },
    // One or two sentences for the caller about how the call went, from the transcript.
    async summarizeCall(job) {
      try {
        const lines = job.transcript.filter((l) => l.who !== 'system').slice(-40).map((l) => `${l.who}: ${l.text}`).join('\n');
        const out = await ask(
          `You report the result of a phone call to the person who asked for it. In at most two short sentences, say what ${job.business?.name || 'the business'} said that answers the task, with exact prices, sizes or times. If they did not answer it, say so plainly and why (for example: their automated assistant needed an item number). Report only what they said: do not add doubts, caveats, guesses or advice of your own. Leave out side offers (texting a link, product details, a transfer) and anything about what the caller did or did not request. Speak to the person as "you". No greeting.`,
          `Task: ${job.summary}\n\nCall:\n${lines}`, 150, 6000);
        if (!out || out.length >= 400) return null;
        // Keep it to what was said: drop a closing sentence of advice ("You'll need to...", "Try...").
        const kept = out.split(/(?<=[.!?])\s+/).filter((x, i, all) => !(i === all.length - 1 && i > 0 && /^(you('ll| will)? (need|may want|might want|should|could)|try |consider |it may be best)/i.test(x)));
        return kept.join(' ');
      } catch {
        return null;
      }
    },
    // The first thing said to the person who picks up, written while we are still on hold.
    async openingLine(job) {
      try {
        const out = await ask(
          `Write what an AI phone assistant says first to an employee who just answered the phone at ${job.business?.name || 'a business'}. Start with exactly "quick question from an AI assistant${job.name === 'my client' ? '' : ` for ${job.name}`}:" then the task as one short, plain question, the way a friendly regular customer would ask it. One sentence, at most 20 words in all. Busy staff hang up on a long robotic start, so keep it to one breath. No greeting word (it is added separately), no "my client", no "just", no added details the task does not give. Reply with the words only.`,
          `Task: ${job.summary}`, 80, 6000);
        const line = out.replace(/^["']|["']$/g, '').trim();
        // The AI disclosure is required, inside the opening line itself (the question may come first).
        return /^quick question from an AI assistant\b/i.test(line) && line.split(/\s+/).length <= 26 ? line : null;
      } catch {
        return null;
      }
    },
    async summarizeTask(utterance) {
      try {
        const out = await ask(
          'Rewrite the caller\'s request as a short verb phrase in the third person using "their" (example: "move their Thursday dental cleaning to next week, afternoons"). Keep its meaning exactly: asking whether something is available is not booking it ("find out if they have an opening next Tuesday afternoon for a cleaning"). Drop names, pleasantries, and how the caller wants to hear back (call me back, let me know). If no task is stated at all (only a greeting or a name), reply exactly: handle a request. Reply with the phrase only.',
          utterance, 60);
        return out && out.length < 200 ? out.replace(/[."]+$/g, '').replace(/^"/, '') : null;
      } catch {
        return null;
      }
    },
  };
}
