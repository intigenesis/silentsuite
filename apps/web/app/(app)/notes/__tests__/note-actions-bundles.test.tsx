import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useNoteContactLinkAction } from '../NoteContactLinks'

// The iOS app has no plans page: the Free plan's Link contacts item is turned off there, not a link.
// The Android bundle never ships this module (see note-actions-android-page.test.tsx).
const flags = vi.hoisted(() => ({ ios: false }))

vi.mock('@/app/lib/ios-store', () => ({ get isIOSStore() { return flags.ios } }))
vi.mock('@/app/stores/use-note-contact-link-store', () => ({
  useCanLinkNoteContact: () => true,
  useLinkedContacts: () => [],
  useLinkableContacts: () => [],
  useNoteContactLinkStore: () => undefined,
}))

afterEach(() => {
  flags.ios = false
  useAuthStore.setState(useAuthStore.getInitialState(), true)
})

describe('what the Link contacts item does', () => {
  it('on Free on the web is a Premium item that stays usable, as a link to the plans', () => {
    useAuthStore.setState({ hostedPlan: 'free' })
    const { result } = renderHook(() => useNoteContactLinkAction('n1', false))
    expect(result.current).toEqual({ premium: true, permanentlyOff: false, disabled: true })
  })

  it('on Free in the iOS app is turned off for good, so it does not count as an action', () => {
    flags.ios = true
    useAuthStore.setState({ hostedPlan: 'free' })
    const { result } = renderHook(() => useNoteContactLinkAction('n1', false))
    expect(result.current).toEqual({ premium: true, permanentlyOff: true, disabled: true })
  })

  it('on a paid plan opens the dialog, and is turned off only while a move runs', () => {
    useAuthStore.setState({ hostedPlan: 'premium' } as never)
    expect(renderHook(() => useNoteContactLinkAction('n1', false)).result.current).toEqual({ premium: false, permanentlyOff: false, disabled: false })
    expect(renderHook(() => useNoteContactLinkAction('n1', true)).result.current).toEqual({ premium: false, permanentlyOff: false, disabled: true })
  })
})
