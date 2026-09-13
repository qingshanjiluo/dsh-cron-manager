import { describe, expect, it } from 'vitest'
import { apply, Config, inject, name } from '../src/index.ts'

interface FieldSpec {
  raw: string
  kind: string
  all: boolean
  values: number[]
  text: string
}

interface ParseResult {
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

interface DescribeResult {
  valid: boolean
  expression: string
  error: string
  description: string
  clauses: string[]
}

interface NextResult {
  valid: boolean
  expression: string
  error: string
  description: string
  zone: string
  zoneOffsetMinutes: number
  fromMs: number
  requested: number
  count: number
  timestampsMs: number[]
  timestampsIso: string[]
  note: string
}

interface TestConfig {
  defaultZone: string
  defaultCount: number
  maxCount: number
}

interface RegisteredTool {
  name: string
  isConcurrencySafe?(args: never): boolean
  output: { render(args: never, value: never): Array<{ type: string; text?: string }> }
  execute(args: never, exec: never): Promise<unknown>
}

const DEFAULT_CONFIG: TestConfig = { defaultZone: 'UTC', defaultCount: 5, maxCount: 50 }

/** Mount the plugin against a stub registry and hand back what it registered. */
function mountPlugin(config: TestConfig = DEFAULT_CONFIG): RegisteredTool[] {
  const registered: RegisteredTool[] = []
  const ctx = { tools: { register: (def: RegisteredTool) => registered.push(def) } }
  // The plugin only touches ctx.tools, so this partial stub is the real surface.
  apply(ctx as never, config as never)
  return registered
}

function tool(index: number): RegisteredTool {
  return mountPlugin()[index]!
}

const PARSE = 0
const DESCRIBE = 1
const NEXT = 2

function utc(...parts: [number, number, number, number, number]): number {
  return Date.UTC(parts[0]!, parts[1]!, parts[2]!, parts[3]!, parts[4]!)
}

describe('dsh-cron-manager plugin contract', () => {
  it('exports the loader plugin face', () => {
    expect(name).toBe('dsh-cron-manager')
    expect(inject).toEqual(['tools'])
    expect(typeof apply).toBe('function')
    expect(Config).toBeInstanceOf(Object)
  })

  it('registers exactly the three documented tools', () => {
    const registered = mountPlugin()
    expect(registered.map(def => def.name).sort()).toEqual(['cron_describe', 'cron_next', 'cron_parse'])
  })

  it('declares every tool concurrency-safe', () => {
    const registered = mountPlugin()
    const sampleArgs = [
      { expression: '*/15 9-17 * * 1-5' },
      { expression: '*/15 9-17 * * 1-5' },
      { expression: '*/15 9-17 * * 1-5', fromMs: utc(2024, 0, 1, 0, 0) },
    ] as const
    registered.forEach((def, index) => {
      expect(def.isConcurrencySafe?.(sampleArgs[index] as never)).toBe(true)
    })
  })
})

describe('cron_parse', () => {
  it('expands lists, ranges, and steps into per-field value tables', async () => {
    const result = await tool(PARSE).execute({ expression: '*/15 9-17 * * 1-5' } as never, {} as never) as ParseResult
    expect(result.valid).toBe(true)
    expect(result.error).toBe('')
    expect(result.expression).toBe('*/15 9-17 * * 1-5')
    expect(result.minute.kind).toBe('step')
    expect(result.minute.values).toEqual([0, 15, 30, 45])
    expect(result.hour.values).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17])
    expect(result.dayOfMonth.all).toBe(true)
    expect(result.dayOfMonth.values).toEqual([])
    expect(result.month.all).toBe(true)
    expect(result.dayOfWeek.values).toEqual([1, 2, 3, 4, 5])
    expect(result.minute.text).toBe('every 15 minutes')
    expect(result.dayOfWeek.text).toBe('on Mon, Tue, Wed, Thu and Fri')
    expect(result.description).toContain('Every 15 minutes of hours 09, 10')
  })

