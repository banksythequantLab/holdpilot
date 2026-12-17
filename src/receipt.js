import { forUser } from './brain/rules.js';
import { reportTwiml } from './twiml.js';
import { httpUrl } from './config.js';

// The text summary. Deterministic on purpose: a receipt should never be creative.
const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s || '');
const hhmm = (d = new Date()) => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

export function buildReceipt(job, cfg) {
  const biz = job.business?.name || cfg.businessName;
  const bizNumber = job.business?.number || cfg.businessNumber;
  const rep = job.repName ? `${job.repName} at ${biz}` : biz;
  const o = job.outcome || { type: 'failed', reason: 'the call ended early' };
  const about = clip(forUser(job.summary), 90);
  const needs = job.needs.length ? ` Have ready: ${job.needs.join(', ')}.` : '';
  switch (o.type) {
    case 'bridged':
      return clip(`HoldPilot: connected you with ${rep} at ${hhmm()} about "${about}". Before you joined they said: "${clip(o.lastRepLine, 140)}"`, 320);
    case 'callback':
      return clip(`HoldPilot: ${rep} will call you back ${o.when} at ${job.userNumber} about "${about}".${needs}`, 320);
    case 'answer':
      return clip(`HoldPilot: ${rep} says: "${clip(o.answer, 200)}" (re: ${about})`, 320);
    default:
      return clip(`HoldPilot couldn't finish "${about}": ${o.reason}. It got as far as: ${job.phaseReached}. You can call ${biz} at ${bizNumber || 'their main number'}.`, 320);
  }
}

// What HoldPilot says when it rings you back with the result.
export function buildSpokenReport(job, cfg) {
  const biz = job.business?.name || cfg.businessName;
  const rep = job.repName ? `${job.repName} at ${biz}` : biz;
  const o = job.outcome || { type: 'failed', reason: 'the call ended early' };
  const about = forUser(job.summary);
  const needs = job.needs.length ? ` Have ready: ${job.needs.join(', ')}.` : '';
  switch (o.type) {
    case 'answer': return `HoldPilot here, about your call to ${biz}. ${o.answer}`;
    case 'callback': return `HoldPilot here. ${rep} will call you back ${o.when} about ${about}.${needs}`;
    default: return `HoldPilot here. I couldn't ${about}, because ${o.reason}.`;
  }
}

// Send once, whatever path the call took to get here.
export async function finalize(job, ctx) {
  if (job.receiptSent) return job.receipt;
  if (job.retryPending) return null; // calling the business again; the receipt comes after that call
  job.receiptSent = true;
  if (!job.outcome) job.outcome = { type: 'failed', reason: 'the call ended before the task was done' };
  // Reached a person (or a store's assistant) but not put through: let Claude say what was actually learned.
  const talked = ['human', 'ask_callback', 'bridging'].includes(job.phaseReached) || job.outcome.type === 'answer';
  if (talked && job.outcome.type !== 'bridged' && job.outcome.type !== 'callback' && ctx.brain?.summarizeCall) {
    const summary = await ctx.brain.summarizeCall(job).catch(() => null);
    if (summary) job.outcome = { type: 'answer', answer: summary };
  }
  job.receipt = buildReceipt(job, ctx.cfg);
  job.setStatus('finished');
  if (!ctx.cfg.sendSms) {
    job.log('system', `Receipt: ${job.receipt}`);
  } else {
    try {
      await ctx.telephony.sendSms({ to: job.userNumber, body: job.receipt });
      job.log('system', `Receipt texted: ${job.receipt}`);
    } catch (err) {
      job.log('system', `Receipt text failed (${err.message}). Receipt: ${job.receipt}`);
    }
  }
  // You were already put through to the business on a bridged call; otherwise ring you with the result.
  if (ctx.cfg.reportByCall && job.outcome.type !== 'bridged') {
    job.spokenReport = buildSpokenReport(job, ctx.cfg);
    if (ctx.cfg.publicHost) job.log('system', `Call page: https://${ctx.cfg.publicHost}/call/${job.id}?t=${job.token}`);
    await placeReportCall(ctx, job);
  }
  return job.receipt;
}

// Ring the caller with the result. A missed ring (no answer, busy) is retried by /voice/report-status.
export async function placeReportCall(ctx, job) {
  job.reportTries = (job.reportTries || 0) + 1;
  try {
    await ctx.telephony.placeCall({
      to: job.userNumber,
      twiml: reportTwiml(job.spokenReport, ctx.cfg, job),
      timeout: ctx.cfg.joinTimeoutSeconds,
      statusCallback: httpUrl(ctx.cfg, `/voice/report-status?job=${job.id}&t=${job.token}`),
    });
    job.log('system', job.reportTries === 1 ? `Calling you with the result: ${job.spokenReport}` : `Calling you again with the result (try ${job.reportTries}).`);
  } catch (err) {
    job.log('system', `Result call failed: ${err.message}`);
  }
}
