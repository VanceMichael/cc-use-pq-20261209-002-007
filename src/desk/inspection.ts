import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { HandoffReceipt } from '../custody/receipt.js';
import { DeskFault } from '../protocol/format.js';
import { readingKey, type DecodedSurvey } from '../protocol/survey.js';

export async function readOfflinePacket(path: string, budget: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const initial = await file.stat();
    if (!initial.isFile()) {
      throw new DeskFault('invalid', 'input must be a regular packet file');
    }
    if (initial.size > budget) {
      throw new DeskFault('too-large', 'offline packet exceeds the byte limit');
    }
    const data = Buffer.alloc(initial.size);
    let position = 0;
    while (position < data.length) {
      const result = await file.read(data, position, data.length - position, position);
      if (result.bytesRead === 0) {
        throw new DeskFault('conflict', 'packet changed while it was being read');
      }
      position += result.bytesRead;
    }
    const guard = Buffer.alloc(1);
    const remainder = await file.read(guard, 0, 1, position);
    const final = await file.stat();
    if (remainder.bytesRead || final.mtimeMs !== initial.mtimeMs || final.ctimeMs !== initial.ctimeMs) {
      throw new DeskFault('conflict', 'packet changed while it was being read');
    }
    return data;
  } finally {
    await file.close();
  }
}

interface AuditIssue {
  kind: 'phase' | 'object' | 'binding' | 'dates' | 'sender' | 'coverage' | 'delta';
  scope: string;
  detail: string;
}

export function explainReceipt(
  receipt: HandoffReceipt,
  arrival: DecodedSurvey,
  returned: DecodedSurvey,
  baseline?: DecodedSurvey,
) {
  const issues: AuditIssue[] = [];
  if (arrival.phase !== 'arrival' || returned.phase !== 'return') {
    issues.push({ kind: 'phase', scope: receipt.id, detail: 'the two packets do not record arrival and return' });
  }
  if (arrival.objectId !== receipt.objectId || returned.objectId !== receipt.objectId) {
    issues.push({ kind: 'object', scope: receipt.objectId, detail: 'both packets must describe the receipted object' });
  }
  if (receipt.surveyId !== returned.id || receipt.surveyFingerprint !== returned.fingerprint) {
    issues.push({ kind: 'binding', scope: receipt.surveyId, detail: 'return survey does not match signed identity' });
  }
  if (arrival.observedAt >= returned.observedAt || receipt.issuedAt < returned.observedAt) {
    issues.push({ kind: 'dates', scope: receipt.id, detail: 'arrival, return and receipt dates are out of sequence' });
  }
  if (returned.institution !== receipt.from || arrival.institution !== receipt.from) {
    issues.push({ kind: 'sender', scope: receipt.from, detail: 'sender differs from the original survey institution' });
  }
  const readings = (packet: DecodedSurvey) =>
    new Map(packet.readings.map(row => [readingKey(row.zone, row.metric), row.value]));
  const baselineReadings = readings(arrival);
  const end = readings(returned);
  const claimed = new Map(receipt.entries.map(row => [readingKey(row.zone, row.metric), row]));
  const keys = [...new Set([...baselineReadings.keys(), ...end.keys(), ...claimed.keys()])].sort();
  for (const key of keys) {
    const before = baselineReadings.get(key);
    const after = end.get(key);
    const entry = claimed.get(key);
    if (before === undefined || after === undefined || entry === undefined) {
      issues.push({ kind: 'coverage', scope: key, detail: 'measurement is absent from a packet or the receipt' });
    } else if (after - before !== entry.delta) {
      issues.push({ kind: 'delta', scope: key, detail: 'signed delta differs from the supplied observations' });
    }
  }
  let origin: DecodedSurvey | undefined;
  if (baseline) {
    if (baseline.objectId !== receipt.objectId) {
      issues.push({ kind: 'object', scope: receipt.objectId, detail: 'baseline packet must describe the receipted object' });
    }
    if (baseline.id !== receipt.baselineId || baseline.fingerprint !== receipt.baselineFingerprint) {
      issues.push({ kind: 'binding', scope: receipt.baselineId, detail: 'baseline survey does not match signed identity' });
    } else {
      origin = baseline;
    }
  } else if (receipt.baselineFingerprint === arrival.fingerprint && receipt.baselineId === arrival.id) {
    origin = arrival;
  }
  if (origin) {
    const first = readings(origin);
    for (const key of keys) {
      const initial = first.get(key);
      const after = end.get(key);
      const entry = claimed.get(key);
      if (initial === undefined || after === undefined || entry === undefined) {
        issues.push({ kind: 'coverage', scope: key, detail: 'measurement is absent from the baseline or the receipt' });
      } else if (after - initial !== entry.cumulative) {
        issues.push({ kind: 'delta', scope: key, detail: 'signed cumulative differs from the baseline observations' });
      }
    }
  }
  return { consistent: issues.length === 0, receipt: receipt.id, checkedMeasurements: keys.length, issues };
}

export interface ChainLink {
  leg: number;
  id: string;
  from: string;
  to: string;
}

export interface ChainReport {
  object: string | null;
  completed: ChainLink[];
  pending: (ChainLink & { reason: string })[];
  repeated: string[];
  conflicts: { leg: number; ids: string[] }[];
  consistent: boolean;
}

function link(receipt: HandoffReceipt): ChainLink {
  return { leg: receipt.leg, id: receipt.id, from: receipt.from, to: receipt.to };
}

export function verifyChain(receipts: readonly HandoffReceipt[]): ChainReport {
  const unique = new Map<string, HandoffReceipt>();
  const repeated: string[] = [];
  for (const receipt of receipts) {
    const key = JSON.stringify(receipt);
    if (unique.has(key)) {
      repeated.push(receipt.id);
    } else {
      unique.set(key, receipt);
    }
  }
  const object = unique.size ? [...unique.values()][0].objectId : null;
  const pending: (ChainLink & { reason: string })[] = [];
  const byLeg = new Map<number, HandoffReceipt[]>();
  for (const receipt of unique.values()) {
    if (receipt.objectId !== object) {
      pending.push({ ...link(receipt), reason: 'receipt names a different object' });
      continue;
    }
    byLeg.set(receipt.leg, [...byLeg.get(receipt.leg) ?? [], receipt]);
  }
  const conflicts = [...byLeg.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([leg, group]) => ({ leg, ids: [...new Set(group.map(receipt => receipt.id))].sort() }));
  const completed: ChainLink[] = [];
  let expect = 0;
  let previousId = '';
  let previousTo = '';
  for (;;) {
    const group = byLeg.get(expect) ?? [];
    if (group.length !== 1) {
      break;
    }
    const candidate = group[0];
    if (candidate.previous !== previousId || (expect > 0 && candidate.from !== previousTo)) {
      break;
    }
    completed.push(link(candidate));
    previousId = candidate.id;
    previousTo = candidate.to;
    expect += 1;
  }
  const done = new Set(completed.map(row => row.id));
  for (const [leg, group] of [...byLeg.entries()].sort((left, right) => left[0] - right[0])) {
    for (const receipt of group) {
      if (done.has(receipt.id)) {
        continue;
      }
      const reason = group.length > 1 ? 'conflicting handoffs for this leg'
        : leg > expect ? 'missing predecessor'
        : 'chain link does not continue the completed handoffs';
      pending.push({ ...link(receipt), reason });
    }
  }
  return { object, completed, pending, repeated, conflicts, consistent: conflicts.length === 0 };
}
