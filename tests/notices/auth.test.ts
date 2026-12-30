import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EMPTY_RECEIVER, MAX_TOKEN_SECONDS, receiveNotice, signNotice, type NoticeRequest, type ReceiverState } from '../../src/notices/auth.ts';
import type { Notice } from '../../src/notices/notice.ts';
import { BINDING, createKey } from './harness.ts';

const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const key = createKey('one');
const keys = new Map([[key.kid, key.publicKey]]);
const notice: Notice = { sequence: 7, releaseId: 'fixture-b' };
const signed = (value = notice, now = NOW) => signNotice(value, key, BINDING, now);
const receive = (request: unknown, state: ReceiverState = EMPTY_RECEIVER, now = NOW, known: ReadonlyMap<string, KeyObject> = keys) =>
  receiveNotice(state, request, { keys: known, binding: BINDING, now });

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString()) as Record<string, unknown>;
/** A request that the real key signed, with its header or claims changed first. */
function forged(changes: { header?: object; claims?: object; payload?: string }): NoticeRequest {
  const request = signed();
  const [header, claims] = request.token.split('.') as [string, string];
  const text = [JSON.stringify({ ...decode(header), ...changes.header }), changes.payload ?? JSON.stringify({ ...decode(claims), ...changes.claims })]
    .map((part) => Buffer.from(part).toString('base64url')).join('.');
  return { token: `${text}.${sign(null, Buffer.from(text), key.privateKey).toString('base64url')}`, body: request.body };
}
const iat = NOW / 1000;

it('accepts a signed notice once and binds it to this environment for at most a minute', () => {
  const request = signed();
  const claims = decode(request.token.split('.')[1]!);
  expect(claims).toEqual({
    iss: BINDING.issuer, aud: BINDING.audience, sub: BINDING.subject, env: BINDING.environment,
    iat, exp: iat + 60, jti: expect.any(String), ...notice,
  });
  expect(request.body).toBe('{"releaseId":"fixture-b","sequence":7}');
  expect(receive(request)).toEqual({
    state: { latest: notice, used: [{ jti: claims.jti, exp: claims.exp }] },
    receipt: { ...notice, outcome: 'advanced' },
  });
  expect(() => receive(forged({}))).not.toThrow(); // So each case below fails for its own reason.
});

