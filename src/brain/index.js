import * as rules from './rules.js';
import { createLlm } from './llm.js';

// The brain: rules always run; Claude is consulted where rules are unsure.
// Anything that would expose the client's identity, money or a choice is decided by rules
// alone, so the model can never talk HoldPilot past those lines.
export function createBrain(cfg, { llm, log } = {}) {
  if (llm === undefined) llm = createLlm(cfg, log);
  return {
    usesLlm: Boolean(llm),
    rules,
    async decideHuman(job, utterance) {
      return completeAnswer(job, utterance, await this.decideHumanRaw(job, utterance));
    },
    async decideHumanRaw(job, utterance) {
      const byRule = rules.decideHuman(job, utterance);
      const hard = ['bridge', 'ask_callback', 'callback', 'giveup'].includes(byRule.type) && !byRule.soft;
      // A detail the owner said HoldPilot may give (customer number) is answered by rule, never escalated.
      if (!llm || hard || byRule.firm || byRule.facts) return byRule;
      const byLlm = await llm.decideHuman(job, utterance);
      if (!byLlm) return byRule;
      if (job.prefer === 'report' && ['bridge', 'ask_callback'].includes(byLlm.type)) return { type: 'giveup', needs: byLlm.needs || [] };
      if (byLlm.type === 'bridge' && job.prefer === 'callback') return { type: 'ask_callback', needs: byLlm.needs };
      return byLlm;
    },
    // Menu choice: rules first; Claude only for menus rules can't place.
    async chooseMenu(job, options, menuText, { looped }) {
      const task = `${job.task} ${job.summary}`;
      const digit = rules.chooseOption(options, task);
      if (digit) return { press: digit };
      if (llm && menuText) {
        const a = await llm.chooseMenu(job, menuText);
        if (a && !a.wait) return a;
        if (a?.wait && !looped) return null;
      }
      if (looped) {
        const fallback = rules.chooseOption(options, task, { allowFallback: true });
        return fallback ? { press: fallback } : { fail: true };
      }
      return null;
    },
    async classify(text, phase) {
      const kind = rules.classify(text);
      if (kind !== 'unknown' || !llm) return kind;
      return (await llm.classifyLine(text)) || 'unknown';
    },
    async extractRequest(utterance) {
      if (llm) {
        const x = await llm.extractRequest(utterance);
        if (x) return x;
      }
      const b = rules.extractBusiness(utterance);
      return {
        business: b?.business || '',
        location: b?.location || '',
        task: rules.summarizeTask(utterance),
        name: rules.extractName(utterance) || '',
        callback: rules.prefersCallback(utterance),
      };
    },
    // The caller's reply to a read-back: yes, no, a correction, or "just tell me".
    async updateRequest(current, reply) {
      if (llm) {
        const u = await llm.updateRequest(current, reply);
        if (u) return u;
      }
      const t = rules.normalize(reply);
      if (rules.isYes(t)) return { ...current, intent: 'yes' };
      if (/\b(look (it|that) up|on the web|online|just (tell|give) me|google it)\b/i.test(t)) return { ...current, intent: 'info_only' };
      if (rules.isNo(t) && t.split(/\s+/).length <= 3) return { ...current, intent: 'no' };
      const b = rules.extractBusiness(t);
      const rest = t.replace(/^(no|nope|actually|sorry)[,.!]?\s*/i, '');
      const place = /^(?:it'?s\s+)?(?:in|on|at|near)\s+([^.?!]+)/i.exec(rest);
      const verb = /^(?:please\s+)?(?:just\s+)?(?:ask|find|check|cancel|move|change|reschedule|book|get|confirm|tell|order|see)\b/i.test(rest);
      const task = verb ? rules.summarizeTask(rest) : '';
      return {
        ...current, intent: 'change',
        business: b?.business || current.business,
        location: b?.location || place?.[1]?.trim() || current.location,
        task: task && task !== 'handle a request' && !b ? task : current.task,
        name: rules.extractName(t) || current.name,
        callback: rules.prefersCallback(t) || current.callback,
      };
    },
    async summarizeCall(job) {
      return llm?.summarizeCall ? llm.summarizeCall(job) : null;
    },
    async openingLine(job) {
      return llm?.openingLine ? llm.openingLine(job) : null;
    },
    async summarizeTask(utterance) {
      const s = (llm && (await llm.summarizeTask(utterance))) || rules.summarizeTask(utterance);
      // A greeting alone is not a task; how to report back is not part of the task.
      if (!s || /\b(no task|just a greeting|greeting only|handle a request)\b/i.test(s)) return 'handle a request';
      return rules.stripReportWish(s) || 'handle a request';
    },
  };
}

// "The tallest / largest / biggest one": a price alone doesn't answer it. Before hanging up on a
// price with no size, ask once what that one is.
const SUPERLATIVE = /\b(tallest|largest|biggest|highest|longest|widest)\b/i;
const HAS_SIZE = /\b\d+(\.\d+)?\s*(-|to)?\s*(\d+(\.\d+)?\s*)?(ft|foot|feet|footer|inch|inches|in\.|cm|meters?|m|gallon|gal|quart|lbs?|pounds?|oz)\b|\d+\s*'|\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)[- ](foot|feet|footer)\b/i;
export function completeAnswer(job, utterance, action) {
  // "Largest" asked, and they list sizes ("8 to 10 feet, or 10 to 12 feet?"): the request itself
  // picks the biggest one listed, so name it instead of "either is fine" (bots need one detail).
  const picked = pickLargestSize(job, utterance, action);
  if (picked) return picked;
  // They asked us to pick ("Fraser fir, balsam fir, or potted?") and hadn't answered yet: never hang up
  // on a question. Say any option is fine and ask again (twice at most), then let it end.
  if ((action?.type === 'done' || action?.type === 'giveup') && job.prefer === 'report' && /\?\s*$/.test(String(utterance || ''))
      && /\bor\b/i.test(utterance) && !/\$\s?\d|\d+\s*(dollars|bucks)/i.test(utterance) && (job.choiceNudges || 0) < 2) {
    job.choiceNudges = (job.choiceNudges || 0) + 1;
    return { type: 'say', text: rules.reportNudge(job) };
  }
  if (action?.type !== 'done' || job.askedSize) return action;
  const task = `${job.task || ''} ${job.summary || ''}`;
  if (!SUPERLATIVE.test(task)) return action;
  const said = (job.transcript || []).filter((l) => l.who !== 'HoldPilot' && l.who !== 'You' && l.who !== 'system').map((l) => l.text).join(' ');
  if (HAS_SIZE.test(`${said} ${utterance} ${action.answer || ''}`)) return action;
  job.askedSize = true;
  const word = (task.match(SUPERLATIVE) || [])[1]?.toLowerCase() === 'tallest' ? 'tall' : 'big';
  return { type: 'say', text: `Thanks. And how ${word} is that one?` };
}

const BIGGEST = /\b(tallest|largest|biggest|highest)\b/i;
export function pickLargestSize(job, utterance, action) {
  if (job.prefer !== 'report' || (job.sizePicks || 0) >= 2 || !['say', 'done', 'giveup'].includes(action?.type)) return null;
  if (!BIGGEST.test(`${job.task || ''} ${job.summary || ''}`)) return null;
  const t = String(utterance || '');
  if (!/\?\s*$/.test(t) || /\$\s?\d/.test(t)) return null;
  // "8 to 10 feet", "10-12 ft", "7 to 8 foot": take the range with the highest top number.
  const ranges = [...t.matchAll(/\b(\d{1,2}(?:\.\d)?)\s*(?:to|-|–)\s*(\d{1,2}(?:\.\d)?)\s*(?:feet|foot|ft)?\b/gi)]
    .map((m) => ({ lo: m[1], hi: m[2], top: Number(m[2]) })).filter((r) => r.top > 0 && r.top < 40);
  if (!ranges.length) return null;
  const best = ranges.sort((a, b) => b.top - a.top)[0];
  job.sizePicks = (job.sizePicks || 0) + 1;
  return { type: 'say', picked: true, text: `The biggest one, ${best.lo} to ${best.hi} feet, please. Any kind is fine.` };
}
