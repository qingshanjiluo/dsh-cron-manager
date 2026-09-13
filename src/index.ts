/**
 * Cron expression intelligence for DeepSeek Harness. `cron_parse` expands a
 * five-field (or `@macro`) expression into per-field value tables,
 * `cron_describe` renders it as English prose, and `cron_next` computes the
 * next fire timestamps against a caller-supplied reference instant in a
 * fixed-offset zone. All three tools are pure functions of their arguments:
 * no clock is read, no crontab is touched, and no subprocess or network call
 * is made. Parsed expressions are memoized in a bounded in-memory table so
 * repeated questions about the same expression stay cheap.
 * @module @qingshanjiluo/dsh-cron-manager
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

export const name = 'dsh-cron-manager'
export const inject = ['tools']

/** Deployment configuration for the cron intelligence tools. */
export interface Config {
  /**
   * Wall-clock zone the schedule fields are read in. Accepted forms are
   * `UTC`, `Z`, `GMT`, `[+-]HH`, `[+-]HH:MM`, and `[+-]HHMM`. Fixed offsets
   * only — no DST is applied — and an unrecognized value falls back to UTC.
   */
  defaultZone: string
  /** How many fire times `cron_next` returns when the caller omits `n`. */
  defaultCount: number
  /** Upper bound enforced on the `n` argument of `cron_next`. */
  maxCount: number
}

/** Schemastery configuration for the cron intelligence tools. */
export const Config: z<Config> = z.object({
  defaultZone: z.string().default('UTC'),
  defaultCount: z.number().default(5),
  maxCount: z.number().default(50),
})

/* ---------------------------------------------------------------------------------- */
/* Field tables                                                                        */
/* ---------------------------------------------------------------------------------- */

/** The five cron fields, in positional order. */
type FieldKey = 'minute' | 'hour' | 'dayOfMonth' | 'month' | 'dayOfWeek'

/** How one field was written; drives the English fragments. */
type FieldKind = 'all' | 'list' | 'range' | 'step' | 'rangeStep' | 'mixed' | 'invalid'

/** One parsed cron field: its source text plus the expanded value table. */
interface FieldSpec {
  /** Field text as written; empty for an expression that failed to parse. */
  raw: string
  /** Structural classification of the field. */
  kind: FieldKind
  /** Whether the field is unrestricted (`*` or `?`). */
  all: boolean
  /** Expanded, de-duplicated, ascending values; empty when `all` is true. */
  values: number[]
  /** Short English fragment, for example `every 5 minutes` or `on days 1 and 15`. */
  text: string
}

/** Bounds and display tables for one cron field. */
interface FieldDef {
  key: FieldKey
  label: string
  min: number
  max: number
  /** Highest value a `*` expands to; differs from `max` for day of week (7 === 0). */
  starMax: number
  singular: string
  plural: string
  /** Whole phrase emitted when the field is unrestricted. */
  every: string
  /** Whether values render zero-padded, as clock parts do. */
  pad: boolean
  /** Case-insensitive three-letter aliases accepted for this field. */
  aliases?: Readonly<Record<string, number>>
  /** Names projected back out when describing values, keyed by field value. */
  display?: Readonly<Record<number, string>>
}

const MONTH_ALIASES: Readonly<Record<string, number>> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
}

/** Month names keyed by the field value itself, so there is no index offset. */
const MONTH_DISPLAY: Readonly<Record<number, string>> = {
  1: 'January', 2: 'February', 3: 'March', 4: 'April', 5: 'May', 6: 'June',
  7: 'July', 8: 'August', 9: 'September', 10: 'October', 11: 'November', 12: 'December',
}

const DAY_ALIASES: Readonly<Record<string, number>> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
}

/** Weekday names keyed by cron day-of-week, where 0 is Sunday. */
const DAY_DISPLAY: Readonly<Record<number, string>> = {
  0: 'Sun', 1: 'Mon', 2: 'Tue', 3: 'Wed', 4: 'Thu', 5: 'Fri', 6: 'Sat',
}

