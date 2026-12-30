import * as Sentry from '@sentry/nextjs'
import OpenAI from 'openai'

// Initialize OpenAI client with self-hosted LLM endpoint
const client = new OpenAI({
  baseURL: process.env.TRANSLATION_API_URL || 'http://localhost:11434/v1',
  apiKey: process.env.TRANSLATION_API_KEY || 'not-needed',
})

const model = process.env.TRANSLATION_MODEL || 'qwen3:8b'

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

// Per request, counted from when the request is actually sent (not while it
// waits for a slot below). The old 10 s limit was sized for a fast model with
// nothing else running; on the shared LLM box a long paragraph, or a request
// queued behind another app's, regularly took longer. A timed-out chunk falls
// back to English, and that English gets saved as the "French" text.
const TRANSLATION_TIMEOUT_MS = positiveInt(process.env.TRANSLATION_TIMEOUT_MS, 120_000)

// How many translation requests may be in flight at once, across the whole
// process. Rich text used to send every paragraph at once (Promise.all), so a
// long page sent dozens of requests to a server that handles two at a time;
// the rest queued on the server and ran into the timeout there. Match this to
// the model's parallel slots on the LLM server.
const TRANSLATION_CONCURRENCY = positiveInt(process.env.TRANSLATION_CONCURRENCY, 2)

// The availability check should answer quickly or not at all.
const HEALTH_CHECK_TIMEOUT_MS = 30_000

let activeTranslations = 0
const waitingForSlot: Array<() => void> = []

async function acquireTranslationSlot(): Promise<void> {
  if (activeTranslations < TRANSLATION_CONCURRENCY) {
    activeTranslations++
    return
  }
  // The slot is handed over directly on release, so the count never
  // overshoots the limit while a waiter is waking up.
  await new Promise<void>((resolve) => waitingForSlot.push(resolve))
}

function releaseTranslationSlot(): void {
  const next = waitingForSlot.shift()
  if (next) {
    next()
  } else {
    activeTranslations--
  }
}

/**
 * Thrown when a piece of text could not be translated (timeout, error, or an
 * empty reply).
 *
 * This used to return the English instead, and the hooks then saved that
 * English into the French field. Because the hooks only translate fields whose
 * French is empty, the English stayed there for good, with nothing to show
 * anyone it had happened. Every hook catches errors and lets the save go
 * through, so throwing leaves the French field empty instead: visitors still
 * see the English (localization fallback is on), and the next publish
 * retries.
 */
export class TranslationFailedError extends Error {
  constructor(
    readonly reason: string,
    readonly text: string,
    options?: { cause?: unknown },
  ) {
    super(`Translation failed (${reason}) for: ${text.substring(0, 80)}`, options)
    this.name = 'TranslationFailedError'
  }
}

/** Reported to Bugsink so a failing translation server is noticed. */
function reportFailure(reason: string, text: string, error?: unknown): void {
  console.error(
    `[translateToFrench] FAILED (${reason}) for ${text.length} chars:`,
    text.substring(0, 80),
  )
  Sentry.captureMessage('Translation failed; French not saved', {
    level: 'warning',
    tags: { translation_failure: reason },
    extra: {
      reason,
      model,
      timeoutMs: TRANSLATION_TIMEOUT_MS,
      chars: text.length,
      preview: text.substring(0, 80),
      error:
        error instanceof Error ? error.message : error === undefined ? undefined : String(error),
    },
  })
}

// Text with no letters at all ("2026", "•", " – ") has nothing to translate,
// and sending it to a model invites it to add something.
const HAS_LETTER = /\p{L}/u

/**
 * Translate text from English to Canadian French.
 * @param text - The English text to translate
 * @returns Translated French text
 * @throws TranslationFailedError when the text could not be translated
 */
export async function translateToFrench(text: string): Promise<string> {
  if (!text || text.trim() === '' || !HAS_LETTER.test(text)) {
    return text
  }

  // Lexical splits formatted text into separate nodes ("Visit " + bold
  // "Newport"), and the spaces at their edges are what keeps the words apart.
  // The model's reply is trimmed, so they are put back afterwards; without this
  // the French came out as "VisitezNewport".
  const leading = text.match(/^\s*/)![0]
  const trailing = text.match(/\s*$/)![0]
  const core = text.trim()

  await acquireTranslationSlot()
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), TRANSLATION_TIMEOUT_MS)

  let response
  try {
    response = await client.chat.completions.create(
      {
        model,
        messages: [
          {
            role: 'system',
            content: `You are a professional translator. Translate the following text from English to Canadian French.
Keep proper nouns unchanged (business names, "Newport", "Northeast Kingdom", "Vermont", person names, organization names).
Preserve any HTML tags, markdown formatting, or special characters exactly as they appear.
Return ONLY the translated text, no explanations or additional commentary.`,
          },
          { role: 'user', content: core },
        ],
        temperature: 0.3,
      },
      { signal: controller.signal },
    )
  } catch (error: unknown) {
    // The OpenAI client reports an aborted request as APIUserAbortError.
    const aborted =
      controller.signal.aborted ||
      (error instanceof Error &&
        (error.name === 'AbortError' || error.name === 'APIUserAbortError'))
    const reason = aborted ? `timeout-${TRANSLATION_TIMEOUT_MS}ms` : 'error'
    reportFailure(reason, text, error)
    throw new TranslationFailedError(reason, text, { cause: error })
  } finally {
    clearTimeout(timeoutId)
    releaseTranslationSlot()
  }

  // A reasoning model may put its thinking in the content.
  const content = (response.choices[0]?.message?.content ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()
  if (!content) {
    reportFailure('empty-response', text)
    throw new TranslationFailedError('empty-response', text)
  }

  // The same text back is normal for a proper noun ("Newport"); worth a note
  // in the log, not a failure.
  if (content === core && core.split(/\s+/).length > 3) {
    console.warn(
      '[translateToFrench] Translation returned the input unchanged:',
      core.substring(0, 80),
    )
  }

  return leading + content + trailing
}

