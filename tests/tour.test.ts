import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { sampleKey } from '../examples/scenario.js';
import { verifyReceipt, type HandoffReceipt } from '../src/custody/receipt.js';
import { CollectionDesk } from '../src/desk/desk.js';
import { explainReceipt, verifyChain } from '../src/desk/inspection.js';
import { createDeskServer } from '../src/desk/server.js';
import { decodeSurvey, encodeSurvey, type Survey } from '../src/protocol/survey.js';
import type { LoanPlan } from '../src/register/catalog.js';

const zones: LoanPlan['zones'] = [
  { zone: 'RIM', metric: 'width', tolerance: 5 },
  { zone: 'RIM', metric: 'moisture', tolerance: 10 },
  { zone: 'BASE', metric: 'width', tolerance: 4 },
];

const tourPlan: LoanPlan = {
  id: 'DRUM-21',
  label: '巡展铜鼓乙',
  owner: 'OWNER',
  host: 'HOST',
  createdAt: 100,
  dueAt: 2000,
  zones,
  stops: ['STOP2', 'STOP3'],
};

const readings = (base: number, moisture: number, rim: number): Survey['readings'] => [
  { zone: 'BASE', metric: 'width', value: base },
  { zone: 'RIM', metric: 'moisture', value: moisture },
  { zone: 'RIM', metric: 'width', value: rim },
];

function survey(id: string, institution: string, instrument: string, phase: Survey['phase'],
  observedAt: number, values: Survey['readings']): Survey {
  return { id, objectId: tourPlan.id, institution, instrument, phase, observedAt, readings: values };
}

const arrivalHost = survey('ARR-H', 'HOST', 'METER-A', 'arrival', 200, readings(22, 120, 160));
const returnHost = survey('RET-H', 'HOST', 'METER-A', 'return', 400, readings(21, 120, 163));
const arrivalStop2 = survey('ARR-S2', 'STOP2', 'METER-B', 'arrival', 600, readings(21, 120, 163));
const returnStop2 = survey('RET-S2', 'STOP2', 'METER-B', 'return', 800, readings(20, 122, 164));
const arrivalStop3 = survey('ARR-S3', 'STOP3', 'METER-C', 'arrival', 1000, readings(20, 122, 164));
const returnStop3 = survey('RET-S3', 'STOP3', 'METER-C', 'return', 1200, readings(19, 122, 165));

const hop = (id: string, surveyId: string, from: string, to: string, issuedAt: number) => ({
  id, objectId: tourPlan.id, surveyId, from, to, issuedAt, seal: `SEAL-${id}`,
});
const hop1 = hop('HOP-1', 'RET-H', 'HOST', 'STOP2', 500);
const hop2 = hop('HOP-2', 'RET-S2', 'STOP2', 'STOP3', 900);
const hop3 = hop('HOP-3', 'RET-S3', 'STOP3', 'OWNER', 1300);

function tourSetup(t: TestContext, plan: LoanPlan = tourPlan) {
  const desk = new CollectionDesk(':memory:', sampleKey);
  t.after(() => desk.close());
  for (const [id, displayName] of [['OWNER', '出借馆'], ['HOST', '首站'], ['STOP2', '第二站'],
    ['STOP3', '第三站']] as const) {
    desk.catalogue.registerInstitution({ id, displayName });
  }
  for (const [id, institution] of [['METER-A', 'HOST'], ['METER-B', 'STOP2'], ['METER-C', 'STOP3'],
    ['METER-O', 'OWNER']] as const) {
    desk.catalogue.registerInstrument({
      id, institution, validFrom: 50, validUntil: 1500, widthMax: 1000, moistureMax: 250,
    });
  }
  desk.catalogue.addLoan(plan);
  return desk;
}

function runTourRaw(desk: CollectionDesk): Buffer[] {
  desk.intake.accept(encodeSurvey(arrivalHost));
  desk.intake.accept(encodeSurvey(returnHost));
  const first = desk.custody.issue(hop1);
  desk.intake.accept(encodeSurvey(arrivalStop2));
  desk.intake.accept(encodeSurvey(returnStop2));
  const second = desk.custody.issue(hop2);
  desk.intake.accept(encodeSurvey(arrivalStop3));
  desk.intake.accept(encodeSurvey(returnStop3));
  const third = desk.custody.issue(hop3);
  return [first, second, third].map(issued => issued.receipt);
}

function runTour(desk: CollectionDesk): HandoffReceipt[] {
  return runTourRaw(desk).map(bytes => verifyReceipt(bytes, sampleKey));
}