  it('expands @macros and normalizes day-of-week 7 to Sunday', async () => {
    const daily = await tool(PARSE).execute({ expression: ' @daily ' } as never, {} as never) as ParseResult
    expect(daily.valid).toBe(true)
    expect(daily.expression).toBe('0 0 * * *')
    expect(daily.source).toBe('@daily')
    expect(daily.hour.values).toEqual([0])
    expect(daily.description).toBe('At 00:00.')

    const sunday = await tool(PARSE).execute({ expression: '0 0 * * 7' } as never, {} as never) as ParseResult
    expect(sunday.dayOfWeek.values).toEqual([0])
    expect(sunday.dayOfWeek.text).toBe('on Sun')
  })

  it('accepts month names and the ? wildcard', async () => {
    const result = await tool(PARSE).execute({ expression: '0 0 ? FEB,jul 1' } as never, {} as never) as ParseResult
    expect(result.valid).toBe(true)
    expect(result.dayOfMonth.kind).toBe('all')
    expect(result.month.values).toEqual([2, 7])
    expect(result.month.text).toBe('in February and July')
    expect(result.dayOfWeek.values).toEqual([1])
  })

  it('resolves month names without confusing JUL with last-day syntax', async () => {
    const result = await tool(PARSE).execute({ expression: '0 0 1 JUL,DEC *' } as never, {} as never) as ParseResult
    expect(result.valid).toBe(true)
    expect(result.month.values).toEqual([7, 12])
    expect(result.month.text).toBe('in July and December')
    expect(result.description).toBe('At 00:00 on day 1 of the month in July and December.')
  })

  it('names the unsupported day syntax and unknown weekday names separately', async () => {
    const lastDay = await tool(PARSE).execute({ expression: '0 0 L * *' } as never, {} as never) as ParseResult
    expect(lastDay.error).toContain('day-syntax tokens (L, W, #) that are not supported')

    const nth = await tool(PARSE).execute({ expression: '0 0 * * 5#3' } as never, {} as never) as ParseResult
    expect(nth.error).toContain('day-syntax tokens')

    const wrongField = await tool(PARSE).execute({ expression: '0 0 * * JUL' } as never, {} as never) as ParseResult
    expect(wrongField.error).toContain('is not a number or a known name')

    const badStep = await tool(PARSE).execute({ expression: '0 0 */0 * *' } as never, {} as never) as ParseResult
    expect(badStep.error).toContain('step must be 1 or greater')
  })

  it('rejects out-of-range values, wrong field counts, and unknown macros', async () => {
    const outOfRange = await tool(PARSE).execute({ expression: '0 0 32 * *' } as never, {} as never) as ParseResult
    expect(outOfRange.valid).toBe(false)
    expect(outOfRange.error).toContain('out of range 1-31')
    expect(outOfRange.minute.kind).toBe('invalid')
    expect(outOfRange.description).toBe('')

    const tooFew = await tool(PARSE).execute({ expression: '* * * *' } as never, {} as never) as ParseResult
    expect(tooFew.error).toContain('got 4')

    const seconds = await tool(PARSE).execute({ expression: '0 0 0 1 1 *' } as never, {} as never) as ParseResult
    expect(seconds.error).toContain('leading seconds field is not supported')

    const macro = await tool(PARSE).execute({ expression: '@reboot' } as never, {} as never) as ParseResult
    expect(macro.error).toContain('@reboot is not a time-based schedule')

    const backwards = await tool(PARSE).execute({ expression: '0 0 * * 5-1' } as never, {} as never) as ParseResult
    expect(backwards.error).toContain('ends before it starts')
  })

  it('renders a text block for both a valid and an invalid parse', async () => {
    const definition = tool(PARSE)
    const value = await definition.execute({ expression: '30 4 1,15 * *' } as never, {} as never) as ParseResult
    const rendered = definition.output.render({} as never, value as never)
    expect(rendered[0]!.type).toBe('text')
    expect(rendered[0]!.text).toContain('At 04:30 on days 1 and 15 of the month')

    const failure = await definition.execute({ expression: 'nope' } as never, {} as never) as ParseResult
    expect(definition.output.render({} as never, failure as never)[0]!.text)
      .toBe('Invalid cron expression: expected 5 space-separated fields: minute hour day-of-month month day-of-week, got 1')
  })
})