describe('refuses', () => {
  const tampered = signed();
  const [header, claims, signature] = tampered.token.split('.') as [string, string, string];
  it.each<[string, unknown, string]>([
    ['no token', { body: tampered.body }, 'malformed'],
    ['an extra request field', { ...tampered, extra: 1 }, 'malformed'],
    ['an oversized token', { ...tampered, token: `${'a'.repeat(2000)}.${claims}.${signature}` }, 'malformed'],
    ['an unsigned token', { ...tampered, token: `${header}.${claims}.` }, 'malformed'],
    ['claims that are not JSON', forged({ payload: 'x' }), 'malformed'],
    ['another algorithm', forged({ header: { alg: 'none' } }), 'malformed'],
    ['a key inside the header', forged({ header: { jwk: {} } }), 'malformed'],
    ['an extra claim', forged({ claims: { admin: true } }), 'malformed'],
    ['a missing claim', forged({ claims: { sub: undefined } }), 'malformed'],
    ['sequence 0', forged({ claims: { sequence: 0 } }), 'malformed'],
    ['a sequence past the range', forged({ claims: { sequence: 2 ** 31 } }), 'malformed'],
    ['an unsafe release ID', forged({ claims: { releaseId: '../x' } }), 'malformed'],
    ['an unknown key', forged({ header: { kid: 'two' } }), 'unknown-key'],
    ['changed claims', { ...tampered, token: `${header}.${Buffer.from(JSON.stringify({ ...decode(claims), sequence: 8 })).toString('base64url')}.${signature}` }, 'bad-signature'],
    ['another issuer', forged({ claims: { iss: 'x' } }), 'wrong-claims'],
    ['another audience', forged({ claims: { aud: 'x' } }), 'wrong-claims'],
    ['another subject', forged({ claims: { sub: 'x' } }), 'wrong-claims'],
    ['another environment', forged({ claims: { env: 'production' } }), 'wrong-claims'],
    ['a longer lifetime', forged({ claims: { exp: iat + MAX_TOKEN_SECONDS + 1 } }), 'wrong-claims'],
    ['no lifetime', forged({ claims: { exp: iat } }), 'wrong-claims'],
    ['a token from one second ahead', signed(notice, NOW + 1000), 'not-yet-valid'],
    ['an expired token', forged({ claims: { iat: iat - 60, exp: iat } }), 'expired'],
    ['a body for another release', { ...tampered, body: '{"releaseId":"fixture-a","sequence":7}' }, 'body-mismatch'],
    ['a body with an extra field', { ...tampered, body: '{"releaseId":"fixture-b","sequence":7,"x":1}' }, 'body-mismatch'],
  ])('%s', (_label, request, code) => {
    expect(() => receive(request)).toThrow(expect.objectContaining({ name: 'NoticeRejectedError', code }));
  });

  it('a replayed token until it expires, and stores its ID no longer than that', () => {
    const request = signed();
    const { state } = receive(request);
    expect(() => receive(request, state)).toThrow(expect.objectContaining({ code: 'replayed' }));
    const later = NOW + 60_000;
    expect(() => receive(request, state, later)).toThrow(expect.objectContaining({ code: 'expired' }));
    expect(receive(signed(notice, later), state, later).state.used).toHaveLength(1);
  });

  it('a public key of another type', () => {
    const other = new Map([[key.kid, generateKeyPairSync('ed448').publicKey]]);
    expect(() => receive(signed(), EMPTY_RECEIVER, NOW, other)).toThrow(expect.objectContaining({ code: 'unknown-key' }));
  });
});

it('only moves forward, and names a repeat, an older notice and a conflict', () => {
  const { state } = receive(signed());
  const outcome = (value: Notice) => {
    const next = receive(signed(value), state);
    return [next.receipt, next.state.latest];
  };
  expect(outcome(notice)).toEqual([{ ...notice, outcome: 'duplicate' }, notice]);
  expect(outcome({ sequence: 6, releaseId: 'fixture-a' })).toEqual([{ sequence: 6, releaseId: 'fixture-a', outcome: 'older' }, notice]);
  expect(outcome({ sequence: 7, releaseId: 'fixture-a' })).toEqual([{ sequence: 7, releaseId: 'fixture-a', outcome: 'conflict' }, notice]);
  // Returning to a familiar release is a new transition.
  expect(outcome({ sequence: 8, releaseId: 'fixture-a' })[1]).toEqual({ sequence: 8, releaseId: 'fixture-a' });
});

it('rotates keys with an overlap, and refuses a revoked key at once', () => {
  const next = createKey('two');
  const byNext = () => signNotice(notice, next, BINDING, NOW);
  const both = new Map([...keys, [next.kid, next.publicKey]]);
  expect(() => receive(byNext())).toThrow(expect.objectContaining({ code: 'unknown-key' }));
  expect(receive(signed(), EMPTY_RECEIVER, NOW, both).receipt.outcome).toBe('advanced');
  expect(receive(byNext(), EMPTY_RECEIVER, NOW, both).receipt.outcome).toBe('advanced');
  const retired = new Map([[next.kid, next.publicKey]]);
  expect(() => receive(signed(), EMPTY_RECEIVER, NOW, retired)).toThrow(expect.objectContaining({ code: 'unknown-key' }));
  // A key ID vouches only for its own key.
  expect(() => receive(byNext(), EMPTY_RECEIVER, NOW, new Map([[next.kid, key.publicKey]]))).toThrow(expect.objectContaining({ code: 'bad-signature' }));
});
