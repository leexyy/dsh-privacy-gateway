/**
 * The values behind the placeholders, in memory only (design §5.2): a
 * restart loses them, and the next request that has a value brings it back.
 * Past `maxValues` the half used longest ago is let go and the known index
 * is made again (magpie `makeRoom`).
 *
 * The known index (magpie known.go): a value masked once is masked again
 * wherever it shows up in a request, whatever is around it. The vendor
 * answers about a placeholder in words of its own ("the password is
 * ⟦DSH_REDACTED:SECRET_…⟧"), the agent reads the value there, and on the next turn
 * that text comes back in the history where no rule matches it.
 */
import { ALNUM } from './checks.ts'
import { kindOf } from './placeholder.ts'
import { shapeChar } from './shape.ts'

/** The shortest value matched as known: shorter ones would turn up all over ordinary text. */
export const MIN_KNOWN = 8

/** The lengths the known index keys its buckets by, longest first: a shared prefix stays a small bucket. */
const INDEX_LENGTHS = [24, 16, MIN_KNOWN] as const

/** The longest index key a value of `v.length` characters can have. */
function indexLen(v: string): number {
  for (const n of INDEX_LENGTHS) if (v.length >= n) return n
  return MIN_KNOWN
}

interface KnownValue {
  v: string
  p: string
  kind: string
}

export interface KnownSpan {
  start: number
  end: number
  kind: string
}

/** A made-up key in a text (docs/adr/0015), and the one it is. */
export interface ShapeSpan {
  start: number
  end: number
  shape: string
}

const BITS = 1 << 20

/** A 20-bit hash of the four characters at s[i]. */
function gram(s: string, i: number): number {
  const g = (s.charCodeAt(i) ^ (s.charCodeAt(i + 1) << 7) ^ (s.charCodeAt(i + 2) << 14) ^ (s.charCodeAt(i + 3) << 21)) >>> 0
  return Math.imul(g, 2654435761) >>> 12
}

/**
 * s[a:b] is the known value itself, not a piece of a longer one: a number
 * with no letter or digit beside it, an email not part of a longer address
 * (a full stop may end the sentence after it), a secret with no letter or
 * digit against it.
 */
function standsAlone(kind: string, s: string, a: number, b: number): boolean {
  const before = a > 0 ? (s[a - 1] as string) : ''
  const after = b < s.length ? (s[b] as string) : ''
  const is = (c: string, set: string): boolean => c !== '' && set.includes(c)
  switch (kind) {
    case 'PHONE': case 'BANK_CARD': case 'ID_CARD':
      return !is(before, ALNUM) && !is(after, ALNUM)
    case 'EMAIL':
      if (is(before, ALNUM + '._%+-') || is(after, ALNUM + '_%+')) return false
      return !is(after, '.-') || b + 1 >= s.length || !is(s[b + 1] as string, ALNUM)
  }
  return !(is(before, ALNUM) && is(s[a] as string, ALNUM)) && !(is(after, ALNUM) && is(s[b - 1] as string, ALNUM))
}

export class ValueTable {
  readonly maxValues: number
  /** placeholder → value, the least recently used first. */
  #values = new Map<string, string>()
  #kinds = new Set<string>()
  /** The first `indexLen(v)` characters of a value → its bucket, one entry per value. */
  #known = new Map<string, KnownValue[]>()
  /** value → the entry in its bucket, so remembering one twice does not walk the bucket. */
  #byValue = new Map<string, KnownValue>()
  #bits = new Uint32Array(BITS / 32)
  /** made-up key → its kind (docs/adr/0015); their values are in #values with the placeholders'. */
  #shapes = new Map<string, string>()
  /** placeholder → the sessions that saw it in a masked model request. */
  #sessions = new Map<string, Set<string>>()
  /** The made-up keys by their first MIN_KNOWN characters, and the gram filter over them. */
  #shapeHeads = new Map<string, string[]>()
  #shapeBits = new Uint32Array(BITS / 32)
  /** The made-up keys in order, for the stream's tail; undefined until asked for after a change. */
  #shapeSorted: string[] | undefined
  constructor(maxValues: number) {
    this.maxValues = maxValues
  }

