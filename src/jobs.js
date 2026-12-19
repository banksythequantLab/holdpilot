import { randomUUID, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const KEEP = 500; // most recent jobs kept on disk

function withMethods(job) {
  job.log = function log(who, text) { this.transcript.push({ at: new Date().toISOString(), who, text }); };
  job.setStatus = function setStatus(s) { this.status = s; if (s !== 'finished') this.phaseReached = s; };
  return job;
}

// Job store. One job = one task HoldPilot is handling for one caller. With `file`, jobs are saved to
// disk every few seconds and loaded at start, so call pages and /calls survive a restart.
export function createJobStore({ file } = {}) {
  const jobs = new Map();
  const recent = new Map(); // caller -> timestamps of recent jobs
  if (file) {
    try {
      for (const j of JSON.parse(readFileSync(file, 'utf8'))) {
        // A call that was live when the server stopped can't continue.
        if (j.status !== 'finished') { j.status = 'finished'; j.outcome ||= { type: 'failed', reason: 'HoldPilot restarted during the call' }; }
        jobs.set(j.id, withMethods({ ...j, hooks: {} }));
      }
    } catch { /* first run, or an unreadable file: start empty */ }
    let last = '';
    const save = () => {
      const list = [...jobs.values()].slice(-KEEP).map(({ hooks, log, setStatus, ...rest }) => rest);
      const text = JSON.stringify(list);
      if (text === last) return;
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(`${file}.tmp`, text);
        renameSync(`${file}.tmp`, file);
        last = text;
      } catch { /* disk trouble must never stop a call */ }
    };
    setInterval(save, 3000).unref();
    process.once('beforeExit', save);
  }

  return {
    get: (id) => jobs.get(id),
    all: () => [...jobs.values()],
    allowed(caller, maxPerHour, now = Date.now()) {
      const list = (recent.get(caller) || []).filter((t) => now - t < 3600_000);
      recent.set(caller, list);
      return list.length < maxPerHour;
    },
    all() { return [...jobs.values()]; },
    realCallsToday(now = Date.now()) {
      const day = new Date(now).toDateString();
      return [...jobs.values()].filter((j) => j.business?.real && new Date(j.createdAt).toDateString() === day).length;
    },
    create({ userNumber, task, summary, name, prefer, business, facts }) {
      const job = {
        id: randomUUID().slice(0, 8),
        token: randomBytes(12).toString('hex'),
        createdAt: new Date().toISOString(),
        userNumber, task, summary, name, prefer, // prefer: 'bridge' | 'callback'
        business, // { name, number, address, real }
        facts: facts && Object.keys(facts).length ? { ...facts } : undefined, // details the owner said HoldPilot may give
        status: 'queued', // queued, menu, hold, human, bridging, bridged, finished
        phaseReached: 'queued',
        repName: null,
        needs: [],
        briefing: null,
        outcome: null, // { type: 'bridged'|'callback'|'answer'|'failed', ... }
        receipt: null,
        receiptSent: false,
        transcript: [],
        hooks: {}, // onUserJoined / onUserUnavailable, set by the business leg
      };
      withMethods(job);
      jobs.set(job.id, job);
      recent.set(userNumber, [...(recent.get(userNumber) || []), Date.now()]);
      return job;
    },
  };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// One readable page per call: what was asked, how it ended, and every line said.
export function callPage(job) {
  const ended = job.outcome ? `${job.outcome.type}${job.outcome.when ? ` (${job.outcome.when})` : ''}` : job.status;
  const rows = job.transcript.map((t) => {
    const who = t.who === 'HoldPilot' ? 'hp' : t.who === 'system' ? 'sys' : 'them';
    return `<tr class="${who}"><td class="t">${esc(new Date(t.at).toLocaleTimeString('en-US', { timeZone: 'America/New_York' }))}</td><td class="w">${esc(t.who)}</td><td>${esc(t.text)}</td></tr>`;
  }).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>HoldPilot call: ${esc(job.business?.name)}</title>
<style>body{font:15px/1.45 system-ui,sans-serif;max-width:860px;margin:24px auto;padding:0 16px;color:#1a1a1a}h1{font-size:22px;margin:0 0 4px}.meta{color:#555;margin-bottom:16px}.box{background:#f4f6f8;border-radius:8px;padding:12px 14px;margin-bottom:18px}table{border-collapse:collapse;width:100%}td{padding:6px 8px;vertical-align:top;border-bottom:1px solid #eee}.t{color:#888;white-space:nowrap;font-size:13px}.w{font-weight:600;white-space:nowrap}tr.hp .w{color:#0b62d6}tr.sys td{color:#777;font-size:13px}</style></head><body>
<h1>${esc(job.business?.name || 'Call')}</h1><div class="meta">${esc(job.business?.address || '')} · ${esc(new Date(job.createdAt).toLocaleString('en-US', { timeZone: 'America/New_York' }))} · ended: ${esc(ended)}</div>
<div class="box"><b>Asked:</b> ${esc(job.summary)}${job.receipt ? `<br><b>Result:</b> ${esc(job.receipt)}` : ''}</div>
<table>${rows}</table></body></html>`;
}

export function publicView(job) {
  const { id, createdAt, summary, status, phaseReached, repName, needs, outcome, receipt, transcript, business } = job;
  return { id, createdAt, business: { name: business?.name, address: business?.address, real: Boolean(business?.real) }, summary, status, phaseReached, repName, needs, outcome, receipt, transcript };
}
