import { Conservation } from '../conservation/assessment.js';
import { DeskFault, digest, integer, token } from '../protocol/format.js';
import { Catalogue } from '../register/catalog.js';
import { CollectionDatabase } from '../register/database.js';
import { sealReceipt } from './receipt.js';

export interface HandoffRequest {
  id: string;
  objectId: string;
  surveyId: string;
  from: string;
  to: string;
  issuedAt: number;
  seal: string;
}

export interface HandoffResult {
  receipt: Buffer;
  repeated: boolean;
}

export class Custody {
  private readonly key: Buffer;

  constructor(
    private readonly db: CollectionDatabase,
    private readonly catalogue: Catalogue,
    private readonly conservation: Conservation,
    key: Buffer,
  ) {
    if (key.length !== 32) {
      throw new DeskFault('invalid', 'handoff signing key must be 32 bytes');
    }
    this.key = Buffer.from(key);
  }

  issue(request: HandoffRequest): HandoffResult {
    for (const [label, value] of [
      ['handoff id', request.id], ['object id', request.objectId], ['survey id', request.surveyId],
      ['sender', request.from], ['receiver', request.to], ['seal', request.seal],
    ] as const) {
      token(value, label);
    }
    integer(request.issuedAt, 'handoff time', 0, 8_640_000_000_000_000);
    const requestHash = digest(JSON.stringify([
      request.id, request.objectId, request.surveyId, request.from, request.to, request.issuedAt, request.seal,
    ])).toString('hex');
    return this.db.write(() => {
      const old = this.db.query.prepare('SELECT request_sha,receipt FROM handoffs WHERE id=?').get(request.id);
      if (old) {
        if (old.request_sha !== requestHash || !(old.receipt instanceof Uint8Array)) {
          throw new DeskFault('conflict', 'handoff id already identifies a different receipt');
        }
        return { receipt: Buffer.from(old.receipt), repeated: true };
      }
      const loan = this.catalogue.loan(request.objectId);
      if (loan.status !== 'held') {
        throw new DeskFault('conflict', 'object is outside the handoff stage');
      }
      this.catalogue.requireOpen(request.from);
      this.catalogue.requireOpen(request.to);
      const stops = this.catalogue.stops(loan.id);
      const leg = stops.indexOf(loan.custodian);
      if (leg < 0) {
        throw new DeskFault('conflict', 'object is outside the handoff stage');
      }
      const next = leg + 1 < stops.length ? stops[leg + 1] : loan.owner;
      if (loan.custodian !== request.from || next !== request.to) {
        throw new DeskFault('forbidden', 'handoff participants do not match custody and ownership');
      }
      const latest = this.db.query.prepare(`SELECT id, observed_at, fingerprint FROM surveys
        WHERE object_id=? AND phase='return' AND institution=? ORDER BY observed_at DESC LIMIT 1`)
        .get(loan.id, request.from);
      if (!latest || latest.id !== request.surveyId) {
        throw new DeskFault('conflict', 'handoff must use the latest return survey');
      }
      const assessment = this.conservation.get(request.surveyId);
      if (assessment.state === 'hold') {
        throw new DeskFault('conflict', 'outstanding conservation review blocks handoff');
      }
      const previous = leg > 0 ? this.db.query.prepare(
        'SELECT id, issued_at FROM handoffs WHERE object_id=? AND leg=?').get(loan.id, leg - 1) : undefined;
      if (leg > 0 && !previous) {
        throw new DeskFault('conflict', 'the previous handoff is not recorded');
      }
      const earliest = Math.max(Number(latest.observed_at), assessment.clearance?.decidedAt ?? 0,
        Number(previous?.issued_at ?? 0));
      if (request.issuedAt < earliest || request.issuedAt > loan.dueAt) {
        throw new DeskFault('conflict', 'handoff is outside the authorized time window');
      }
      const arrival = this.db.query.prepare('SELECT id, fingerprint FROM surveys WHERE id=?')
        .get(assessment.arrivalId);
      const baseline = this.db.query.prepare(`SELECT id, fingerprint FROM surveys
        WHERE object_id=? AND phase='arrival' ORDER BY observed_at,id LIMIT 1`).get(loan.id);
      if (!arrival || !baseline) {
        throw new DeskFault('conflict', 'the survey baseline is not recorded');
      }
      const receipt = sealReceipt({
        ...request,
        surveyFingerprint: String(latest.fingerprint),
        clearedBy: assessment.clearance?.reviewer ?? '',
        leg,
        previous: previous ? String(previous.id) : '',
        arrivalId: String(arrival.id),
        arrivalFingerprint: String(arrival.fingerprint),
        baselineId: String(baseline.id),
        baselineFingerprint: String(baseline.fingerprint),
        entries: assessment.comparisons.map(({ zone, metric, delta, cumulative }) =>
          ({ zone, metric, delta, cumulative })),
      }, this.key);
      this.db.query.prepare('INSERT INTO handoffs VALUES(?,?,?,?,?,?,?,?,?)')
        .run(request.id, requestHash, loan.id, leg, request.from, request.to,
          request.surveyId, request.issuedAt, receipt);
      this.db.query.prepare('UPDATE objects SET status=?,custodian=? WHERE id=?')
        .run(request.to === loan.owner ? 'returned' : 'held', request.to, loan.id);
      this.db.log(loan.id, 'handoff-issued', request.id, request.issuedAt);
      return { receipt, repeated: false };
    });
  }

  receipt(id: string): Buffer {
    token(id, 'handoff id');
    const row = this.db.query.prepare('SELECT receipt FROM handoffs WHERE id=?').get(id);
    if (!row || !(row.receipt instanceof Uint8Array)) {
      throw new DeskFault('missing', 'handoff not found');
    }
    return Buffer.from(row.receipt);
  }
}