describe('cron_describe', () => {
  it('phrases clock times, weekday sets, and month sets', async () => {
    const weekday = await tool(DESCRIBE).execute({ expression: '0 9 * * 1-5' } as never, {} as never) as DescribeResult
    expect(weekday.valid).toBe(true)
    expect(weekday.description).toBe('At 09:00 on Mon, Tue, Wed, Thu and Fri.')
    expect(weekday.clauses).toEqual(['at 09:00', 'on Mon, Tue, Wed, Thu and Fri'])

    const jan = await tool(DESCRIBE).execute({ expression: '0 0 1 1 *' } as never, {} as never) as DescribeResult
    expect(jan.description).toBe('At 00:00 on day 1 of the month in January.')
    expect(jan.clauses.length).toBe(3)
  })

  it('states the day-of-month OR day-of-week union rule', async () => {
    const result = await tool(DESCRIBE).execute({ expression: '0 2 13 * 5' } as never, {} as never) as DescribeResult
    expect(result.valid).toBe(true)
    expect(result.description).toContain('on day 13 of the month or on Fri (either match fires)')
  })

  it('describes wildcards and steps without inventing values', async () => {
    const everyMinute = await tool(DESCRIBE).execute({ expression: '* * * * *' } as never, {} as never) as DescribeResult
    expect(everyMinute.description).toBe('Every minute.')

    const stepped = await tool(DESCRIBE).execute({ expression: '*/5 */2 * * *' } as never, {} as never) as DescribeResult
    expect(stepped.description).toBe('Every 5 minutes of every 2 hours.')
  })

  it('reports an error instead of throwing on bad input', async () => {
    const result = await tool(DESCRIBE).execute({ expression: '   ' } as never, {} as never) as DescribeResult
    expect(result.valid).toBe(false)
    expect(result.error).toBe('expression is empty')
    expect(result.clauses).toEqual([])
    expect(result.description).toBe('')
  })
})

