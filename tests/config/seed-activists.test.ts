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

  it('passes the parent/subsidiary overlap lint (no self/cross parentCik, no shared groups or brand roots)', async () => {
    const { activists } = await loadConfig();
    const ciks = new Set(activists.map((a) => a.cik));
    const problems: string[] = [];
    const parents = new Map<string, string>();
    const groups = new Map<string, string>();
    const brandRoots = new Map<string, string>();
    for (const activist of activists) {
      const { cik, parentCik, affiliateGroup } = activist;
      if (parentCik !== undefined) {
        if (parentCik === cik) problems.push(`${cik} is its own parent`);
        if (ciks.has(parentCik)) problems.push(`${cik} parentCik ${parentCik} is also a seed entry`);
        if (parents.has(parentCik)) problems.push(`${cik} shares parentCik ${parentCik} with ${parents.get(parentCik)}`);
        parents.set(parentCik, cik);
      }
      if (affiliateGroup !== undefined) {
        const key = normalizeName(affiliateGroup);
        if (groups.has(key)) problems.push(`${cik} shares affiliateGroup "${affiliateGroup}" with ${groups.get(key)}`);
        groups.set(key, cik);
      }
      const root = normalizeName(activist.name).split(' ')[0]!;
      if (brandRoots.has(root)) problems.push(`${cik} shares brand root "${root}" with ${brandRoots.get(root)}`);
      brandRoots.set(root, cik);
    }
    expect(problems).toEqual([]);
  });

  it('lists each known activist manager family at most once (no parent + subsidiary double entries)', async () => {
    const { activists } = await loadConfig();
    const families = [
      'icahn',
      'elliott',
      'pershing square',
      'trian',
      'valueact',
      'third point',
      'jana',
      'starboard',
      'cevian',
      'sachem head',
      'mangrove',
      'saba',
      'gamco',
      'engaged capital',
      'land and buildings',
    ];
    for (const family of families) {
      const members = activists.filter((a) =>
        [a.name, ...(a.aliases ?? [])].some((label) => ` ${normalizeName(label)} `.includes(` ${family} `)),
      );
      expect(members.map((m) => m.cik), family).toHaveLength(1);
    }
  });

  it('schema rejects overlapping parent/subsidiary CIKs and shared affiliate groups', () => {
    const base = { schemaVersion: '1', updatedAt: '2026-12-06' } as const;
    const parse = (activists: unknown[]) => SeedActivistsConfigSchema.safeParse({ ...base, activists });
    const messages = (activists: unknown[]) => (parse(activists).error?.issues ?? []).map((i) => i.message).join('\n');

    // Distinct parents and groups are fine.
    expect(
      parse([
        { cik: '0001791786', name: 'A', parentCik: '0001111111', affiliateGroup: 'Alpha' },
        { cik: '0001336528', name: 'B', parentCik: '0002222222', affiliateGroup: 'Beta' },
      ]).success,
    ).toBe(true);
    // Self-parent.
    expect(messages([{ cik: '0001791786', name: 'A', parentCik: '0001791786' }])).toMatch(/equals its own CIK/);
    // parentCik points at another seed entry.
    expect(
      messages([
        { cik: '0001791786', name: 'Parent' },
        { cik: '0001336528', name: 'Sub', parentCik: '0001791786' },
      ]),
    ).toMatch(/parent\/subsidiary overlap/);
    // Two subsidiaries of the same parent.
    expect(
      messages([
        { cik: '0001791786', name: 'Sub A', parentCik: '0001111111' },
        { cik: '0001336528', name: 'Sub B', parentCik: '0001111111' },
      ]),
    ).toMatch(/share parentCik 0001111111/);
    // Same affiliate group after normalization.
    expect(
      messages([
        { cik: '0001791786', name: 'A', affiliateGroup: 'Icahn Group' },
        { cik: '0001336528', name: 'B', affiliateGroup: ' icahn-group ' },
      ]),
    ).toMatch(/duplicate affiliateGroup/);
    // Empty affiliate group and malformed parentCik are rejected by the field schemas.
    expect(parse([{ cik: '0001791786', name: 'A', affiliateGroup: '' }]).success).toBe(false);
    expect(parse([{ cik: '0001791786', name: 'A', parentCik: '1791786' }]).success).toBe(false);
  });
});
