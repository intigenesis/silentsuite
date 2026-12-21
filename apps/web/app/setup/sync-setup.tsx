'use client'

import { useTranslations } from 'next-intl'
import { useState } from 'react'
import { CalendarDays, ListChecks, NotebookPen, Users } from 'lucide-react'
import { connectAndroidSettings, type SetupMode } from '@/app/lib/android-settings-channel'

type Type = 'calendar' | 'contacts' | 'tasks'

// Recommended starting points; the person can change each one here and later in Settings.
const recommended: Record<Type, SetupMode> = { calendar: 'androidOnly', contacts: 'androidOnly', tasks: 'webOnly' }
const icons = { calendar: CalendarDays, contacts: Users, tasks: ListChecks }

export function AndroidSyncSetup() {
  const t = useTranslations('SyncSetup')
  const settings = useTranslations('AndroidSettings')
  const [modes, setModes] = useState(recommended)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)

  const save = async () => {
    const client = connectAndroidSettings()
    setSaving(true)
    setFailed(false)
    try {
      if (!client) throw new Error()
      // Android closes this page once the choice is stored.
      await client.request({ operation: 'saveSetupModes', args: modes })
    } catch {
      setFailed(true)
    } finally {
      client?.close()
      setSaving(false)
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col gap-6 bg-[rgb(var(--background))] px-5 py-8 text-[rgb(var(--foreground))]">
      <h1 className="text-xl font-semibold">{t('title')}</h1>
      <div className="space-y-5">
        {(['calendar', 'contacts', 'tasks'] as const).map((type) => {
          const Icon = icons[type]
          return (
            <fieldset key={type} className="space-y-2">
              <legend className="flex items-center gap-2 text-sm font-medium">
                <Icon className="h-4 w-4 text-[rgb(var(--primary-text))]" aria-hidden="true" />
                {t(type)}
              </legend>
              <div className="grid grid-cols-2 gap-2">
                {(['androidOnly', 'webOnly'] as const).map((mode) => (
                  <label
                    key={mode}
                    className={`flex min-h-11 cursor-pointer items-center justify-center rounded-lg border px-3 text-center text-sm ${
                      modes[type] === mode
                        ? 'border-[rgb(var(--primary))] bg-[rgb(var(--primary)/0.1)] font-medium'
                        : 'border-[rgb(var(--border))]'
                    }`}
                  >
                    <input
                      type="radio"
                      className="sr-only"
                      name={type}
                      value={mode}
                      checked={modes[type] === mode}
                      onChange={() => setModes((current) => ({ ...current, [type]: mode }))}
                    />
                    {t(mode)}{type === 'tasks' && mode === 'androidOnly' && ` (${settings('notRecommended')})`}
                  </label>
                ))}
              </div>
              {type === 'calendar' && <p className="text-xs text-[rgb(var(--muted))]">{t('calendarImproving')}</p>}
            </fieldset>
          )
        })}
        <div className="flex items-center justify-between text-sm">
          <span className="flex items-center gap-2 font-medium">
            <NotebookPen className="h-4 w-4 text-[rgb(var(--primary-text))]" aria-hidden="true" />
            {t('notes')}
          </span>
          <span className="text-[rgb(var(--muted))]">{t('webOnly')}</span>
        </div>
      </div>
      <p className="text-xs text-[rgb(var(--muted))]">{t('footer')}</p>
      {failed && <p role="alert" className="text-sm text-[rgb(var(--danger-text))]">{t('failed')}</p>}
      <button
        type="button"
        onClick={save}
        disabled={saving}
        className="mt-auto min-h-11 rounded-lg bg-[rgb(var(--primary-strong))] px-4 text-sm font-semibold text-white disabled:opacity-60"
      >
        {t('continue')}
      </button>
    </main>
  )
}
