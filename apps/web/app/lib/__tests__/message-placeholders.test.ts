import { describe, expect, it } from 'vitest'
import { extractPlaceholders } from '../../../scripts/message-placeholders.mjs'

describe('extractPlaceholders', () => {
  it('reads plain arguments once, sorted', () => {
    expect(extractPlaceholders('{total} of {deleted}, then {total} again')).toEqual(['deleted', 'total'])
    expect(extractPlaceholders('No arguments here.')).toEqual([])
    expect(extractPlaceholders('{ spaced }')).toEqual(['spaced'])
  })

  it('does not read select branch names or branch text as arguments', () => {
    const en = 'Failed to create {kind, select, calendar {calendar} tasks {task list} contacts {address book} notes {notebook} other {collection}}. Please try again.'
    expect(extractPlaceholders(en)).toEqual(['kind'])
  })

  it('reads the same arguments from a translation with different branch text', () => {
    const en = 'Deleted {deleted} of {total} {kind, select, calendar {events} tasks {tasks} contacts {contacts} notes {notes} other {items}}. Please try again to delete the rest.'
    const de = '{deleted} von {total} {kind, select, calendar {Terminen} tasks {Aufgaben} contacts {Kontakten} notes {Notizen} other {Einträgen}} gelöscht. Versuche es erneut, um den Rest zu löschen.'
    expect(extractPlaceholders(en)).toEqual(['deleted', 'kind', 'total'])
    expect(extractPlaceholders(de)).toEqual(extractPlaceholders(en))
  })

  it('reads arguments inside branches, including a nested plural', () => {
    const it = '{kind, select, calendar {{deleted, plural, one {Eliminato # evento} other {Eliminati # eventi}}} other {{deleted, plural, one {Eliminato # elemento} other {Eliminati # elementi}}}} su {total}. Riprova per eliminare il resto.'
    expect(extractPlaceholders(it)).toEqual(['deleted', 'kind', 'total'])
    expect(extractPlaceholders('{count, plural, =0 {None} one {# item} other {{count} items}}')).toEqual(['count'])
    expect(extractPlaceholders('{n, plural, offset:1 =0 {Nobody} other {{name} and # more}}')).toEqual(['n', 'name'])
  })

  it('reads typed arguments without branches', () => {
    expect(extractPlaceholders('{when, date, short} and {amount, number, ::currency/USD}')).toEqual(['amount', 'when'])
  })

  it('treats quoted braces and apostrophes as text', () => {
    expect(extractPlaceholders("Type '{name}' to continue, {user}.")).toEqual(['user'])
    expect(extractPlaceholders("It''s {user}'s turn, l'elenco {list}")).toEqual(['list', 'user'])
  })

  it('keeps a doubled apostrophe inside quoted text', () => {
    expect(extractPlaceholders("{n, plural, one {'{it''s}' {a}} other {x}} {b}")).toEqual(['a', 'b', 'n'])
    expect(extractPlaceholders("{d, date, ::yyyy'{'MM} {a}")).toEqual(['a', 'd'])
  })

  it('quotes a # only inside plural branches', () => {
    expect(extractPlaceholders("{n, plural, one {'#{a}'} other {x}}")).toEqual(['n'])
    expect(extractPlaceholders("{k, select, a {'#{b}'} other {x}}")).toEqual(['b', 'k'])
  })

  it('treats an apostrophe before a brace as quoting, as the runtime does', () => {
    expect(extractPlaceholders("dell'{name} e {other}")).toEqual([])
    expect(extractPlaceholders("dell''{name} e {other}")).toEqual(['name', 'other'])
  })

  it('still sees a missing or renamed argument', () => {
    const en = '{deleted} of {total} {kind, select, calendar {events} other {items}}'
    expect(extractPlaceholders('{deleted} of {totl} {kind, select, calendar {x} other {y}}')).not.toEqual(extractPlaceholders(en))
    expect(extractPlaceholders('{deleted} of {total} {kind, select, calendar {x} other {y}}')).toEqual(extractPlaceholders(en))
    expect(extractPlaceholders('{deleted} of {total}')).not.toEqual(extractPlaceholders(en))
  })

  it('does not hang or throw on unterminated input', () => {
    expect(extractPlaceholders('{kind, select, calendar {open')).toEqual(['kind'])
    expect(() => extractPlaceholders('{unterminated')).not.toThrow()
    expect(extractPlaceholders('}} stray {a}')).toEqual(['a'])
  })
})
