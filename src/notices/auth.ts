/**
 * Signs one request per send, and receives it. The token is a compact JWS with a pinned algorithm (Ed25519).
 * The caller owns the keys: this module never reads or stores a private one.
 */
import { randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { NoticeSchema, type Notice, type NoticeReceipt } from './notice.ts';
import { canonicalJson } from '../shared/hash.ts';

export const MAX_TOKEN_SECONDS = 60;

/** Both sides are configured with the same values, and each environment has its own. */
export interface NoticeBinding {
  issuer: string;
  audience: string;
  subject: string;
  environment: string;
}

export interface NoticeRequest {
  token: string;
  /** Exactly the canonical JSON of the notice in the token. */
  body: string;
}

const RequestSchema = z.strictObject({
  token: z.string().max(2048).regex(/^[\w-]+\.[\w-]+\.[\w-]{86}$/),
  body: z.string().max(512),
});
const HeaderSchema = z.strictObject({ alg: z.literal('EdDSA'), typ: z.literal('JWT'), kid: z.string().regex(/^[\w-]{1,64}$/) });
const ClaimsSchema = NoticeSchema.extend({
  iss: z.string(),
  aud: z.string(),
  sub: z.string(),
  env: z.string(),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.uuid(),
});

export type RejectionCode =
  | 'malformed' | 'unknown-key' | 'bad-signature' | 'wrong-claims' | 'not-yet-valid' | 'expired' | 'body-mismatch' | 'replayed';

/** For logs and tests. A public endpoint must answer every code alike. */
export class NoticeRejectedError extends Error {
  override readonly name = 'NoticeRejectedError';
  constructor(readonly code: RejectionCode) {
    super(`Notice rejected: ${code}`);
  }
}

const encode = (value: unknown) => Buffer.from(canonicalJson(value)).toString('base64url');

export function signNotice(notice: Notice, key: { kid: string; privateKey: KeyObject }, binding: NoticeBinding, now: number): NoticeRequest {
  const { sequence, releaseId } = NoticeSchema.parse(notice);
  const iat = Math.floor(now / 1000);
  const signed = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: key.kid })}.${encode({
    iss: binding.issuer, aud: binding.audience, sub: binding.subject, env: binding.environment,
    iat, exp: iat + MAX_TOKEN_SECONDS, jti: randomUUID(), sequence, releaseId,
  })}`;
  return {
    token: `${signed}.${sign(null, Buffer.from(signed), key.privateKey).toString('base64url')}`,
    body: canonicalJson({ sequence, releaseId }),
  };
}

function parsePart<T>(schema: z.ZodType<T>, part: string): T {
  try {
    return schema.parse(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')));
  } catch {
    throw new NoticeRejectedError('malformed');
  }
}

/** All that the receiver stores. Commit it before answering, in the same transaction that read it. */
export interface ReceiverState {
  latest: Notice | null;
  /** Token IDs that could still be replayed. Only validly signed ones get here, and each leaves when it expires. */
  used: Array<{ jti: string; exp: number }>;
}
export const EMPTY_RECEIVER: ReceiverState = { latest: null, used: [] };

export interface ReceiverOptions {
  /** Public keys by key ID. Rotation adds the new one before the signer switches, and removes the old one after its last token expires. */
  keys: ReadonlyMap<string, KeyObject>;
  binding: NoticeBinding;
  now: number;
}

/** Throws `NoticeRejectedError` and changes nothing unless the request is authentic. `latest` only ever moves forward. */
export function receiveNotice(state: ReceiverState, request: unknown, { keys, binding, now }: ReceiverOptions): { state: ReceiverState; receipt: NoticeReceipt } {
  const { success, data } = RequestSchema.safeParse(request);
  if (!success) throw new NoticeRejectedError('malformed');
  const [header, payload, signature] = data.token.split('.') as [string, string, string];
  const key = keys.get(parsePart(HeaderSchema, header).kid);
  if (key?.asymmetricKeyType !== 'ed25519') throw new NoticeRejectedError('unknown-key');
  if (!verify(null, Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, 'base64url'))) throw new NoticeRejectedError('bad-signature');

  const claims = parsePart(ClaimsSchema, payload);
  const seconds = Math.floor(now / 1000);
  const lifetime = claims.exp - claims.iat;
  if (claims.iss !== binding.issuer || claims.aud !== binding.audience || claims.sub !== binding.subject || claims.env !== binding.environment
    || lifetime < 1 || lifetime > MAX_TOKEN_SECONDS) throw new NoticeRejectedError('wrong-claims');
  // No tolerance: a signer whose clock runs ahead is refused until it is corrected, and its notices stay pending.
  if (claims.iat > seconds) throw new NoticeRejectedError('not-yet-valid');
  if (claims.exp <= seconds) throw new NoticeRejectedError('expired');
  const notice: Notice = { sequence: claims.sequence, releaseId: claims.releaseId };
  if (data.body !== canonicalJson(notice)) throw new NoticeRejectedError('body-mismatch');
  if (state.used.some(({ jti }) => jti === claims.jti)) throw new NoticeRejectedError('replayed');

  const { latest } = state;
  const outcome = latest === null || notice.sequence > latest.sequence ? 'advanced'
    : notice.sequence < latest.sequence ? 'older'
      : notice.releaseId === latest.releaseId ? 'duplicate' : 'conflict';
  return {
    state: {
      latest: outcome === 'advanced' ? notice : latest,
      used: [...state.used.filter(({ exp }) => exp > seconds), { jti: claims.jti, exp: claims.exp }],
    },
    receipt: { ...notice, outcome },
  };
}