/** The authoritative field table every parser branch reads from. */
const FIELD_DEFS: readonly FieldDef[] = [
  {
    key: 'minute', label: 'minute', min: 0, max: 59, starMax: 59,
    singular: 'minute', plural: 'minutes', every: 'every minute', pad: true,
  },
  {
    key: 'hour', label: 'hour', min: 0, max: 23, starMax: 23,
    singular: 'hour', plural: 'hours', every: 'every hour', pad: true,
  },
  {
    key: 'dayOfMonth', label: 'day of month', min: 1, max: 31, starMax: 31,
    singular: 'day', plural: 'days', every: 'every day of the month', pad: false,
  },
  {
    key: 'month', label: 'month', min: 1, max: 12, starMax: 12,
    singular: 'month', plural: 'months', every: 'every month', pad: false,
    aliases: MONTH_ALIASES, display: MONTH_DISPLAY,
  },
  {
    key: 'dayOfWeek', label: 'day of week', min: 0, max: 7, starMax: 6,
    singular: 'day', plural: 'days', every: 'every day of the week', pad: false,
    aliases: DAY_ALIASES, display: DAY_DISPLAY,
  },
]

const FIELD_INDEX: Record<FieldKey, FieldDef> = {
  minute: FIELD_DEFS[0]!,
  hour: FIELD_DEFS[1]!,
  dayOfMonth: FIELD_DEFS[2]!,
  month: FIELD_DEFS[3]!,
  dayOfWeek: FIELD_DEFS[4]!,
}

/** Supported `@` macros, expanded to their five-field spelling. */
const MACROS: Readonly<Record<string, string>> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

/** Scan horizon in days: four years, so a 29 February schedule is reachable. */
const MAX_SCAN_DAYS = 1_465

/** A fully parsed expression: field tables plus fast membership sets. */
interface CronSpec {
  source: string
  expression: string
  fields: Record<FieldKey, FieldSpec>
  sets: Record<FieldKey, ReadonlySet<number>>
}

/** Rejected input carrying a model-facing explanation. */
class CronError extends Error {}

/* ---------------------------------------------------------------------------------- */
/* Parsing                                                                             */
/* ---------------------------------------------------------------------------------- */

/** Placeholder field projected into every output when parsing failed. */
const INVALID_FIELD: FieldSpec = { raw: '', kind: 'invalid', all: false, values: [], text: '' }

/**
 * Build the placeholder fields projected by all tools when an expression is
 * rejected, so every output keeps its declared shape.
 * @returns Five invalid field specs.
 */
function invalidFields(): Record<FieldKey, FieldSpec> {
  const fields = {} as Record<FieldKey, FieldSpec>
  for (const def of FIELD_DEFS) fields[def.key] = { ...INVALID_FIELD }
  return fields
}

/**
 * Resolve one numeric or alias token to its field value.
 * @param def - Owning field.
 * @param token - Bare number or three-letter name.
 * @param entry - Full list entry, used in diagnostics.
 * @returns The in-bounds value.
 * @throws {CronError} when the token is unknown or out of range.
 */
function parseAtom(def: FieldDef, token: string, entry: string): number {
  let value: number
  if (/^\d+$/.test(token)) {
    value = Number(token)
  } else {
    const mapped = def.aliases?.[token.toUpperCase()]
    if (mapped === undefined) {
      if (isQuartzDayToken(token)) {
        throw new CronError(`${def.label} field entry "${entry}" uses day-syntax tokens (L, W, #) that are not supported`)
      }
      throw new CronError(`${def.label} field entry "${entry}" is not ${def.aliases ? 'a number or a known name' : 'a number'}`)
    }
    value = mapped
  }
  if (value < def.min || value > def.max) {
    throw new CronError(`${def.label} value ${value} is out of range ${def.min}-${def.max}`)
  }
  return value
}

/** Fold day-of-week 7 onto Sunday (0); every other field is already canonical. */
function normalizeValue(def: FieldDef, value: number): number {
  return def.key === 'dayOfWeek' && value === 7 ? 0 : value
}

/**
 * Whether an unmatched token is Quartz/Spring day syntax this parser rejects:
 * a bare or numeric `L` (last day), `W` (weekday-nearest), or `n#d` (nth
 * weekday). Only tokens that failed number and alias resolution reach this
 * test, so real names such as `JUL` and `WED` are never misread as syntax.
 * @param token - Unresolved field token.
 * @returns Whether to answer with the day-syntax hint.
 */
