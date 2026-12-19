'use client'

import { ArrowLeft } from 'lucide-react'
import { Button } from '@silentsuite/ui'

/**
 * Hosted signup plan screen, shown after the password and before anything is
 * created. Free creates the account; Premium opens the payment methods screen.
 */
export function StepPlanChoice({ busy, freeLocked, error, onFree, onPremium, onBack, onCancelSelection }: {
  busy: boolean
  /** An existing reservation or payment must be finished or cancelled before Free. */
  freeLocked: boolean
  error: string | null
  onFree: () => void
  onPremium: () => void
  onBack: () => void
  /** Releases an unclaimed reservation so Free becomes available. */
  onCancelSelection?: () => void
}) {
  const card = 'space-y-3 rounded-xl border-2 border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4'
  return (
    <div className="space-y-5 animate-in fade-in slide-in-from-right-4 duration-300 motion-reduce:animate-none">
      <h2 className="text-center text-lg font-semibold text-[rgb(var(--foreground))] sm:text-xl">Choose your plan</h2>
      <section aria-labelledby="signup-plan-free" className={card}>
        <div>
          <h3 id="signup-plan-free" className="font-semibold text-[rgb(var(--foreground))]">Free</h3>
          <p className="mt-1 text-sm text-[rgb(var(--muted))]">One calendar, task list, address book and notebook with up to 10 notes. No time limit.</p>
        </div>
        <Button type="button" variant="outline" className="w-full" disabled={busy || freeLocked} onClick={onFree}>Continue for free</Button>
        {freeLocked && <p role="status" className="text-sm">Finish or cancel your existing selection before switching to Free.</p>}
        {freeLocked && onCancelSelection && <Button type="button" variant="outline" className="w-full" disabled={busy} onClick={onCancelSelection}>Cancel selection</Button>}
      </section>
      <section aria-labelledby="signup-plan-premium" className={card}>
        <div>
          <h3 id="signup-plan-premium" className="font-semibold text-[rgb(var(--foreground))]">Premium</h3>
          <p className="mt-1 text-sm text-[rgb(var(--muted))]">More collections, unlimited notes and sharing. Paid yearly.</p>
        </div>
        <Button type="button" className="w-full" disabled={busy} onClick={onPremium}>{busy ? 'Loading…' : 'Get Premium now'}</Button>
      </section>
      {error && <p role="alert" className="rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
      <button type="button" disabled={busy} onClick={onBack}
        className="flex items-center gap-1.5 text-sm text-[rgb(var(--muted))] transition-colors hover:text-[rgb(var(--foreground))]">
        <ArrowLeft className="h-4 w-4" /> Back
      </button>
    </div>
  )
}