test('tour registration validates the stop list', t => {
  const desk = tourSetup(t);
  const plan = { ...tourPlan, id: 'DRUM-22' };
  assert.throws(() => desk.catalogue.addLoan({ ...plan, stops: ['STOP2', 'STOP2'] }), /distinct/);
  assert.throws(() => desk.catalogue.addLoan({ ...plan, stops: ['STOP2', 'OWNER'] }), /include the owner/);
  assert.throws(() => desk.catalogue.addLoan({ ...plan, stops: ['HOST'] }), /distinct/);
  assert.throws(() => desk.catalogue.addLoan({ ...plan, stops: ['UNKNOWN'] }), /not registered/);
  desk.catalogue.addLoan({ ...plan, stops: [] });
  assert.deepEqual(desk.catalogue.stops('DRUM-22'), ['HOST']);
  assert.deepEqual(desk.catalogue.stops(tourPlan.id), ['HOST', 'STOP2', 'STOP3']);
});

test('a full tour moves custody stop by stop and chains signed receipts', t => {
  const desk = tourSetup(t);
  desk.intake.accept(encodeSurvey(arrivalHost));
  desk.intake.accept(encodeSurvey(returnHost));
  assert.throws(() => desk.intake.accept(encodeSurvey(arrivalStop2)), /outside the custody/);
  assert.throws(() => desk.custody.issue(hop2), /custody and ownership/);
  assert.throws(() => desk.custody.issue({ ...hop1, to: 'OWNER' }), /custody and ownership/);
  const first = verifyReceipt(desk.custody.issue(hop1).receipt, sampleKey);
  assert.equal(first.leg, 0);
  assert.equal(first.previous, '');
  assert.equal(first.to, 'STOP2');
  assert.equal(first.arrivalId, arrivalHost.id);
  assert.equal(first.baselineId, arrivalHost.id);
  assert.deepEqual(first.entries.map(row => [row.zone, row.metric, row.delta, row.cumulative]), [
    ['BASE', 'width', -1, -1], ['RIM', 'moisture', 0, 0], ['RIM', 'width', 3, 3],
  ]);
  let view = desk.lookup(tourPlan.id);
  assert.equal(view.loan.custodian, 'STOP2');
  assert.equal(view.loan.status, 'held');
  assert.equal(view.transit.next, 'STOP3');
  assert.equal(view.transit.ready, false);
  assert.throws(() => desk.intake.accept(encodeSurvey({ ...arrivalStop2, observedAt: 450 })),
    /predates the custody transfer/);
  assert.throws(() => desk.intake.accept(encodeSurvey(returnStop2)), /follow the arrival/);
  desk.intake.accept(encodeSurvey(arrivalStop2));
  assert.throws(() => desk.intake.accept(encodeSurvey({ ...arrivalStop2, id: 'ARR-S2B' })),
    /already been recorded/);
  const legAssessment = desk.intake.accept(encodeSurvey(returnStop2)).assessment;
  assert.ok(legAssessment);
  assert.equal(legAssessment.arrivalId, arrivalStop2.id);
  assert.deepEqual(legAssessment.comparisons.map(row => [row.zone, row.metric, row.delta, row.cumulative]), [
    ['BASE', 'width', -1, -2], ['RIM', 'moisture', 2, 2], ['RIM', 'width', 1, 4],
  ]);
  assert.equal(desk.lookup(tourPlan.id).transit.ready, true);
  const second = verifyReceipt(desk.custody.issue(hop2).receipt, sampleKey);
  assert.equal(second.leg, 1);
  assert.equal(second.previous, hop1.id);
  assert.equal(second.arrivalId, arrivalStop2.id);
  assert.equal(second.baselineId, arrivalHost.id);
  assert.deepEqual(second.entries.map(row => [row.zone, row.metric, row.delta, row.cumulative]), [
    ['BASE', 'width', -1, -2], ['RIM', 'moisture', 2, 2], ['RIM', 'width', 1, 4],
  ]);
  desk.intake.accept(encodeSurvey(arrivalStop3));
  desk.intake.accept(encodeSurvey(returnStop3));
  const third = verifyReceipt(desk.custody.issue(hop3).receipt, sampleKey);
  assert.equal(third.leg, 2);
  assert.equal(third.previous, hop2.id);
  assert.equal(third.to, 'OWNER');
  view = desk.lookup(tourPlan.id);
  assert.equal(view.loan.status, 'returned');
  assert.equal(view.loan.custodian, 'OWNER');
  assert.equal(view.transit.next, null);
  assert.deepEqual(view.transit.legs.map(row => [row.leg, row.from, row.to]), [
    [0, 'HOST', 'STOP2'], [1, 'STOP2', 'STOP3'], [2, 'STOP3', 'OWNER'],
  ]);
  assert.equal(view.handoff?.id, hop3.id);
  assert.throws(() => desk.custody.issue({ ...hop3, id: 'HOP-4' }), /outside the handoff stage/);
  assert.throws(() => desk.intake.accept(encodeSurvey(
    survey('ARR-O', 'OWNER', 'METER-O', 'arrival', 1400, readings(19, 122, 165)),
  )), /not a tour stop/);
  assert.deepEqual(desk.history(tourPlan.id, 0, 50).map(event => event.action), [
    'loan-opened', 'arrival-recorded', 'return-measured', 'handoff-issued',
    'arrival-recorded', 'return-measured', 'handoff-issued',
    'arrival-recorded', 'return-measured', 'handoff-issued',
  ]);
});

