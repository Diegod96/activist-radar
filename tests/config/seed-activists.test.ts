import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { SeedActivistsConfigSchema } from '../../src/shared/contracts.ts';

const CONFIG_URL = new URL('../../config/seed-activists.json', import.meta.url);
const LEGAL_SUFFIXES = new Set(['lp', 'llc', 'llp', 'inc', 'ltd', 'co', 'corp', 'company', 'gp']);

/** Lowercase, drop punctuation and trailing legal-entity suffixes ("L.P.", "LLC", "Inc."). */
function normalizeName(name: string): string {
  const tokens = name
    .toLowerCase()
    .replaceAll('.', '')
    .replaceAll('&', ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ');
  while (tokens.length > 1 && LEGAL_SUFFIXES.has(tokens.at(-1)!)) tokens.pop();
  return tokens.join(' ');
}

async function loadConfig() {
  return SeedActivistsConfigSchema.parse(JSON.parse(await readFile(CONFIG_URL, 'utf8')));
}

describe('config/seed-activists.json', () => {
  it('parses against SeedActivistsConfigSchema', async () => {
    const raw: unknown = JSON.parse(await readFile(CONFIG_URL, 'utf8'));
    const result = SeedActivistsConfigSchema.safeParse(raw);
    expect(result.error?.issues).toBeUndefined();
  });

  it('holds between 50 and 150 activists', async () => {
    const { activists } = await loadConfig();
    expect(activists.length).toBeGreaterThanOrEqual(50);
    expect(activists.length).toBeLessThanOrEqual(150);
  });

  it('uses zero-padded 10-digit, non-zero CIKs', async () => {
    const { activists } = await loadConfig();
    for (const { cik } of activists) {
      expect(cik).toMatch(/^\d{10}$/);
      expect(cik).not.toBe('0000000000');
    }
  });

  it('has no duplicate CIKs', async () => {
    const { activists } = await loadConfig();
    const ciks = activists.map((a) => a.cik);
    expect(ciks.length - new Set(ciks).size).toBe(0);
  });

  it('has no duplicate normalized names or aliases', async () => {
    const { activists } = await loadConfig();
    const owners = new Map<string, string>();
    const collisions: string[] = [];
    for (const activist of activists) {
      for (const label of [activist.name, ...(activist.aliases ?? [])]) {
        const key = normalizeName(label);
        const owner = owners.get(key);
        if (owner !== undefined) collisions.push(`"${label}" (${activist.cik}) collides with ${owner}`);
        else owners.set(key, `${activist.cik}`);
      }
    }
    expect(collisions).toEqual([]);
  });

  it('schema rejects duplicate and all-zero CIKs', () => {
    const base = { schemaVersion: '1', updatedAt: '2026-12-06' } as const;
    expect(
      SeedActivistsConfigSchema.safeParse({
        ...base,
        activists: [
          { cik: '0001791786', name: 'A' },
          { cik: '0001791786', name: 'B' },
        ],
      }).success,
    ).toBe(false);
    expect(SeedActivistsConfigSchema.safeParse({ ...base, activists: [{ cik: '0000000000', name: 'A' }] }).success).toBe(
      false,
    );
    expect(SeedActivistsConfigSchema.safeParse({ ...base, activists: [{ cik: '1791786', name: 'A' }] }).success).toBe(
      false,
    );
  });
});