function isQuartzDayToken(token: string): boolean {
  return /^[0-9lw#]+$/i.test(token) && /[lw#]/i.test(token)
}

/**
 * Parse one cron field into its value table.
 * @param def - Owning field.
 * @param raw - Field text as written.
 * @returns The expanded field spec.
 * @throws {CronError} when the field is malformed or out of bounds.
 */
function parseField(def: FieldDef, raw: string): FieldSpec {
  const field = raw.trim()
  if (field.length === 0) throw new CronError(`${def.label} field is missing`)
  if (field === '*' || field === '?') {
    return { raw: field, kind: 'all', all: true, values: [], text: def.every }
  }

  const entries = field.split(',')
  const collected = new Set<number>()
  let sawStep = false
  let sawRange = false

  for (const rawEntry of entries) {
    const entry = rawEntry.trim()
    if (entry.length === 0) {
      throw new CronError(`${def.label} field "${field}" contains an empty list entry`)
    }
    const slashParts = entry.split('/')
    if (slashParts.length > 2) {
      throw new CronError(`${def.label} entry "${entry}" declares more than one step`)
    }
    let step = 1
    if (slashParts.length === 2) {
      sawStep = true
      const stepText = (slashParts[1] ?? '').trim()
      if (!/^\d+$/.test(stepText)) {
        throw new CronError(`${def.label} entry "${entry}" needs a positive integer step after "/"`)
      }
      step = Number(stepText)
      if (step < 1) throw new CronError(`${def.label} entry "${entry}" step must be 1 or greater`)
    }

    const base = (slashParts[0] ?? '').trim()
    let start: number
    let end: number
    if (base === '*' || base === '?') {
      start = def.min
      end = def.starMax
    } else if (base.includes('-')) {
      const bounds = base.split('-')
      if (bounds.length !== 2) {
        throw new CronError(`${def.label} range "${base}" must have exactly two endpoints`)
      }
      sawRange = true
      start = parseAtom(def, (bounds[0] ?? '').trim(), entry)
      end = parseAtom(def, (bounds[1] ?? '').trim(), entry)
      if (end < start) {
        throw new CronError(`${def.label} range "${base}" ends before it starts; ranges must ascend`)
      }
    } else {
      const value = parseAtom(def, base, entry)
      start = value
      // Vixie allows `a/s`, which means `a-max/s`.
      end = slashParts.length === 2 ? def.starMax : value
    }

    for (let value = start; value <= end; value += step) collected.add(normalizeValue(def, value))
  }

  const values = [...collected].sort((left, right) => left - right)
  let kind: FieldKind
  if (entries.length > 1) kind = 'mixed'
  else if (sawStep) kind = sawRange ? 'rangeStep' : 'step'
  else if (sawRange) kind = 'range'
  else kind = 'list'

  return { raw: field, kind, all: false, values, text: describeField(def, kind, values, field) }
}

/**
 * Format one value list as English, honouring per-field names and padding.
 * @param def - Owning field.
 * @param values - Ascending values.
 * @returns Joined phrase such as `0, 15 and 30` or `Mon and Tue`.
 */
function formatValues(def: FieldDef, values: readonly number[]): string {
  return joinPhrase(values.map(value => {
    if (def.display) return def.display[value] ?? String(value)
    return def.pad ? pad(value) : String(value)
  }))
}

/**
 * Join English fragments with commas and a final `and`.
 * @param parts - Fragments in order.
 * @returns One phrase.
 */
function joinPhrase(parts: readonly string[]): string {
  if (parts.length === 0) return ''
  if (parts.length === 1) return parts[0] ?? ''
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

/**
 * Build the short English fragment for one parsed field.
 * @param def - Owning field.
 * @param kind - Structural classification.
 * @param values - Expanded ascending values.
 * @param raw - Field text as written.
 * @returns A phrase such as `every 5 minutes` or `on day 1 of the month`.
 */
function describeField(def: FieldDef, kind: FieldKind, values: readonly number[], raw: string): string {
  if (kind === 'all') return def.every
  const list = formatValues(def, values)
  const noun = values.length === 1 ? def.singular : def.plural
  if (def.key === 'dayOfMonth') return `on ${noun} ${list} of the month`
  if (def.key === 'dayOfWeek') return `on ${list}`
  if (def.key === 'month') return `in ${list}`
  const step = starStepOf(raw)
  if (kind === 'step' && step !== undefined) return `every ${step} ${noun}`
  return `at ${noun} ${list}`
}

/** Read the step magnitude out of a wildcard-step field such as `*` slash `n`. */
function starStepOf(raw: string): number | undefined {
  const match = /^\*\/(\d+)$/.exec(raw)
  return match?.[1] === undefined ? undefined : Number(match[1])
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/* ---------------------------------------------------------------------------------- */
/* Description                                                                         */
/* ---------------------------------------------------------------------------------- */

/**
 * Describe the time-of-day portion of a schedule.
 * @param spec - Parsed expression.
 * @returns Lowercase clause, e.g. `at 03:00` or `every 5 minutes of every hour`.
 */
function describeTime(spec: CronSpec): string {
  const minute = spec.fields.minute!
  const hour = spec.fields.hour!
  if (minute.all && hour.all) return 'every minute'
  if (minute.all) return `every minute of ${hourPhrase(hour)}`
  if (hour.all) return `${minutePhrase(minute)} of every hour`
  if (minute.values.length * hour.values.length <= 12) {
    const times: string[] = []
    for (const hourValue of hour.values) {
      for (const minuteValue of minute.values) times.push(`${pad(hourValue)}:${pad(minuteValue)}`)
    }
    times.sort()
    return `at ${joinPhrase(times)}`
  }
  return `${minutePhrase(minute)} of ${hourPhrase(hour)}`
}

function minutePhrase(field: FieldSpec): string {
  const def = FIELD_INDEX.minute!
  if (field.all) return `every ${def.singular}`
  const step = starStepOf(field.raw)
  if (step !== undefined) return `every ${step} ${def.plural}`
  return `minutes ${formatValues(def, field.values)}`
}

function hourPhrase(field: FieldSpec): string {
  const def = FIELD_INDEX.hour!
  if (field.all) return `every ${def.singular}`
  const step = starStepOf(field.raw)
  if (step !== undefined) return `every ${step} ${def.plural}`
  return `hours ${formatValues(def, field.values)}`
}

/**
 * Describe the day and month portions of a schedule.
 * @param spec - Parsed expression.
 * @returns Clauses to append after the time-of-day phrase; empty when unrestricted.
 */
function describeDayAndMonth(spec: CronSpec): string[] {
  const dom = spec.fields.dayOfMonth!
  const dow = spec.fields.dayOfWeek!
  const month = spec.fields.month!
  const clauses: string[] = []

  const domText = dom.all
    ? undefined
    : `${dom.values.length === 1 ? 'day' : 'days'} ${formatValues(FIELD_INDEX.dayOfMonth!, dom.values)} of the month`
  const dowText = dow.all ? undefined : formatValues(FIELD_INDEX.dayOfWeek!, dow.values)

  if (domText !== undefined && dowText !== undefined) {
    clauses.push(`on ${domText} or on ${dowText} (either match fires)`)
  } else if (domText !== undefined) {
    clauses.push(`on ${domText}`)
  } else if (dowText !== undefined) {
    clauses.push(`on ${dowText}`)
  }

  if (!month.all) clauses.push(`in ${formatValues(FIELD_INDEX.month!, month.values)}`)
  return clauses
}

/**
 * Render a parsed expression as one English sentence.
 * @param spec - Parsed expression.
 * @returns Capitalized description ending in a period.
 */
function describeSpec(spec: CronSpec): string {
  const sentence = [describeTime(spec), ...describeDayAndMonth(spec)].join(' ')
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`
}

/* ---------------------------------------------------------------------------------- */
/* Compile + memo table                                                                */
/* ---------------------------------------------------------------------------------- */

/** Bounded in-memory table of compiled expressions. */
const PARSE_CACHE_LIMIT = 256
const parseCache = new Map<string, CronSpec>()

/**
 * Collapse whitespace and expand an `@macro` into five fields.
 * @param input - Raw expression text.
 * @returns Normalized five-field text.
 * @throws {CronError} for empty, macro, or field-count problems.
 */
function normalizeExpression(input: string): string {
  const source = input.trim().replace(/\s+/g, ' ')
  if (source.length === 0) throw new CronError('expression is empty')
  if (source.startsWith('@')) {
    const macro = MACROS[source.toLowerCase()]
    if (macro !== undefined) return macro
    if (source.toLowerCase() === '@reboot') {
      throw new CronError('@reboot is not a time-based schedule; it names a boot-time job')
    }
    throw new CronError(`unknown macro "${source}"; supported: ${Object.keys(MACROS).join(', ')}`)
  }
  const count = source.split(' ').length
  if (count !== 5) {
    const hint = count === 6 ? ' (a leading seconds field is not supported)' : ''
    throw new CronError(`expected 5 space-separated fields: minute hour day-of-month month day-of-week, got ${count}${hint}`)
  }
  return source
}

/**
 * Compile an expression, memoizing successes in the in-memory table.
 * @param input - Raw expression text.
 * @returns Parsed spec whose arrays must be copied before they are returned.
 * @throws {CronError} describing the first problem found.
 */
function compileCron(input: string): CronSpec {
  const normalized = normalizeExpression(input)
  const cached = parseCache.get(normalized)
  if (cached !== undefined) return cached

  const tokens = normalized.split(' ')
  const fields = {} as Record<FieldKey, FieldSpec>
  const sets = {} as Record<FieldKey, ReadonlySet<number>>
  FIELD_DEFS.forEach((def, index) => {
    const spec = parseField(def, tokens[index] ?? '')
    fields[def.key] = spec
    sets[def.key] = new Set(spec.values)
  })

  const compiled: CronSpec = { source: input.trim(), expression: normalized, fields, sets }
  if (parseCache.size >= PARSE_CACHE_LIMIT) parseCache.clear()
  parseCache.set(normalized, compiled)
  return compiled
}

/* ---------------------------------------------------------------------------------- */
/* Scheduling math (fixed offset, no DST)                                              */
/* ---------------------------------------------------------------------------------- */

/**
 * Parse a fixed-offset zone name into minutes ahead of UTC.
 * @param zone - Configured zone text.
 * @returns Offset minutes, or `undefined` when unrecognized.
 */
function parseZoneOffsetMinutes(zone: string): number | undefined {
  const text = zone.trim().toUpperCase()
  if (text === '' || text === 'UTC' || text === 'Z' || text === 'GMT' || text === 'LOCAL') return 0
  const match = /^([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(text)
  if (match === null) return undefined
  const sign = match[1] === '-' ? -1 : 1
  const hours = Number(match[2])
  const minutes = Number(match[3] ?? '0')
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || hours > 23 || minutes > 59) return undefined
  return sign * (hours * 60 + minutes)
}

/** Whether the day-of-month / day-of-week union rule fires for one calendar day. */
function dayMatches(spec: CronSpec, dayOfMonth: number, dayOfWeek: number): boolean {
  const domRestricted = !spec.fields.dayOfMonth!.all
  const dowRestricted = !spec.fields.dayOfWeek!.all
  const domHit = spec.sets.dayOfMonth!.has(dayOfMonth)
  const dowHit = spec.sets.dayOfWeek!.has(dayOfWeek)
  if (domRestricted && dowRestricted) return domHit || dowHit
  if (domRestricted) return domHit
  if (dowRestricted) return dowHit
  return true
}

/**
 * Compute the next fire instants for a parsed expression.
 * @param spec - Parsed expression.
 * @param fromMs - Reference instant in epoch milliseconds; results are strictly after it.
 * @param count - How many instants to return.
 * @param zoneOffsetMinutes - Offset of the wall clock the fields are read in.
 * @returns Ascending epoch milliseconds and whether the horizon ran out early.
 */
function nextFireTimes(
  spec: CronSpec,
  fromMs: number,
  count: number,
  zoneOffsetMinutes: number,
): { times: number[]; exhausted: boolean } {
  const offset = zoneOffsetMinutes * MINUTE_MS
  const hours = spec.fields.hour!.all ? range(0, 23) : spec.fields.hour!.values
  const minutes = spec.fields.minute!.all ? range(0, 59) : spec.fields.minute!.values
  const months = spec.fields.month!.all ? undefined : spec.sets.month

  const localFrom = Math.floor(fromMs) + offset
  const cursor = Math.floor(localFrom / MINUTE_MS) * MINUTE_MS + MINUTE_MS
  const firstDay = Math.floor(cursor / DAY_MS)
  const times: number[] = []

  for (let day = firstDay; times.length < count && day <= firstDay + MAX_SCAN_DAYS; day++) {
    const dayStart = day * DAY_MS
    const stamp = new Date(dayStart)
    if (months !== undefined && !months.has(stamp.getUTCMonth() + 1)) continue
    if (!dayMatches(spec, stamp.getUTCDate(), stamp.getUTCDay())) continue
    for (const hour of hours) {
      for (const minute of minutes) {
        const localAt = dayStart + hour * HOUR_MS + minute * MINUTE_MS
        if (localAt < cursor) continue
        times.push(localAt - offset)
        if (times.length >= count) break
      }
      if (times.length >= count) break
    }
  }

  return { times, exhausted: times.length < count }
}

/**
 * Build an inclusive integer range.
 * @param from - First value.
 * @param to - Last value.
 * @returns Ascending values.
 */
function range(from: number, to: number): number[] {
  const values: number[] = []
  for (let value = from; value <= to; value++) values.push(value)
  return values
}

/* ---------------------------------------------------------------------------------- */
/* Output projections                                                                  */
/* ---------------------------------------------------------------------------------- */

/** Canonical shape returned by `cron_parse`. */
interface ParseOutput {
  valid: boolean
  source: string
  expression: string
  error: string
  description: string
  minute: FieldSpec
  hour: FieldSpec
  dayOfMonth: FieldSpec
  month: FieldSpec
  dayOfWeek: FieldSpec
}

/** Copy a field spec so no caller can mutate the memo table. */
function copyField(field: FieldSpec): FieldSpec {
  return { raw: field.raw, kind: field.kind, all: field.all, values: field.values.slice(), text: field.text }
}

/**
 * Project a parse failure into the tool contract.
 * @param source - Raw input.
 * @param error - Explanation.
 * @returns An invalid parse output.
 */
function parseFailure(source: string, error: string): ParseOutput {
  const fields = invalidFields()
  return {
    valid: false,
    source,
    expression: '',
    error,
    description: '',
    minute: fields.minute!,
    hour: fields.hour!,
    dayOfMonth: fields.dayOfMonth!,
    month: fields.month!,
    dayOfWeek: fields.dayOfWeek!,
  }
}

/**
 * Parse one cron expression into per-field value tables.
 * @param source - Raw expression text.
 * @returns Field specs plus either an English description or an error.
 */
function parseExpression(source: string): ParseOutput {
  try {
    const spec = compileCron(source)
    return {
      valid: true,
      source: spec.source,
      expression: spec.expression,
      error: '',
      description: describeSpec(spec),
      minute: copyField(spec.fields.minute!),
      hour: copyField(spec.fields.hour!),
      dayOfMonth: copyField(spec.fields.dayOfMonth!),
      month: copyField(spec.fields.month!),
      dayOfWeek: copyField(spec.fields.dayOfWeek!),
    }
  } catch (error) {
    return parseFailure(source.trim(), error instanceof Error ? error.message : String(error))
  }
}

/** Extract the message from a thrown parse failure. */
function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Render `+HH:MM` for a zone offset in minutes. */
function offsetLabel(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+'
  const absolute = Math.abs(minutes)
  return `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`
}

/* ---------------------------------------------------------------------------------- */
/* Schema fragments                                                                    */
/* ---------------------------------------------------------------------------------- */

const EXPRESSION_DESCRIPTION =
  'Cron expression to inspect: five space-separated fields ' +
  '(minute hour day-of-month month day-of-week) or a macro such as @daily. ' +
  'Supports lists (1,15), ranges (9-17), steps (*/5, 5-20/10, 5/10), `?` as a wildcard, ' +
  'JAN-DEC and SUN-SAT names, and day-of-week 7 as Sunday.'

const FIELD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    raw: { type: 'string', required: true, description: 'Field text as written; empty when the expression is invalid.' },
    kind: {
      type: 'string',
      required: true,
      enum: ['all', 'list', 'range', 'step', 'rangeStep', 'mixed', 'invalid'],
      description: 'How the field was written: wildcard, list, range, step, range plus step, comma list, or unparsed.',
    },
    all: { type: 'boolean', required: true, description: 'True when the field is `*` or `?` and matches every value.' },
    values: {
      type: 'array',
      required: true,
      description: 'Expanded ascending values for the field; empty when `all` is true.',
      items: { type: 'integer' },
    },
    text: { type: 'string', required: true, description: 'Short English fragment describing this field.' },
  },
} as const

const VALID_FLAG = { type: 'boolean', required: true, description: 'Whether the expression parsed successfully.' } as const
const ERROR_TEXT = { type: 'string', required: true, description: 'Why parsing failed; empty when valid.' } as const

/* ---------------------------------------------------------------------------------- */
/* Tool registration                                                                   */
/* ---------------------------------------------------------------------------------- */

/**
 * Register the cron intelligence tools on `ctx.tools`.
 * @param ctx - Registrant context carrying the tool registry.
 * @param config - Deployment's explicit configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const defaultCount = Math.max(1, Math.trunc(config.defaultCount))
  const maxCount = Math.max(1, Math.trunc(config.maxCount))

  ctx.tools.register(defineTool({
    name: 'cron_parse',
    description:
      'Parse a cron expression into the five field tables a scheduler would use. Call ' +
      'it first to confirm an expression means what you think: every field reports its raw ' +
      'text, its shape, and the fully expanded list of matching values, alongside an English ' +
      'description. Invalid expressions return valid:false with an error instead of throwing. ' +
      'Parameter: expression.',
    parameters: {
      expression: { type: 'string', required: true, description: EXPRESSION_DESCRIPTION },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          valid: VALID_FLAG,
          source: { type: 'string', required: true, description: 'The expression exactly as supplied, trimmed.' },
          expression: { type: 'string', required: true, description: 'Normalized five-field text with macros expanded; empty when invalid.' },
          error: ERROR_TEXT,
          description: { type: 'string', required: true, description: 'One-sentence English reading of the schedule; empty when invalid.' },
          minute: { ...FIELD_SCHEMA, required: true, description: 'Minute field spec (0-59).' },
          hour: { ...FIELD_SCHEMA, required: true, description: 'Hour field spec (0-23).' },
          dayOfMonth: { ...FIELD_SCHEMA, required: true, description: 'Day-of-month field spec (1-31).' },
          month: { ...FIELD_SCHEMA, required: true, description: 'Month field spec (1-12, JAN-DEC names).' },
          dayOfWeek: { ...FIELD_SCHEMA, required: true, description: 'Day-of-week field spec (0-7, where 0 and 7 are Sunday).' },
        },
      },
      render: (_args, value) => {
        if (!value.valid) return [{ type: 'text', text: `Invalid cron expression: ${value.error}` }]
        const lines = [
          value.description,
          `expression: ${value.expression}`,
          `minute     (${value.minute.raw}): ${value.minute.text}`,
          `hour       (${value.hour.raw}): ${value.hour.text}`,
          `dayOfMonth (${value.dayOfMonth.raw}): ${value.dayOfMonth.text}`,
          `month      (${value.month.raw}): ${value.month.text}`,
          `dayOfWeek  (${value.dayOfWeek.raw}): ${value.dayOfWeek.text}`,
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    execute(args) {
      return Promise.resolve(parseExpression(args.expression))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cron_describe',
    description:
      'Render a cron expression as plain English, one clause per part of the schedule ' +
      '(time of day, day, month). Use it to explain a schedule to a person without ' +
      'expanding every field value. Parameter: expression.',
    parameters: {
      expression: { type: 'string', required: true, description: EXPRESSION_DESCRIPTION },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          valid: VALID_FLAG,
          source: { type: 'string', required: true, description: 'The expression exactly as supplied, trimmed.' },
          expression: { type: 'string', required: true, description: 'Normalized five-field text; empty when invalid.' },
          error: ERROR_TEXT,
          description: {
            type: 'string',
            required: true,
            description: 'Full English sentence, for example "At 03:00 on Mon, Tue, Wed, Thu and Fri."',
          },
          clauses: {
            type: 'array',
            required: true,
            description: 'Time-of-day, day, and month clauses in order; empty when invalid.',
            items: { type: 'string' },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.valid ? value.description : `Invalid cron expression: ${value.error}`,
      }],
    },
    isConcurrencySafe: () => true,
    execute(args) {
      const source = args.expression.trim()
      try {
        const spec = compileCron(args.expression)
        return Promise.resolve({
          valid: true,
          source,
          expression: spec.expression,
          error: '',
          description: describeSpec(spec),
          clauses: [describeTime(spec), ...describeDayAndMonth(spec)],
        })
      } catch (error) {
        return Promise.resolve({
          valid: false,
          source,
          expression: '',
          error: failureMessage(error),
          description: '',
          clauses: [],
        })
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cron_next',
    description:
      'Compute the next fire timestamps of a cron expression after an explicit reference ' +
      'instant. Pass fromMs as epoch milliseconds taken from your own clock — this tool ' +
      'never reads one — and optionally how many instants you want. Timestamps come back ' +
      'as UTC epoch milliseconds and UTC ISO strings, matched in the configured ' +
      'fixed-offset zone (UTC by default). Parameters: expression, fromMs, n.',
    parameters: {
      expression: { type: 'string', required: true, description: EXPRESSION_DESCRIPTION },
      fromMs: {
        type: 'integer',
        required: true,
        description: 'Reference instant in epoch milliseconds. Results are strictly after it.',
      },
      n: {
        type: 'integer',
        description: `How many fire times to return (default ${defaultCount}, capped at ${maxCount}).`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          valid: VALID_FLAG,
          expression: { type: 'string', required: true, description: 'Normalized five-field text; empty when invalid.' },
          error: ERROR_TEXT,
          description: { type: 'string', required: true, description: 'English reading of the expression; empty when invalid.' },
          zone: { type: 'string', required: true, description: 'Configured zone the schedule was matched in.' },
          zoneOffsetMinutes: { type: 'integer', required: true, description: 'Minutes ahead of UTC that the cron fields were read in.' },
          fromMs: { type: 'integer', required: true, description: 'Reference instant echoed back.' },
          requested: { type: 'integer', required: true, description: 'Number of fire times the caller asked for.' },
          count: { type: 'integer', required: true, description: 'Number of fire times actually returned.' },
          timestampsMs: {
            type: 'array',
            required: true,
            description: 'Ascending fire instants in epoch milliseconds (UTC).',
            items: { type: 'integer' },
          },
          timestampsIso: {
            type: 'array',
            required: true,
            description: 'The same instants as UTC ISO-8601 strings, aligned with timestampsMs.',
            items: { type: 'string' },
          },
          note: { type: 'string', required: true, description: 'Advisory about clamping, the zone, or the scan horizon; empty when none applies.' },
        },
      },
      render: (_args, value) => {
        if (!value.valid) return [{ type: 'text', text: `Invalid cron expression: ${value.error}` }]
        const lines = [`${value.description} (zone ${value.zone}, ${offsetLabel(value.zoneOffsetMinutes)})`]
        for (let index = 0; index < value.timestampsIso.length; index++) {
          lines.push(`${index + 1}. ${value.timestampsIso[index]} (${value.timestampsMs[index]})`)
        }
        if (value.timestampsIso.length === 0) lines.push('(no fire time found)')
        if (value.note.length > 0) lines.push(`note: ${value.note}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    execute(args) {
      const requested = args.n ?? defaultCount
      const count = Math.min(Math.max(1, Math.trunc(requested)), maxCount)
      const notes: string[] = []
      if (Math.trunc(requested) > count) notes.push(`n=${requested} clamped to ${count}`)

      const parsedZone = parseZoneOffsetMinutes(config.defaultZone)
      let zoneOffsetMinutes = 0
      if (parsedZone === undefined) {
        notes.push(`unrecognized defaultZone "${config.defaultZone}"; matched in UTC`)
      } else {
        zoneOffsetMinutes = parsedZone
      }

      let spec: CronSpec
      try {
        spec = compileCron(args.expression)
      } catch (error) {
        return Promise.resolve({
          valid: false,
          expression: '',
          error: failureMessage(error),
          description: '',
          zone: config.defaultZone,
          zoneOffsetMinutes,
          fromMs: args.fromMs,
          requested,
          count: 0,
          timestampsMs: [],
          timestampsIso: [],
          note: notes.join('; '),
        })
      }

      const { times, exhausted } = nextFireTimes(spec, args.fromMs, count, zoneOffsetMinutes)
      if (exhausted) {
        notes.push(`no further match within the ${MAX_SCAN_DAYS}-day horizon (impossible date such as 30 February?)`)
      }

      return Promise.resolve({
        valid: true,
        expression: spec.expression,
        error: '',
        description: describeSpec(spec),
        zone: config.defaultZone,
        zoneOffsetMinutes,
        fromMs: args.fromMs,
        requested,
        count: times.length,
        timestampsMs: times,
        timestampsIso: times.map(time => new Date(time).toISOString()),
        note: notes.join('; '),
      })
    },
  }))
}
