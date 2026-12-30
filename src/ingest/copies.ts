/**
 * Copies of one filing. A filing at the SEC does not change, so what we read from it is either agreed by its copies or in
 * doubt. No copy says which version of a reader made it, so nothing here prefers one, least of all by its path.
 */
import { canonicalJson } from '../shared/hash.ts';

/** What says where a copy came from and not what the filing says: the source, the run's list of managers, the archive's row number, and links, which name any of the filing's parties. */
const ORIGIN = new Set(['sourceKind', 'isSeedCohort', 'infotableSk', 'edgarUrl', 'sourceUrl']);
const DISPUTED = Symbol('disputed');
type Fields = Record<string, unknown>;

export const alike = (values: ReadonlyArray<unknown>): boolean => values.length < 2 || new Set(values.map((value) => canonicalJson(value ?? null))).size <= 1;
const isKnown = (value: unknown) => value !== null && value !== undefined;

export function groupBy<T, K>(items: Iterable<T>, keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
}

/** The one value that these give, down to each field and item. A missing value gives way to a known one. */
function agree(values: ReadonlyArray<unknown>, key = ''): unknown {
  const known = values.filter(isKnown);
  if (known.length === 0) return values[0];
  if (ORIGIN.has(key)) return known.map((value) => [canonicalJson(value), value] as const).sort(([a], [b]) => (a < b ? -1 : 1)).at(-1)![1];
  // Without an option type a holding is shares, which is not the same as not knowing it.
  if (key === 'putCall' && known.length < values.length) return DISPUTED;
  if (alike(known)) return known[0];
  // One moment may be written in two formats.
  if (key === 'edgarAcceptanceTime' && alike(known.map((time) => Date.parse(time as string)))) return known.toSorted()[0];
  const lists = known.filter(Array.isArray);
  if (lists.length > 0) {
    const items = lists.length === known.length && alike(lists.map(({ length }) => length)) ? lists[0]!.map((_, i) => agree(lists.map((list) => list[i]))) : [DISPUTED];
    return items.includes(DISPUTED) ? DISPUTED : items;
  }
  if (!known.every((value) => typeof value === 'object')) return DISPUTED;
  const fields = agreeFields(known as Fields[]);
  return Object.values(fields).includes(DISPUTED) ? DISPUTED : fields;
}

const agreeFields = (copies: ReadonlyArray<Fields>): Fields =>
  Object.fromEntries([...new Set(copies.flatMap(Object.keys))].map((key) => [key, agree(copies.map((copy) => copy[key]), key)]));

/**
 * One filing from its copies, or when they disagree each different one. What only one copy knows is filled in where they
 * agree about the rest. `lesser` copies do no more than that.
 */
export function mergeCopies<T extends object>(copies: ReadonlyArray<T>, lesser: ReadonlyArray<T> = []): T[] {
  if (copies.length + lesser.length === 1) return [...copies];
  const agreed = agreeFields(copies as Fields[]);
  if (!Object.values(agreed).includes(DISPUTED)) {
    const more = Object.entries(agreeFields(lesser as Fields[])).filter(([key, value]) => value !== DISPUTED && !isKnown(agreed[key]));
    return [{ ...agreed, ...Object.fromEntries(more) } as T];
  }
  // Each copy as it is, but links and the like are the same in all.
  const completed = (copies as Fields[]).map((copy) => Object.fromEntries(Object.entries(agreed).map(([key, value]) =>
    [key, value === DISPUTED || (!isKnown(copy[key]) && !ORIGIN.has(key)) ? copy[key] : value])));
  const distinct = [...new Map(completed.map((copy) => [canonicalJson(copy), copy]))].sort(([a], [b]) => (a < b ? -1 : 1));
  // A copy that only knows less than another is not a reading of its own.
  return distinct.filter(([text, copy]) => !distinct.some(([other, fuller]) => {
    const both = text === other ? DISPUTED : agree([copy, fuller]);
    return both !== DISPUTED && canonicalJson(both) === other;
  })).map(([, copy]) => copy as T);
}

