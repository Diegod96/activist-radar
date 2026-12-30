import { generateKeyPairSync, verify } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { sha256String } from '../../src/shared/hash.ts';
import { createPublicationJournal, createReceiptStore, readCandidate, writeCandidate } from '../../src/storage/publication-store.ts';
import { R2ObjectStore } from '../../src/storage/r2-sync.ts';
import { CONFIG, FakeR2 } from './fake-r2.ts';

const { privateKey: signingKey, publicKey } = generateKeyPairSync('ed25519');
const ENTRY = 'activist-radar/journal/00000001.json';
const RECEIPT = 'activist-radar/journal-receipt.json';
const receipt = (generation: number, text = 'marker') => ({ generation, markerSha256: sha256String(text) });

let r2: FakeR2;
const open = () => new R2ObjectStore(CONFIG, { fetchImpl: r2.fetch, retryBaseMs: 1 });
const journal = () => createPublicationJournal(open(), { environment: 'test', signingKey });
/** Stores the write, then loses the answer, as when a connection drops. */
const loseAnswer = (key: string) => {
  let lost = false;
  r2.intercept = async (request) => {
    if (lost || request.method !== 'PUT' || request.key !== key) return undefined;
    lost = true;
    r2.objects.set(request.key, request.body);
    return new Response(null, { status: 503 });
  };
};

beforeEach(() => { r2 = new FakeR2(); });

describe('publication journal', () => {
  it('signs each entry, reads it back without private fields, and finds the head', async () => {
    expect(await journal().headGeneration()).toBe(0);
    expect(await journal().read(1)).toBeNull();
    for (const generation of [1, 2, 10]) await journal().append(generation, { markerText: `m${generation}`, controlExport: '{}' });
    const entry = await journal().read(10);
    expect(entry).toEqual({ markerText: 'm10', controlExport: '{}', signature: expect.any(String) });
    expect(verify(null, Buffer.from('m10'), publicKey, Buffer.from(entry!.signature, 'base64'))).toBe(true);
    r2.objects.set('activist-radar/journal/notes.txt', Buffer.from('x'));
    expect(await journal().headGeneration()).toBe(10);
  });

  it('lets exactly one of many writers take a generation, even when they write the same entry', async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => journal().append(1, { markerText: 'same', controlExport: '{}' })));
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject({ name: 'JournalGenerationTakenError' });
  });

  it('knows its own entry after a lost answer', async () => {
    loseAnswer(ENTRY);
    await journal().append(1, { markerText: 'mine', controlExport: '{}' });
    expect(await journal().read(1)).toMatchObject({ markerText: 'mine' });
  });

  it('tells damage from an outage', async () => {
    r2.objects.set(ENTRY, Buffer.from('{'));
    await expect(journal().read(1)).rejects.toBeInstanceOf(SyntaxError);
    r2.intercept = () => new Response(null, { status: 403 });
    await expect(journal().read(1)).rejects.toMatchObject({ name: 'R2RequestError', status: 403 });
  });
});

describe('journal receipt', () => {
  it('never goes back or changes, and repeats without a write', async () => {
    const receipts = createReceiptStore(open());
    expect(await receipts.read()).toBeNull();
    await receipts.record(receipt(1));
    await receipts.record(receipt(3));
    await receipts.record(receipt(3));
    expect(r2.writes.get(RECEIPT)).toBe(2);
    await expect(receipts.record(receipt(2))).rejects.toThrow('cannot go back');
    await expect(receipts.record(receipt(3, 'other'))).rejects.toThrow('cannot go back or change');
    expect(await receipts.read()).toEqual(receipt(3));
  });

  it('refuses an older generation that was checked before a newer one was stored', async () => {
    await createReceiptStore(open()).record(receipt(1));
    let raced = false;
    r2.intercept = async ({ method }) => {
      if (method === 'PUT' && !raced) {
        raced = true;
        await createReceiptStore(open()).record(receipt(5));
      }
      return undefined;
    };
    await expect(createReceiptStore(open()).record(receipt(2))).rejects.toThrow('already at generation 5');
    expect(await createReceiptStore(open()).read()).toEqual(receipt(5));
  });

  it('succeeds after a lost answer', async () => {
    loseAnswer(RECEIPT);
    await createReceiptStore(open()).record(receipt(1));
    expect(await createReceiptStore(open()).read()).toEqual(receipt(1));
  });
});

it('remembers the last prepared release', async () => {
  expect(await readCandidate(open())).toBeNull();
  const ref = { releaseId: 'refresh-1', manifestSha256: sha256String('m'), checkpointSha256: null };
  await writeCandidate(open(), { ...ref, releaseId: 'refresh-0' });
  await writeCandidate(open(), ref);
  expect(await readCandidate(open())).toEqual(ref);
});
