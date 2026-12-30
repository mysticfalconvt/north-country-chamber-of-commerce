import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The client is created when translate.ts loads, so the mock has to be in
// place first and each test re-imports the module after setting env vars.
const { create, captureMessage } = vi.hoisted(() => ({
  create: vi.fn(),
  captureMessage: vi.fn(),
}))

vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create } }
  },
}))

vi.mock('@sentry/nextjs', () => ({ captureMessage }))

const reply = (content: string) => ({ choices: [{ message: { content } }] })

async function load(env: Record<string, string | undefined> = {}) {
  vi.resetModules()
  for (const key of ['TRANSLATION_TIMEOUT_MS', 'TRANSLATION_CONCURRENCY']) {
    delete process.env[key]
  }
  Object.assign(process.env, env)
  return import('@/utilities/translate')
}

beforeEach(() => {
  create.mockReset()
  captureMessage.mockReset()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('translateToFrench', () => {
  it('returns the translation and reports nothing', async () => {
    const { translateToFrench } = await load()
    create.mockResolvedValue(reply('Bonjour'))
    await expect(translateToFrench('Hello')).resolves.toBe('Bonjour')
    expect(captureMessage).not.toHaveBeenCalled()
  })

  it('defaults to a 120 s timeout instead of 10 s', async () => {
    vi.useFakeTimers()
    const { translateToFrench } = await load()
    let signal: AbortSignal | undefined
    create.mockImplementation((_body: unknown, opts: { signal: AbortSignal }) => {
      signal = opts.signal
      return new Promise((resolve) => setTimeout(() => resolve(reply('Lent')), 60_000))
    })
    const result = translateToFrench('Slow')
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(result).resolves.toBe('Lent')
    expect(signal?.aborted).toBe(false)
  })

  it('throws on timeout instead of returning English, and reports it', async () => {
    const { translateToFrench, TranslationFailedError } = await load({
      TRANSLATION_TIMEOUT_MS: '20',
    })
    create.mockImplementation(
      (_body: unknown, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            const error = new Error('Request was aborted.')
            error.name = 'APIUserAbortError'
            reject(error)
          })
        }),
    )
    const error = await translateToFrench('Hello there').catch((e) => e)
    expect(error).toBeInstanceOf(TranslationFailedError)
    expect(error.reason).toBe('timeout-20ms')
    expect(captureMessage).toHaveBeenCalledWith(
      'Translation failed; French not saved',
      expect.objectContaining({ level: 'warning', tags: { translation_failure: 'timeout-20ms' } }),
    )
  })

  it('throws on errors and empty replies', async () => {
    const { translateToFrench, TranslationFailedError } = await load()
    create.mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
    await expect(translateToFrench('One')).rejects.toBeInstanceOf(TranslationFailedError)
    create.mockResolvedValueOnce(reply('   '))
    await expect(translateToFrench('Two')).rejects.toBeInstanceOf(TranslationFailedError)
    expect(captureMessage.mock.calls.map((c) => c[1].tags.translation_failure)).toEqual([
      'error',
      'empty-response',
    ])
  })

  it('a reply equal to the input (a proper noun) is not a failure', async () => {
    const { translateToFrench } = await load()
    create.mockResolvedValue(reply('Newport'))
    await expect(translateToFrench('Newport')).resolves.toBe('Newport')
    expect(captureMessage).not.toHaveBeenCalled()
  })

  it('keeps the spaces at the edges, so formatted words stay apart', async () => {
    const { translateToFrench } = await load()
    create.mockImplementation(async (body: { messages: { content: string }[] }) => {
      // The model only ever sees the trimmed text.
      expect(body.messages[1]!.content).toBe('Visit')
      return reply('Visitez')
    })
    await expect(translateToFrench('Visit ')).resolves.toBe('Visitez ')
    await expect(translateToFrench('  Visit\n')).resolves.toBe('  Visitez\n')
  })

  it('does not send text without letters to the model', async () => {
    const { translateToFrench } = await load()
    for (const text of ['2026', ' • ', '–', '(802) 555-0100', '']) {
      await expect(translateToFrench(text)).resolves.toBe(text)
    }
    expect(create).not.toHaveBeenCalled()
  })

  it('strips thinking a reasoning model put in the reply', async () => {
    const { translateToFrench } = await load()
    create.mockResolvedValue(reply('<think>The user wants French.</think>\nBonjour'))
    await expect(translateToFrench('Hello')).resolves.toBe('Bonjour')
  })
})