interface Timed { filingDate: string; edgarAcceptanceTime: string; timestampPrecision: string }
/** `mergeCopies` for filings whose missing time is given as the end of the filing date. */
export function mergeTimedCopies<T extends Timed>(copies: ReadonlyArray<T>, lesser: ReadonlyArray<T> = []): T[] {
  const [own, others] = [copies, lesser].map((list) => list.map((copy) => (copy.timestampPrecision === 'filing_date' ? { ...copy, timestampPrecision: null, edgarAcceptanceTime: null } : copy) as T));
  return mergeCopies(own!, others!).map((copy) => (copy.edgarAcceptanceTime ? copy : { ...copy, timestampPrecision: 'filing_date', edgarAcceptanceTime: `${copy.filingDate}T23:59:59.000Z` }));
}

/** One campaign, issuer or quarter as it looks with each choice of one copy per filing. A copy that names another place is absent here. */
export interface Readings<T> {
  readings: T[][];
  /** The filings whose copies disagree about something here. */
  disputed: string[];
  /** False when there are too many choices to try them all. Nothing holds then. Each copy is still in one of the readings. */
  complete: boolean;
}
const MAX_READINGS = 64;

/** Every place that a copy names. `placeOf` gives null for a copy that is out of scope. */
export function readingsByPlace<T>(filings: Iterable<T>, idOf: (filing: T) => string, placeOf: (filing: T) => string | null): Map<string, Readings<T>> {
  const places = new Map<string, Map<string, Set<T | null>>>();
  for (const [id, copies] of groupBy(filings, idOf)) {
    for (const place of new Set(copies.map(placeOf))) {
      if (place === null) continue;
      if (!places.has(place)) places.set(place, new Map());
      places.get(place)!.set(id, new Set(copies.map((copy) => (placeOf(copy) === place ? copy : null))));
    }
  }
  return new Map([...places].map(([place, filed]) => {
    const choices = [...filed.values()].map((copies) => [...copies]);
    const complete = choices.reduce((count, { length }) => count * length, 1) <= MAX_READINGS;
    const readings = complete
      ? choices.reduce<Array<Array<T | null>>>((all, copies) => all.flatMap((reading) => copies.map((copy) => [...reading, copy])), [[]])
      : Array.from({ length: Math.max(...choices.map(({ length }) => length)) }, (_, i) => choices.map((copies) => copies[i] ?? copies[0]!));
    return [place, { readings: readings.map((reading) => reading.filter((copy) => copy !== null)), disputed: [...filed.keys()].filter((id) => filed.get(id)!.size > 1), complete }];
  }));
}

/**
 * What the readings of a place give under each key, and the one row that they all give. A row may differ in these `words`,
 * which are then left out of it: they are shown, but nothing is worked out from them.
 */
export function compareReadings<T, R extends object>({ readings, complete }: Readings<T>, read: (filings: T[]) => ReadonlyMap<string, R>, words: ReadonlyArray<keyof R> = []) {
  const results = readings.map(read);
  return [...new Set(results.flatMap((result) => [...result.keys()]))].map((key) => {
    const given = results.flatMap((result) => result.get(key) ?? []);
    const unclear = Object.fromEntries(words.filter((word) => !alike(given.map((row) => row[word]))).map((word) => [word, null]));
    const rows = given.map((row) => ({ ...row, ...unclear }) as R);
    return { key, given, agreed: complete && rows.length === results.length && alike(rows) ? rows[0]! : null };
  });
}

export const copiesDisagree = (disputed: ReadonlyArray<string>): string => `Copies of filing ${disputed.toSorted().join(', ')} disagree. Read it from the SEC again.`;
/** That sentence in a longer reason. */
export const COPIES_DISAGREE = /Copies of filing [^ ]+(?:, [^ ]+)* disagree\. Read it from the SEC again\./;
