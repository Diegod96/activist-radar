import { constants } from 'node:buffer';
import { Form13fBundleInputSchema, type Form13fBundleInput } from '../../shared/contracts.ts';

// A UTF-16 code unit can occupy up to three UTF-8 bytes. Node enforces the decoded string limit.
const MAX_VALUE_BYTES = constants.MAX_STRING_LENGTH * 3;
const QUOTE = 0x22; // "
const BACKSLASH = 0x5c; // \
const COMMA = 0x2c; // ,
const COLON = 0x3a; // :
const OPEN_OBJECT = 0x7b; // {
const CLOSE_OBJECT = 0x7d; // }
const OPEN_ARRAY = 0x5b; // [
const CLOSE_ARRAY = 0x5d; // ]

function isWhitespace(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/**
 * Frames the bundle object and its top-level arrays in bytes. JSON.parse still handles
 * the syntax inside each value, including escapes and legacy pretty-printed filings.
 * Keeping the byte spans intact also keeps UTF-8 characters intact.
 */
class BundleReader {
  private offset = 0;

  constructor(private readonly data: Buffer, private readonly maxValueBytes: number) {}

  read(): unknown {
    this.skipWhitespace();
    const value = this.take(OPEN_OBJECT) ? this.readObject() : this.readValue();
    if (this.offset !== this.data.length) this.invalid('Unexpected trailing data');
    return value;
  }

  private readObject(): Record<string, unknown> {
    const entries = new Map<string, unknown>();
    if (!this.take(CLOSE_OBJECT)) {
      do {
        const key = this.readValue();
        if (typeof key !== 'string') this.invalid('Expected a property name');
        this.expect(COLON);
        // Map also preserves JSON.parse's last-key-wins behavior without invoking setters.
        entries.set(key, this.take(OPEN_ARRAY) ? this.readArray() : this.readValue());
      } while (this.take(COMMA));
      this.expect(CLOSE_OBJECT);
    }
    return Object.fromEntries(entries);
  }

  private readArray(): unknown[] {
    const values: unknown[] = [];
    if (!this.take(CLOSE_ARRAY)) {
      do {
        values.push(this.readValue());
      } while (this.take(COMMA));
      this.expect(CLOSE_ARRAY);
    }
    return values;
  }

  private readValue(): unknown {
    const start = this.offset;
    let depth = 0;
    for (; this.offset < this.data.length; this.offset++) {
      const byte = this.data[this.offset];
      if (byte === QUOTE) {
        this.skipString();
      } else if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
        depth++;
      } else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && (byte === COMMA || byte === COLON || isWhitespace(byte))) {
        break;
      }
    }
    const end = this.offset;
    if (end - start > this.maxValueBytes) {
      throw new RangeError(`JSON value at byte ${start} exceeds the ${this.maxValueBytes}-byte decode limit`);
    }
    const value: unknown = JSON.parse(this.data.toString('utf8', start, end));
    this.skipWhitespace();
    return value;
  }

  private skipString(): void {
    while (++this.offset < this.data.length) {
      const byte = this.data[this.offset];
      if (byte === QUOTE) return;
      if (byte === BACKSLASH) this.offset++;
    }
    this.invalid('Unterminated string');
  }

  private take(byte: number): boolean {
    if (this.data[this.offset] !== byte) return false;
    this.offset++;
    this.skipWhitespace();
    return true;
  }

  private expect(byte: number): void {
    if (!this.take(byte)) this.invalid(`Expected '${String.fromCharCode(byte)}'`);
  }

  private skipWhitespace(): void {
    while (isWhitespace(this.data[this.offset])) this.offset++;
  }

  private invalid(message: string): never {
    throw new SyntaxError(`${message} at byte ${this.offset}`);
  }
}

/**
 * Reads the same bytes the builder hashed, with at most one JSON value decoded at a time.
 * An individual filing (including its holdings), any other array item, or a non-array
 * metadata value must fit in one string. The input Buffer and parsed bundle still
 * need to fit in memory.
 */
export function parseForm13fBundle(
  path: string,
  data: Buffer,
  maxValueBytes = MAX_VALUE_BYTES,
): Form13fBundleInput {
  if (!Number.isSafeInteger(maxValueBytes) || maxValueBytes < 1 || maxValueBytes > MAX_VALUE_BYTES) {
    throw new RangeError(`Invalid 13F bundle decode limit: ${maxValueBytes}`);
  }
  let raw: unknown;
  try {
    raw = new BundleReader(data, maxValueBytes).read();
  } catch (error) {
    throw new Error(`Invalid JSON in build input ${path}: ${(error as Error).message}`, { cause: error });
  }
  const result = Form13fBundleInputSchema.safeParse(raw);
  if (!result.success) throw new Error(`Build input ${path} failed validation: ${result.error.message}`);
  return result.data;
}
