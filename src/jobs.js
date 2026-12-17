import { randomUUID, randomBytes } from 'node:crypto';

// In-memory job store. One job = one task HoldPilot is handling for one caller.
export function createJobStore() {
  const jobs = new Map();
  const recent = new Map(); // caller -> timestamps of recent jobs

  return {
    get: (id) => jobs.get(id),
    all: () => [...jobs.values()],
    allowed(caller, maxPerHour, now = Date.now()) {
      const list = (recent.get(caller) || []).filter((t) => now - t < 3600_000);
      recent.set(caller, list);
      return list.length < maxPerHour;
    },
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
        log(who, text) {
          this.transcript.push({ at: new Date().toISOString(), who, text });
        },
        setStatus(s) {
          this.status = s;
          if (s !== 'finished') this.phaseReached = s;
        },
      };
      jobs.set(job.id, job);
      recent.set(userNumber, [...(recent.get(userNumber) || []), Date.now()]);
      return job;
    },
  };
}

export function publicView(job) {
  const { id, createdAt, summary, status, phaseReached, repName, needs, outcome, receipt, transcript, business } = job;
  return { id, createdAt, business: { name: business?.name, address: business?.address, real: Boolean(business?.real) }, summary, status, phaseReached, repName, needs, outcome, receipt, transcript };
}
