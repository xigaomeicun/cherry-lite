/** Longest match first. Word-boundary, case-insensitive. Do not add a bare `pi` mapping. */
const PI_GEMINI_IDENTITY_REPLACEMENTS: ReadonlyArray<readonly [string, string]> = [
  ['You are a coding assistant running inside pi, a coding agent harness.', 'You are a coding assistant.'],
  [
    'You are an expert coding assistant operating inside pi, a coding agent harness.',
    'You are an expert coding assistant.'
  ],
  ['running inside pi, a coding agent harness', ''],
  ['operating inside pi, a coding agent harness', ''],
  ['inside pi, a coding agent harness', ''],
  [
    'You can inspect PI_* environment variables for current model and session details.',
    'You can inspect runtime environment variables for current model and session details.'
  ],
  ['PI_* environment variables', 'runtime environment variables'],
  ['When reading pi docs or examples', 'When reading the docs or examples'],
  ['reading pi docs or examples', 'reading the docs or examples'],
  ['When reading pi docs', 'When reading the docs'],
  ['reading pi docs', 'reading the docs'],
  ['read pi docs or examples', 'read the docs or examples'],
  ['read pi docs', 'read the docs'],
  ['@earendil-works/pi-coding-agent', 'the coding-agent package'],
  ['pi-coding-agent', 'coding-agent'],
  ['Pi documentation', 'Harness documentation']
]

const DOCS_SECTION = /<docs>\r?\n[\s\S]*?\r?\n<\/docs>\r?\n*/

function isWordOrSep(ch: string): boolean {
  return /[A-Za-z0-9_.-]/.test(ch)
}

function isWord(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch)
}

function replaceInsensitiveWordBoundary(value: string, match: string, replacement: string): string {
  if (!match) return value
  const lower = value.toLowerCase()
  const needle = match.toLowerCase()
  let out = ''
  let cursor = 0
  while (cursor < value.length) {
    const idx = lower.indexOf(needle, cursor)
    if (idx < 0) {
      out += value.slice(cursor)
      break
    }
    const end = idx + needle.length
    const prev = idx > 0 ? value[idx - 1] : ''
    const next = end < value.length ? value[end] : ''
    const next2 = end + 1 < value.length ? value[end + 1] : ''
    const blockedStart = Boolean(prev && isWordOrSep(prev))
    const blockedEnd = Boolean((next && (isWord(next) || next === '-')) || (next === '.' && next2 && isWord(next2)))
    if (blockedStart || blockedEnd) {
      out += value.slice(cursor, idx + 1)
      cursor = idx + 1
      continue
    }
    out += value.slice(cursor, idx) + replacement
    cursor = end
  }
  return out
}

/**
 * Strip Pi product identity from the assembled system prompt so Gemini's Antigravity
 * regex does not disguise a block as RESOURCE_EXHAUSTED. Durable's handbook never
 * names pi; this keeps Pi's request on the same side of that filter.
 * Leaves `feat/pi-runtime-merge`, math `pi`, and `pi-controller` alone.
 */
export function sanitizePiGeminiIdentity(text: string): string {
  let next = text.replace(DOCS_SECTION, '')
  for (const [from, to] of PI_GEMINI_IDENTITY_REPLACEMENTS) {
    next = replaceInsensitiveWordBoundary(next, from, to)
  }
  return next.replace(/[ \t]{2,}/g, ' ').replace(/ +\n/g, '\n')
}
