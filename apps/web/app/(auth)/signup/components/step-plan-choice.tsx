'use client'

import { ArrowLeft, Check } from 'lucide-react'
import { Button } from '@silentsuite/ui'

// Same lists as the public pricing page, so signup never promises more than the plan gives.
const FREE_FEATURES = [
  'One calendar, one address book and one task list',
  'One notebook with up to 10 notes',
  'Accept one encrypted share',
  'Import within your limits and export anytime',
]
const PREMIUM_FEATURES = [
  'Multiple collections and more notes',
  'Create encrypted shares',
  'External sharing with compatible apps',
  'Birthday calendar, map and links',
]

function Features({ items }: { items: string[] }) {
  return (
    <ul className="mt-4 space-y-2.5 border-t border-[rgb(var(--border))] pt-4">
      {items.map(item => (
        <li key={item} className="flex gap-2.5 text-sm text-[rgb(var(--foreground))]">
          <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          <span>{item}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * Hosted signup plan screen, shown after the password and before anything is
 * created. Free creates the account; Premium opens the payment methods screen.
 * The plans sit side by side when the signup card has room (data-plan-compare
 * widens it) and stack on narrower screens.
 */
export function StepPlanChoice({ busy, freeLocked, error, price, onFree, onPremium, onBack, onCancelSelection }: {
  busy: boolean
  /** Premium price from the loaded offer; omitted until Billing has quoted it. */
  price?: { monthly: string; annual: string } | null
  /** An existing reservation or payment must be finished or cancelled before Free. */
  freeLocked: boolean
  error: string | null
  onFree: () => void
  onPremium: () => void
  onBack: () => void
  /** Releases an unclaimed reservation so Free becomes available. */
  onCancelSelection?: () => void
}) {
  const card = 'flex flex-col rounded-xl border-2 bg-[rgb(var(--surface))] p-5'
  const amount = 'text-3xl font-semibold tracking-tight text-[rgb(var(--foreground))]'
  return (
    <div data-plan-compare className="space-y-5 animate-in fade-in slide-in-from-right-4 duration-300 motion-reduce:animate-none">
      <h2 className="text-center text-lg font-semibold text-[rgb(var(--foreground))] sm:text-xl">Choose your plan</h2>
      <div className="grid gap-4 lg:grid-cols-2">
        <section aria-labelledby="signup-plan-free" className={`${card} border-[rgb(var(--border))]`}>
          <h3 id="signup-plan-free" className="text-lg font-semibold text-[rgb(var(--foreground))]">Free</h3>
          <p className="mb-4 mt-2 flex h-10 items-end gap-1.5"><span className={amount}>€0</span><span className="pb-1 text-sm text-[rgb(var(--muted))]">No time limit</span></p>
          <Button type="button" variant="outline" className="w-full" disabled={busy || freeLocked} onClick={onFree}>Continue for free</Button>
          {freeLocked && <p role="status" className="mt-3 text-sm">Finish or cancel your existing selection before switching to Free.</p>}
          {freeLocked && onCancelSelection && <Button type="button" variant="outline" className="mt-3 w-full" disabled={busy} onClick={onCancelSelection}>Cancel selection</Button>}
          <Features items={FREE_FEATURES} />
        </section>
        <section aria-labelledby="signup-plan-premium" className={`${card} border-[rgb(var(--primary))]`}>
          <div className="flex items-center justify-between gap-2">
            <h3 id="signup-plan-premium" className="text-lg font-semibold text-[rgb(var(--foreground))]">Premium</h3>
            <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-800 dark:text-emerald-400">Recommended</span>
          </div>
          <p className="mb-4 mt-2 flex h-10 items-end gap-1.5">
            {price && <><span className={amount}>{price.monthly}</span><span className="pb-1 text-sm text-[rgb(var(--muted))]">/month</span></>}
          </p>
          <Button type="button" className="w-full" disabled={busy} onClick={onPremium}>{busy ? 'Loading…' : 'Get Premium now'}</Button>
          <Features items={PREMIUM_FEATURES} />
          {/* Pinned to the card bottom so both columns end together on desktop. */}
          {price && <p className="mt-auto pt-4"><span className="block border-t border-[rgb(var(--border))] pt-3 text-center text-sm text-[rgb(var(--muted))]">Billed {price.annual} a year.</span></p>}
        </section>
      </div>
      {error && <p role="alert" className="rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
      <button type="button" disabled={busy} onClick={onBack}
        className="flex items-center gap-1.5 text-sm text-[rgb(var(--muted))] transition-colors hover:text-[rgb(var(--foreground))]">
        <ArrowLeft className="h-4 w-4" /> Back
      </button>
    </div>
  )
}
