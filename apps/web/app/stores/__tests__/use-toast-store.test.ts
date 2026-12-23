import { afterEach, describe, expect, it } from 'vitest'
import { showErrorToast, showWarningToast, useToastStore } from '../use-toast-store'

const shown = () => useToastStore.getState().toasts.map((toast) => `${toast.variant}: ${toast.message}`)

describe('toast store', () => {
  afterEach(() => useToastStore.setState({ toasts: [] }))

  it('shows a repeated toast once, as a new one', () => {
    showErrorToast('Save failed.')
    const first = useToastStore.getState().toasts[0]!
    showErrorToast('Save failed.')
    const again = useToastStore.getState().toasts

    expect(again).toHaveLength(1)
    // A new id: the container mounts it afresh, with its own timer.
    expect(again[0]!.id).not.toBe(first.id)
  })

  it('keeps the same message apart by variant, and other messages apart', () => {
    showErrorToast('Save failed.')
    showWarningToast('Save failed.')
    showErrorToast('Delete failed.')

    expect(shown()).toEqual(['error: Save failed.', 'warning: Save failed.', 'error: Delete failed.'])
  })

  it('holds three toasts and drops the one raised longest ago', () => {
    for (const message of ['one', 'two', 'three', 'four']) showErrorToast(message)

    expect(shown()).toEqual(['error: two', 'error: three', 'error: four'])
  })

  it('counts a repeat as newer, so the cap drops another toast first', () => {
    for (const message of ['one', 'two', 'three']) showErrorToast(message)
    showErrorToast('one')
    showErrorToast('four')

    // "one" moved to the newest place, so "two" was raised longest ago.
    expect(shown()).toEqual(['error: three', 'error: one', 'error: four'])
  })

  it('does not let later toasts push off one that stays until closed', () => {
    showWarningToast('keep', { stay: true })
    for (const message of ['one', 'two', 'three']) showErrorToast(message)

    expect(shown()).toEqual(['warning: keep', 'error: two', 'error: three'])
  })

  it('drops the toast that does not stay, wherever it is in the stack', () => {
    showWarningToast('keep one', { stay: true })
    showErrorToast('passing')
    showErrorToast('keep two', { stay: true })
    showErrorToast('new')

    expect(shown()).toEqual(['warning: keep one', 'error: keep two', 'error: new'])
  })

  it('replaces the oldest when all three stay until closed', () => {
    for (const message of ['one', 'two', 'three']) showErrorToast(message, { stay: true })
    showWarningToast('new')

    expect(shown()).toEqual(['error: two', 'error: three', 'warning: new'])
  })

  it('shows a repeated warning once, and it still stays until closed', () => {
    showWarningToast('keep', { stay: true })
    const first = useToastStore.getState().toasts[0]!
    showWarningToast('keep', { stay: true })
    const again = useToastStore.getState().toasts

    expect(again).toHaveLength(1)
    expect(again[0]!.id).not.toBe(first.id)
    expect(again[0]!.stay).toBe(true)
  })
})