describe('structured content', () => {
  const lexical = (texts: string[]) => ({
    root: {
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: texts.map((text) => ({ type: 'text', text, format: 0 })),
        },
      ],
    },
  })

  it('translates every Lexical text node and leaves the original untouched', async () => {
    const { translateLexicalJSON } = await load()
    create.mockImplementation(async (body: { messages: { content: string }[] }) =>
      reply(`FR(${body.messages[1]!.content})`),
    )
    const input = lexical(['Visit ', 'Newport', ' today.'])
    const out: any = await translateLexicalJSON(input)
    expect(out.root.children[0].children.map((n: any) => n.text)).toEqual([
      'FR(Visit) ',
      'FR(Newport)',
      ' FR(today.)',
    ])
    expect(input.root.children[0]!.children[0]!.text).toBe('Visit ')
  })

  it('a Lexical document with one failed node throws instead of coming back half English', async () => {
    const { translateLexicalJSON, TranslationFailedError } = await load()
    create
      .mockResolvedValueOnce(reply('Un'))
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(reply('Trois'))
    await expect(translateLexicalJSON(lexical(['One', 'Two', 'Three']))).rejects.toBeInstanceOf(
      TranslationFailedError,
    )
  })

  it('rich text with one failed chunk throws too', async () => {
    const { translateRichText, TranslationFailedError } = await load()
    create.mockResolvedValueOnce(reply('Un')).mockRejectedValueOnce(new Error('boom'))
    await expect(translateRichText('One\n\nTwo')).rejects.toBeInstanceOf(TranslationFailedError)
  })
})

describe('concurrency', () => {
  it('keeps at most TRANSLATION_CONCURRENCY requests in flight, default 2', async () => {
    const { translateRichText } = await load()
    let inFlight = 0
    let maxInFlight = 0
    create.mockImplementation(async (body: { messages: { content: string }[] }) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight--
      return reply(`FR:${body.messages[1]!.content}`)
    })
    const text = Array.from({ length: 8 }, (_, i) => `Paragraph ${i}`).join('\n\n')
    const out = await translateRichText(text)
    expect(maxInFlight).toBe(2)
    expect(create).toHaveBeenCalledTimes(8)
    expect(out).toBe(Array.from({ length: 8 }, (_, i) => `FR:Paragraph ${i}`).join('\n\n'))
  })

  it('honours TRANSLATION_CONCURRENCY and frees slots after failures', async () => {
    const { translateToFrench } = await load({ TRANSLATION_CONCURRENCY: '3' })
    let inFlight = 0
    let maxInFlight = 0
    let calls = 0
    create.mockImplementation(async () => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight--
      if (++calls % 2 === 0) throw new Error('boom')
      return reply('ok')
    })
    await Promise.allSettled(Array.from({ length: 9 }, (_, i) => translateToFrench(`t${i}`)))
    expect(maxInFlight).toBe(3)
    expect(create).toHaveBeenCalledTimes(9)
  })

  it('the timeout starts when the request is sent, not while it waits for a slot', async () => {
    const { translateToFrench } = await load({
      TRANSLATION_TIMEOUT_MS: '40',
      TRANSLATION_CONCURRENCY: '1',
    })
    create.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
      return reply('ok')
    })
    // Three queued requests take ~75 ms in total, longer than the 40 ms
    // timeout, but each one only runs for 25 ms once it is sent.
    const results = await Promise.all([
      translateToFrench('a'),
      translateToFrench('b'),
      translateToFrench('c'),
    ])
    expect(results).toEqual(['ok', 'ok', 'ok'])
    expect(captureMessage).not.toHaveBeenCalled()
  })
})
