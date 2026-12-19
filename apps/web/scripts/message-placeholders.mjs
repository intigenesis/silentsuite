// Argument names used by an ICU MessageFormat string, for scripts/validate-messages.mjs.
//
// An argument is `{name}` or `{name, type, ...}`. For `select`, `plural` and `selectordinal`
// the text after the type is a list of `selector {message}` branches, and a branch can use
// arguments of its own. The branch selectors (`{calendar}` in `kind, select, calendar {calendar}`)
// and the text inside a branch are not arguments, so a regular expression cannot read them.

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * ICU quoting: '' is a literal apostrophe, and an apostrophe before { or } (or before # inside a
 * plural branch) starts quoted text that runs to the next single apostrophe, where '' stays
 * quoted. Other apostrophes are plain text. Returns the index after the quote or apostrophe pair
 * at `index`, or `index + 1` when the apostrophe is plain.
 */
function skipQuote(text, index, inPlural) {
  const next = text[index + 1]
  if (next === "'") return index + 2
  if (next !== '{' && next !== '}' && !(inPlural && next === '#')) return index + 1
  let i = index + 2
  while (i < text.length) {
    if (text[i] === "'") {
      if (text[i + 1] !== "'") return i + 1
      i += 2
    } else {
      i += 1
    }
  }
  return text.length
}

/**
 * Parse a message starting at `index`; stop after the `}` that ends it (or at the end of the
 * string for the top-level message). `inPlural` is true for a plural or selectordinal branch,
 * where # is special. Returns the index to continue from.
 */
function readMessage(text, index, names, topLevel, inPlural) {
  let i = index
  while (i < text.length) {
    const char = text[i]
    if (char === "'") {
      i = skipQuote(text, i, inPlural)
    } else if (char === '{') {
      i = readArgument(text, i + 1, names)
    } else if (char === '}') {
      if (topLevel) {
        i += 1
      } else {
        return i + 1
      }
    } else {
      i += 1
    }
  }
  return i
}

/** Parse an argument after its opening brace; returns the index after its closing brace. */
function readArgument(text, index, names) {
  let i = index
  const nameEnd = firstOf(text, i, ',}')
  const name = text.slice(i, nameEnd).trim()
  if (IDENTIFIER.test(name)) names.add(name)
  i = nameEnd
  if (text[i] !== ',') return Math.min(i + 1, text.length)

  const typeEnd = firstOf(text, i + 1, ',}')
  const type = text.slice(i + 1, typeEnd).trim()
  i = typeEnd
  if (text[i] !== ',') return Math.min(i + 1, text.length)
  i += 1

  if (type !== 'select' && type !== 'plural' && type !== 'selectordinal') {
    // number, date and time styles hold no arguments; skip to the closing brace.
    let depth = 1
    while (i < text.length && depth > 0) {
      if (text[i] === "'") {
        i = skipQuote(text, i, false)
        continue
      }
      if (text[i] === '{') depth += 1
      else if (text[i] === '}') depth -= 1
      i += 1
    }
    return i
  }

  // `selector {message}` branches, up to the closing brace of the argument.
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i += 1
    if (text[i] === '}') return i + 1
    const selectorEnd = firstOf(text, i, '{}')
    if (text[selectorEnd] !== '{') return text.length
    i = readMessage(text, selectorEnd + 1, names, false, type !== 'select')
  }
  return i
}

function firstOf(text, from, chars) {
  for (let i = from; i < text.length; i += 1) {
    if (chars.includes(text[i])) return i
  }
  return text.length
}

/** The sorted, unique argument names of a message. */
export function extractPlaceholders(message) {
  const names = new Set()
  readMessage(message, 0, names, true, false)
  return [...names].sort()
}