test('replayed handoff requests return frozen bytes without moving custody twice', t => {
  const desk = tourSetup(t);
  desk.intake.accept(encodeSurvey(arrivalHost));
  desk.intake.accept(encodeSurvey(returnHost));
  const issued = desk.custody.issue(hop1);
  assert.deepEqual(desk.custody.issue(hop1), { receipt: issued.receipt, repeated: true });
  assert.throws(() => desk.custody.issue({ ...hop1, seal: 'OTHER' }), /different receipt/);
  assert.equal(desk.lookup(tourPlan.id).loan.custodian, 'STOP2');
  assert.equal(desk.history(tourPlan.id, 0, 20).filter(row => row.action === 'handoff-issued').length, 1);
  desk.intake.accept(encodeSurvey(arrivalStop2));
  desk.intake.accept(encodeSurvey(returnStop2));
  assert.throws(() => desk.custody.issue({ ...hop2, id: 'HOP-1B', from: 'HOST' }), /custody and ownership/);
  assert.throws(() => desk.custody.issue({ ...hop2, issuedAt: 450 }), /authorized time/);
  const second = desk.custody.issue(hop2);
  assert.deepEqual(desk.custody.issue(hop2), { receipt: second.receipt, repeated: true });
  assert.equal(desk.lookup(tourPlan.id).loan.custodian, 'STOP3');
});

test('cumulative change against the first baseline can hold a leg whose own delta is fine', t => {
  const desk = tourSetup(t);
  desk.intake.accept(encodeSurvey(arrivalHost));
  desk.intake.accept(encodeSurvey(survey('RET-H', 'HOST', 'METER-A', 'return', 400, readings(21, 120, 164))));
  desk.custody.issue(hop1);
  desk.intake.accept(encodeSurvey(survey('ARR-S2', 'STOP2', 'METER-B', 'arrival', 600, readings(21, 120, 164))));
  const held = desk.intake.accept(encodeSurvey(
    survey('RET-S2', 'STOP2', 'METER-B', 'return', 800, readings(21, 120, 167)),
  )).assessment;
  assert.ok(held);
  assert.equal(held.state, 'hold');
  assert.equal(held.mismatches, 1);
  const rim = held.comparisons.find(row => row.zone === 'RIM' && row.metric === 'width');
  assert.deepEqual([rim?.delta, rim?.cumulative, rim?.requiresReview], [3, 7, true]);
  assert.throws(() => desk.custody.issue(hop2), /review blocks/);
  desk.conservation.recordClearance('RET-S2', {
    reviewer: 'CURATOR', institution: 'OWNER', evidence: '累计变化来自运输环境，仍可继续巡展', decidedAt: 850,
  });
  const issued = verifyReceipt(desk.custody.issue(hop2).receipt, sampleKey);
  assert.equal(issued.clearedBy, 'CURATOR');
  assert.equal(issued.entries.find(row => row.zone === 'RIM' && row.metric === 'width')?.cumulative, 7);
});

test('chain verification sorts shuffled receipts and isolates replays, gaps and conflicts', t => {
  const desk = tourSetup(t);
  const [first, second, third] = runTour(desk);
  const complete = verifyChain([third, first, second]);
  assert.equal(complete.consistent, true);
  assert.deepEqual(complete.completed.map(row => row.id), [hop1.id, hop2.id, hop3.id]);
  assert.deepEqual(complete.pending, []);
  const replayed = verifyChain([first, second, first]);
  assert.deepEqual(replayed.repeated, [hop1.id]);
  assert.deepEqual(replayed.completed.map(row => row.id), [hop1.id, hop2.id]);
  const gap = verifyChain([third, first]);
  assert.deepEqual(gap.completed.map(row => row.id), [hop1.id]);
  assert.deepEqual(gap.pending.map(row => [row.id, row.reason]), [[hop3.id, 'missing predecessor']]);
  const orphan = verifyChain([second]);
  assert.deepEqual(orphan.completed, []);
  assert.deepEqual(orphan.pending.map(row => row.id), [hop2.id]);
  const forged: HandoffReceipt = { ...second, id: 'HOP-2B' };
  const conflict = verifyChain([first, second, forged]);
  assert.equal(conflict.consistent, false);
  assert.deepEqual(conflict.conflicts, [{ leg: 1, ids: [hop2.id, 'HOP-2B'] }]);
  assert.deepEqual(conflict.completed.map(row => row.id), [hop1.id]);
  const broken: HandoffReceipt = { ...second, previous: 'NOPE' };
  const unlinkable = verifyChain([first, broken]);
  assert.deepEqual(unlinkable.completed.map(row => row.id), [hop1.id]);
  assert.equal(unlinkable.pending[0].reason, 'chain link does not continue the completed handoffs');
  const foreign: HandoffReceipt = { ...first, objectId: 'DRUM-99' };
  assert.deepEqual(verifyChain([first, foreign]).pending.map(row => row.reason),
    ['receipt names a different object']);
});