/**
 * Translate rich text content by splitting into chunks
 * This helps with more reliable translation of large content blocks
 * @param content - The English content to translate
 * @returns Translated French content
 * @throws TranslationFailedError if any chunk could not be translated, so a
 *   half-English result is never saved
 */
export async function translateRichText(content: string): Promise<string> {
  if (!content || content.trim() === '') {
    return content
  }

  // Split on paragraph breaks and headings to maintain structure. Chunks are
  // sent together; the concurrency limit decides how many run at once.
  const chunks = content.split(/(\n\n|\n(?=#{1,6}\s))/)
  const translated = await Promise.all(chunks.map((chunk) => translateToFrench(chunk)))
  return translated.join('')
}

/**
 * Translate a Lexical editor JSON structure
 * Traverses the JSON and translates text nodes while preserving structure
 * @param lexicalJSON - The Lexical editor JSON structure
 * @returns Translated Lexical JSON structure
 * @throws TranslationFailedError if any text node could not be translated
 */
export async function translateLexicalJSON(
  lexicalJSON: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!lexicalJSON || typeof lexicalJSON !== 'object') {
    return lexicalJSON
  }

  // Deep clone to avoid mutating original
  const translated = JSON.parse(JSON.stringify(lexicalJSON))

  // Collect every text node first, then translate them together. They used to
  // be translated strictly one after another; the concurrency limit now
  // decides how many run at once.
  const textNodes: Array<{ text: string }> = []
  function collect(node: any): void {
    if (!node || typeof node !== 'object') return
    if (node.type === 'text' && typeof node.text === 'string') {
      textNodes.push(node)
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) collect(child)
    }
    // Handle other nested structures
    if (node.fields) collect(node.fields)
  }
  // Start at the root node, not the outer wrapper
  collect(translated.root ?? translated)

  const started = Date.now()
  await Promise.all(
    textNodes.map(async (node) => {
      node.text = await translateToFrench(node.text)
    }),
  )
  console.log(
    `[translateLexicalJSON] Translated ${textNodes.length} text nodes in ${Date.now() - started} ms`,
  )
  return translated
}

/**
 * Recursively translate all text content in a data structure
 * This handles any nested structure including Lexical JSON, strings, arrays, and objects
 * @param data - Any data structure to translate
 * @returns Translated data structure
 */
export async function translateDataStructure(data: any): Promise<any> {
  if (!data) return data

  // Handle strings - translate them
  if (typeof data === 'string') {
    return translateToFrench(data)
  }

  // Handle arrays - translate each element
  if (Array.isArray(data)) {
    return Promise.all(data.map((item) => translateDataStructure(item)))
  }

  // Handle objects
  if (typeof data === 'object') {
    // Check if this is a Lexical text node - translate the text field
    if (data.type === 'text' && typeof data.text === 'string') {
      return {
        ...data,
        text: await translateToFrench(data.text),
      }
    }

    // For other objects, recursively translate all properties
    const translated: any = {}
    for (const [key, value] of Object.entries(data)) {
      // Skip certain fields that should never be translated
      if (
        key === 'id' ||
        key === 'blockType' ||
        key === 'type' ||
        key === 'format' ||
        key === 'indent' ||
        key === 'version' ||
        key === 'mode' ||
        key === 'style' ||
        key === 'relationTo' ||
        key === 'value'
      ) {
        translated[key] = value
      } else {
        translated[key] = await translateDataStructure(value)
      }
    }
    return translated
  }

  // For primitives (numbers, booleans, etc), return as-is
  return data
}

/**
 * Check if translation service is available
 * @returns true if translation service is reachable
 */
export async function isTranslationAvailable(): Promise<boolean> {
  // If no API URL is configured, service is not available
  if (!process.env.TRANSLATION_API_URL) {
    console.error('TRANSLATION_API_URL is not configured')
    return false
  }

  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT_MS)

  try {
    console.log('Checking translation service at:', process.env.TRANSLATION_API_URL)
    console.log('Using model:', model)

    const response = await client.chat.completions.create(
      {
        model,
        messages: [{ role: 'user', content: 'Hello' }],
        max_tokens: 10,
        temperature: 0,
      },
      { signal: controller.signal },
    )
    clearTimeout(timeoutId)

    console.log('Translation service response:', JSON.stringify(response, null, 2))

    // Check if we have a valid response structure
    const hasChoices = response && response.choices && response.choices.length > 0
    const hasMessage = hasChoices && response.choices[0].message
    const hasContent = hasMessage && response.choices[0].message.content

    console.log('Response validation:', { hasChoices, hasMessage, hasContent })

    if (hasContent) {
      console.log('Translation service is available')
      return true
    }

    // If we got a response but no content, it might still be working
    // Some models/APIs return empty content for certain requests
    if (hasChoices) {
      console.log('Translation service responded but with no content - considering it available')
      return true
    }

    console.log('Translation service check failed: Invalid response structure')
    return false
  } catch (error) {
    clearTimeout(timeoutId)
    if (error instanceof Error && error.name === 'AbortError') {
      console.warn('[isTranslationAvailable] Check timed out after', HEALTH_CHECK_TIMEOUT_MS, 'ms')
    } else {
      console.error('Translation service check failed with error:', error)
      if (error instanceof Error) {
        console.error('Error message:', error.message)
        console.error('Error stack:', error.stack)
      }
    }
    return false
  }
}
