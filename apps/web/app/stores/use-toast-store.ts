'use client'

import { create } from 'zustand'

export type ToastVariant = 'success' | 'error' | 'warning'

export interface ToastMessage {
  id: string
  message: string
  variant: ToastVariant
  /** Stays on screen until it is closed, for a warning that must not be missed. */
  stay?: true
}

export interface ToastOptions {
  stay?: true
}

/** The stack holds this many: more would cover too much of a phone screen. */
const MAX_TOASTS = 3

interface ToastState {
  toasts: ToastMessage[]
}

interface ToastActions {
  addToast: (message: string, variant: ToastVariant, options?: ToastOptions) => void
  removeToast: (id: string) => void
}

export const useToastStore = create<ToastState & ToastActions>((set) => ({
  toasts: [],

  addToast: (message, variant, options) => {
    set((state) => {
      // A repeat replaces the toast on screen instead of stacking a second one. Its new id makes
      // it a new element: a fresh timer, no leftover fade, and announced again.
      const others = state.toasts.filter((t) => t.message !== message || t.variant !== variant)
      const toasts: ToastMessage[] = [...others, { id: crypto.randomUUID(), message, variant, stay: options?.stay }]
      if (toasts.length > MAX_TOASTS) {
        // A toast that stays goes only when there is nothing else to drop but the new one.
        const passing = toasts.findIndex((t, i) => !t.stay && i < toasts.length - 1)
        toasts.splice(Math.max(passing, 0), 1)
      }
      return { toasts }
    })
  },

  removeToast: (id) => {
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id),
    }))
  },
}))

/** Clear every toast: one account's messages are never shown to the next. */
export function clearToasts() {
  useToastStore.setState({ toasts: [] })
}

/** Show an error toast from anywhere (including non-React code like stores). */
export function showErrorToast(message: string, options?: ToastOptions) {
  useToastStore.getState().addToast(message, 'error', options)
}

/** Show a warning toast from anywhere. */
export function showWarningToast(message: string, options?: ToastOptions) {
  useToastStore.getState().addToast(message, 'warning', options)
}

/** Show a success toast from anywhere. */
export function showSuccessToast(message: string) {
  useToastStore.getState().addToast(message, 'success')
}