test('the receiver checks per-leg and cumulative change with the kept baseline packet', t => {
  const desk = tourSetup(t);
  const [, second] = runTour(desk);
  const legArrival = decodeSurvey(encodeSurvey(arrivalStop2));
  const legReturn = decodeSurvey(encodeSurvey(returnStop2));
  const firstBaseline = decodeSurvey(encodeSurvey(arrivalHost));
  const partial = explainReceipt(second, legArrival, legReturn);
  assert.equal(partial.consistent, true);
  const full = explainReceipt(second, legArrival, legReturn, firstBaseline);
  assert.equal(full.consistent, true);
  assert.equal(full.checkedMeasurements, 3);
  const wrongBaseline = explainReceipt(second, legArrival, legReturn, legArrival);
  assert.equal(wrongBaseline.consistent, false);
  assert.deepEqual(wrongBaseline.issues.map(issue => issue.kind), ['binding']);
  const drifted = decodeSurvey(encodeSurvey({ ...arrivalHost, readings: readings(22, 120, 161) }));
  const audit = explainReceipt(second, legArrival, legReturn, drifted);
  assert.deepEqual(audit.issues.map(issue => [issue.kind, issue.scope]), [['binding', arrivalHost.id]]);
});

test('HTTP accepts a tour plan and exposes the transit view', async t => {
  const desk = new CollectionDesk(':memory:', sampleKey);
  const server = createDeskServer(desk);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    desk.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, data: unknown) => fetch(base + path, {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
  });
  for (const [id, displayName] of [['OWNER', '出借馆'], ['HOST', '首站'], ['STOP2', '第二站']]) {
    assert.equal((await post('/institutions', { id, displayName })).status, 201);
  }
  assert.equal((await post('/loans', { ...tourPlan, id: 'DRUM-31', stops: 'STOP2' })).status, 400);
  assert.equal((await post('/loans', { ...tourPlan, id: 'DRUM-31', stops: [3] })).status, 400);
  const created = await post('/loans', { ...tourPlan, id: 'DRUM-31', stops: ['STOP2'] });
  assert.equal(created.status, 201);
  const view = await (await fetch(`${base}/loans/DRUM-31`)).json();
  assert.deepEqual(view.transit.stops, ['HOST', 'STOP2']);
  assert.equal(view.transit.next, 'STOP2');
  assert.equal(view.transit.ready, false);
  assert.deepEqual(view.transit.legs, []);
});

test('verify-chain CLI reports completed facts from truncated, shuffled and replayed evidence', async t => {  const dir = await mkdtemp(join(tmpdir(), 'tour-chain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const desk = tourSetup(t);
  const raw = runTourRaw(desk);
  const files: string[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const file = join(dir, `receipt-${index}.bin`);
    await writeFile(file, raw[index]);
    files.push(file);
  }
  const main = new URL('../src/main.js', import.meta.url).pathname;
  const env = { ...process.env, DESK_KEY: sampleKey.toString('hex') };
  const run = (...args: string[]) => {
    try {
      const stdout = execFileSync(process.execPath, [main, 'verify-chain', ...args], { env, encoding: 'utf8' });
      return { code: 0, report: JSON.parse(stdout) };
    } catch (error) {
      const failure = error as { status: number; stdout: string };
      return { code: failure.status, report: JSON.parse(failure.stdout) };
    }
  };
  const shuffled = run(files[2], files[0], files[1], files[0]);
  assert.equal(shuffled.code, 0);
  assert.deepEqual(shuffled.report.completed.map((row: { id: string }) => row.id),
    [hop1.id, hop2.id, hop3.id]);
  assert.deepEqual(shuffled.report.repeated, [hop1.id]);
  const truncated = join(dir, 'truncated.bin');
  await writeFile(truncated, raw[2].subarray(0, raw[2].length - 40));
  const damaged = run(files[0], truncated);
  assert.equal(damaged.code, 2);
  assert.equal(damaged.report.completed.length, 1);
  assert.equal(damaged.report.invalid.length, 1);
  const gap = run(files[0], files[2]);
  assert.equal(gap.code, 0);
  assert.deepEqual(gap.report.completed.map((row: { id: string }) => row.id), [hop1.id]);
  assert.deepEqual(gap.report.pending.map((row: { id: string }) => row.id), [hop3.id]);
});