  get size(): number {
    return this.#values.size
  }

  /** Remembers `value` behind `placeholder`, or marks it used now. */
  put(placeholder: string, kind: string, value: string): void {
    const have = this.#values.get(placeholder)
    if (have !== undefined) {
      // a tag is 40 bits of HMAC: two values under one is a collision, and
      // restoring either would send the other's value. Fail closed instead.
      if (have !== value) throw new Error(`dsh-privacy-gateway: placeholder collision at ${placeholder}`)
      this.#values.delete(placeholder)
      this.#values.set(placeholder, value)
      return
    }
    this.#makeRoom()
    this.#values.set(placeholder, value)
    this.#kinds.add(kind)
    this.#addKnown(placeholder, kind, value)
  }

  /**
   * Remembers `value` behind the made-up key `shape`, or marks it used now.
   * False where `shape` stands for another value already, which no made-up
   * key does by chance: the value goes as its placeholder then.
   */
  putShape(shape: string, kind: string, value: string): boolean {
    const have = this.#values.get(shape)
    if (have !== undefined) {
      if (have !== value || !this.#shapes.has(shape)) return false
      this.#values.delete(shape)
      this.#values.set(shape, value)
      return true
    }
    this.#makeRoom()
    this.#values.set(shape, value)
    this.#kinds.add(kind)
    this.#addShape(shape, kind)
    this.#addKnown(shape, kind, value)
    return true
  }

  /** How many made-up keys the table has. */
  get shapes(): number {
    return this.#shapes.size
  }

  /** The kind the made-up key `shape` stands for, where it is one. */
  shapeKind(shape: string): string | undefined {
    return this.#shapes.get(shape)
  }

  /** Where s has a made-up key, left to right, none overlapping. */
  shapeSpans(s: string): ShapeSpan[] {
    if (this.#shapes.size === 0 || s.length < MIN_KNOWN) return []
    const out: ShapeSpan[] = []
    for (let i = 0; i + MIN_KNOWN <= s.length; i++) {
      const g = gram(s, i)
      if ((((this.#shapeBits[g >>> 5] as number) >>> (g & 31)) & 1) === 0) continue
      const bucket = this.#shapeHeads.get(s.slice(i, i + MIN_KNOWN))
      if (!bucket) continue
      let best: string | undefined
      for (const f of bucket) if ((!best || f.length > best.length) && s.startsWith(f, i)) best = f
      if (best) {
        out.push({ start: i, end: i + best.length, shape: best })
        i += best.length - 1
      }
    }
    return out
  }

  /**
   * How much of the end of s may be the start of a made-up key the next piece
   * of a stream goes on with: the characters a key may have at the end of s,
   * where some key starts with them and is longer.
   */
  shapeTail(s: string): number {
    if (this.#shapes.size === 0) return 0
    let i = s.length
    while (i > 0 && shapeChar(s[i - 1])) i--
    const w = s.slice(i)
    if (w === '') return 0
    const sorted = (this.#shapeSorted ??= [...this.#shapes.keys()].sort())
    let lo = 0
    let hi = sorted.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if ((sorted[mid] as string) < w) lo = mid + 1
      else hi = mid
    }
    for (let j = lo; j < sorted.length && (sorted[j] as string).startsWith(w); j++) {
      if ((sorted[j] as string).length > w.length) return w.length
    }
    return 0
  }

  #addShape(shape: string, kind: string): void {
    this.#shapes.set(shape, kind)
    this.#shapeSorted = undefined
    const head = shape.slice(0, MIN_KNOWN)
    const bucket = this.#shapeHeads.get(head)
    if (bucket) bucket.push(shape)
    else this.#shapeHeads.set(head, [shape])
    const g = gram(shape, 0)
    this.#shapeBits[g >>> 5] = ((this.#shapeBits[g >>> 5] as number) | (1 << (g & 31))) >>> 0
  }

  get(placeholder: string): string | undefined {
    return this.#values.get(placeholder)
  }

  /** Notes that a session has seen this placeholder in one of its masked requests. */
  noteSession(placeholder: string, session: string): void {
    if (!this.#values.has(placeholder)) return
    let seen = this.#sessions.get(placeholder)
    if (seen === undefined) {
      seen = new Set()
      this.#sessions.set(placeholder, seen)
    }
    seen.add(session)
  }

  /**
   * Whether the session may restore this placeholder. A placeholder whose
   * origin is unknown (for example one learned before this bookkeeping) stays
   * restorable; one seen in any known session is limited to those sessions.
   */
  allowsSession(placeholder: string, session: string | undefined): boolean {
    if (session === undefined) return true
    const seen = this.#sessions.get(placeholder)
    return seen === undefined || seen.has(session)
  }

  /** An in-memory audit snapshot, never a record or Remote payload. Strings are shared, not copied. */
  trueforms(): Array<[value: string, placeholder: string]> {
    return [...this.#values].map(([placeholder, value]) => [value, placeholder])
  }

  /** The kinds a placeholder has been made for. */
  kinds(): ReadonlySet<string> {
    return this.#kinds
  }

  /** Where s has a known value whose kind `covers` takes; where two start at one place, the longer. */
  knownSpans(s: string, covers: (kind: string) => boolean): KnownSpan[] {
    if (this.#known.size === 0 || s.length < MIN_KNOWN) return []
    const out: KnownSpan[] = []
    for (let i = 0; i + MIN_KNOWN <= s.length; i++) {
      const g = gram(s, i)
      if ((((this.#bits[g >>> 5] as number) >>> (g & 31)) & 1) === 0) continue
      let best: KnownValue | undefined
      for (const len of INDEX_LENGTHS) {
        if (i + len > s.length) continue
        const bucket = this.#known.get(s.slice(i, i + len))
        if (!bucket) continue
        for (const k of bucket) {
          if (!covers(k.kind)) continue
          if ((best && k.v.length <= best.v.length) || !s.startsWith(k.v, i) || !standsAlone(k.kind, s, i, i + k.v.length)) continue
          best = k
        }
      }
      if (best) {
        out.push({ start: i, end: i + best.v.length, kind: best.kind })
        i += best.v.length - 1
      }
    }
    return out
  }

  #addKnown(p: string, kind: string, v: string): void {
    // the user's own words match anywhere already
    if (kind === 'TERM' || v.length < MIN_KNOWN) return
    const have = this.#byValue.get(v)
    if (have !== undefined) {
      // one value under two kinds: the same one wins whichever came first
      if (p < have.p) {
        have.p = p
        have.kind = kind
      }
      return
    }
    const k: KnownValue = { v, p, kind }
    this.#byValue.set(v, k)
    const head = v.slice(0, indexLen(v))
    const bucket = this.#known.get(head)
    if (bucket) bucket.push(k)
    else this.#known.set(head, [k])
    const g = gram(v, 0)
    this.#bits[g >>> 5] = ((this.#bits[g >>> 5] as number) | (1 << (g & 31))) >>> 0
  }

  #makeRoom(): void {
    if (this.#values.size < this.maxValues) return
    let drop = Math.floor(this.#values.size / 2)
    for (const k of this.#values.keys()) {
      if (drop-- <= 0) break
      this.#values.delete(k)
      this.#sessions.delete(k)
    }
    this.#known = new Map()
    this.#byValue = new Map()
    this.#bits.fill(0)
    const shapes = this.#shapes
    this.#shapes = new Map()
    this.#shapeHeads = new Map()
    this.#shapeBits.fill(0)
    this.#shapeSorted = undefined
    for (const [p, v] of this.#values) {
      const shapeKind = shapes.get(p)
      if (shapeKind !== undefined) this.#addShape(p, shapeKind)
      this.#addKnown(p, shapeKind ?? kindOf(p), v)
    }
  }
}