describe('cron_next', () => {
  it('returns daily fire times strictly after the reference instant', async () => {
    const from = utc(2024, 0, 1, 0, 0)
    const result = await tool(NEXT).execute({ expression: '0 0 * * *', fromMs: from, n: 3 } as never, {} as never) as NextResult
    expect(result.valid).toBe(true)
    expect(result.requested).toBe(3)
    expect(result.count).toBe(3)
    expect(result.timestampsMs).toEqual([utc(2024, 0, 2, 0, 0), utc(2024, 0, 3, 0, 0), utc(2024, 0, 4, 0, 0)])
    expect(result.timestampsIso[0]).toBe('2024-01-02T00:00:00.000Z')
    expect(result.note).toBe('')
  })

  it('walks minute steps across the hour boundary', async () => {
    const from = utc(2024, 5, 15, 10, 5)
    const result = await tool(NEXT).execute({ expression: '*/20 * * * *', fromMs: from } as never, {} as never) as NextResult
    expect(result.count).toBe(DEFAULT_CONFIG.defaultCount)
    expect(result.timestampsMs.slice(0, 3)).toEqual([
      utc(2024, 5, 15, 10, 20),
      utc(2024, 5, 15, 10, 40),
      utc(2024, 5, 15, 11, 0),
    ])
  })

  it('honours month and day restrictions, including leap day', async () => {
    const from = utc(2024, 0, 1, 0, 0)
    const leap = await tool(NEXT).execute({ expression: '0 0 29 2 *', fromMs: from, n: 1 } as never, {} as never) as NextResult
    expect(leap.timestampsMs).toEqual([utc(2024, 1, 29, 0, 0)])

    // 2024-02-26 is a Monday, so the next two Mondays are 4 and 11 March.
    const winter = await tool(NEXT).execute({ expression: '0 0 * * 1', fromMs: utc(2024, 1, 26, 0, 0), n: 2 } as never, {} as never) as NextResult
    expect(winter.timestampsMs).toEqual([utc(2024, 2, 4, 0, 0), utc(2024, 2, 11, 0, 0)])
  })

  it('applies the OR rule when both day fields are restricted', async () => {
    const result = await tool(NEXT).execute({
      expression: '0 0 13 * 5',
      fromMs: utc(2024, 8, 1, 0, 0),
      n: 3,
    } as never, {} as never) as NextResult
    expect(result.timestampsMs).toEqual([utc(2024, 8, 6, 0, 0), utc(2024, 8, 13, 0, 0), utc(2024, 8, 20, 0, 0)])
  })

  it('matches the wall clock in the configured fixed-offset zone', async () => {
    const config: TestConfig = { defaultZone: '+08:00', defaultCount: 5, maxCount: 50 }
    const registered: RegisteredTool[] = []
    apply({ tools: { register: (def: RegisteredTool) => registered.push(def) } } as never, config as never)
    const result = await registered[NEXT]!.execute({ expression: '0 3 * * *', fromMs: utc(2024, 0, 1, 0, 0), n: 1 } as never, {} as never) as NextResult
    expect(result.zone).toBe('+08:00')
    expect(result.zoneOffsetMinutes).toBe(480)
    // 03:00 in UTC+08:00 is 19:00 UTC on the previous day.
    expect(result.timestampsMs).toEqual([utc(2024, 0, 1, 19, 0)])
    expect(result.timestampsIso[0]).toBe('2024-01-01T19:00:00.000Z')
  })

  it('flags an unrecognized zone and falls back to UTC', async () => {
    const config: TestConfig = { defaultZone: 'Mars/Prime', defaultCount: 5, maxCount: 50 }
    const registered: RegisteredTool[] = []
    apply({ tools: { register: (def: RegisteredTool) => registered.push(def) } } as never, config as never)
    const result = await registered[NEXT]!.execute({ expression: '0 3 * * *', fromMs: utc(2024, 0, 1, 0, 0), n: 1 } as never, {} as never) as NextResult
    expect(result.zoneOffsetMinutes).toBe(0)
    expect(result.timestampsMs).toEqual([utc(2024, 0, 1, 3, 0)])
    expect(result.note).toContain('unrecognized defaultZone')
  })

  it('clamps n to the configured maximum', async () => {
    const config: TestConfig = { defaultZone: 'UTC', defaultCount: 5, maxCount: 3 }
    const registered: RegisteredTool[] = []
    apply({ tools: { register: (def: RegisteredTool) => registered.push(def) } } as never, config as never)
    const result = await registered[NEXT]!.execute({ expression: '@hourly', fromMs: utc(2024, 0, 1, 0, 0), n: 999 } as never, {} as never) as NextResult
    expect(result.count).toBe(3)
    expect(result.timestampsMs).toEqual([utc(2024, 0, 1, 1, 0), utc(2024, 0, 1, 2, 0), utc(2024, 0, 1, 3, 0)])
    expect(result.note).toContain('n=999 clamped to 3')
  })

  it('returns no fire times for impossible dates and for invalid expressions', async () => {
    const impossible = await tool(NEXT).execute({ expression: '0 0 30 2 *', fromMs: utc(2024, 0, 1, 0, 0), n: 2 } as never, {} as never) as NextResult
    expect(impossible.valid).toBe(true)
    expect(impossible.count).toBe(0)
    expect(impossible.timestampsMs).toEqual([])
    expect(impossible.note).toContain('day horizon')

    const invalid = await tool(NEXT).execute({ expression: 'bogus here now', fromMs: utc(2024, 0, 1, 0, 0) } as never, {} as never) as NextResult
    expect(invalid.valid).toBe(false)
    expect(invalid.count).toBe(0)
    expect(invalid.error).toContain('expected 5 space-separated fields')
    expect(invalid.timestampsIso).toEqual([])

    const rendered = tool(NEXT).output.render({} as never, invalid as never)
    expect(rendered[0]!.text).toContain('Invalid cron expression')
  })
})
