'use client'

import { useTranslations } from 'next-intl'
import { useState } from 'react'
import { CalendarDays, ChevronDown, Smartphone } from 'lucide-react'
import { connectAndroidSettings, integrationTypes, type AndroidSettingsArgs } from '@/app/lib/android-settings-channel'

type Modes = AndroidSettingsArgs['saveSetupModes']
const presets = {
  android: { calendar: 'androidOnly', contacts: 'androidOnly', tasks: 'webOnly' },
  app: { calendar: 'webOnly', contacts: 'webOnly', tasks: 'webOnly' },
} as const
const muted = 'text-sm leading-5 text-[rgb(var(--muted))]'
const step = 'flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[rgb(var(--primary)/0.12)] text-sm font-semibold text-[rgb(var(--primary-text))]'

export function AndroidSyncSetup() {
  const t = useTranslations('SyncSetup')
  const settings = useTranslations('AndroidSettings')
  const [modes, setModes] = useState<Modes>(presets.android)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const selected = (key: keyof typeof presets) => integrationTypes.every(type => modes[type] === presets[key][type])
  const appOnly = selected('app')
  const custom = !appOnly && !selected('android')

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
      setSaving(false)
    } finally {
      client?.close()
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col gap-5 bg-[rgb(var(--background))] px-5 py-6 text-[rgb(var(--foreground))]">
      <header className="space-y-2">
        <span aria-hidden className="block h-11 w-11 rounded-xl bg-[url('/logo-mark-dark.svg')] bg-cover" />
        <h1 className="text-2xl font-semibold tracking-tight">{t('title')}</h1>
        <p className={muted}>{t('intro')}</p>
      </header>

      <fieldset disabled={saving} className="min-w-0 space-y-3">
        <legend className="flex items-center gap-2 font-semibold"><span className={step}>1</span>{t('choose')}</legend>
        {(['android', 'app'] as const).map(key => {
          const Icon = key === 'android' ? CalendarDays : Smartphone
          return (
            <label key={key} className={`block cursor-pointer space-y-1.5 rounded-2xl border p-3.5 focus-within:ring-2 focus-within:ring-[rgb(var(--primary-text))] ${selected(key)
              ? 'border-[rgb(var(--primary-strong))] bg-[rgb(var(--primary)/0.06)]'
              : 'border-[rgb(var(--border))]'}`}>
              <span className="flex items-start gap-2">
                <span className="flex flex-wrap items-center gap-2">
                  <Icon size={18} aria-hidden />
                  <span className="font-semibold">{t(key)}</span>
                  {key === 'android' && <span className="rounded-full bg-[rgb(var(--primary)/0.12)] px-2 py-1 text-xs font-medium text-[rgb(var(--primary-text))]">{t('recommended')}</span>}
                </span>
                <input type="radio" name="destination" value={key} aria-label={t(key)} aria-describedby={key + '-detail'}
                  checked={selected(key)} onChange={() => setModes(presets[key])}
                  className="ml-auto mt-0.5 h-5 w-5 shrink-0 accent-[rgb(var(--primary-strong))]" />
              </span>
              <span id={key + '-detail'} className={'block ' + muted}>{t(key === 'android' ? 'androidDetail' : 'appDetail')}</span>
            </label>
          )
        })}
        <details className="group">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-medium">
            <ChevronDown size={16} aria-hidden className="group-open:rotate-180" />
            {t('advanced')}
            {custom && <span className="ml-auto text-[rgb(var(--primary-text))]">{t('custom')}</span>}
          </summary>
          {integrationTypes.map(type => (
            <label key={type} className="flex flex-wrap items-center justify-between gap-2 py-1 text-sm">
              {t(type)}
              <select value={modes[type]} onChange={event => setModes({ ...modes, [type]: event.target.value })}
                className="min-h-11 min-w-0 max-w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2">
                <option value="androidOnly">{t('androidOnly')}{type === 'tasks' && ` (${settings('notRecommended')})`}</option>
                <option value="webOnly">{t('webOnly')}</option>
              </select>
            </label>
          ))}
          <p className={muted}>{t('notes')}</p>
        </details>
      </fieldset>

      <div className="space-y-4" aria-live="polite">
        <section className="flex gap-2">
          <span className={step}>2</span>
          <div className="space-y-1">
            <h2 className="font-semibold">{appOnly ? t('private') : t('permission')}</h2>
            <p className={muted}>{appOnly ? t('privateDetail') : t('permissionDetail')}</p>
          </div>
        </section>
        <section className="flex gap-2">
          <span className={step}>3</span>
          <div className="space-y-1">
            <h2 className="font-semibold">{t('sync')}</h2>
            <p className={muted}>{appOnly ? t('appSync') : t('syncDetail')}</p>
          </div>
        </section>
      </div>
      <p className={muted}>{t('footer')}</p>
      {failed && <p role="alert" className="text-sm text-[rgb(var(--danger-text))]">{t('failed')}</p>}
      <button type="button" onClick={save} disabled={saving}
        className="mt-auto min-h-12 rounded-xl bg-[rgb(var(--primary-strong))] px-4 font-semibold text-white disabled:opacity-60">
        {t('continue')}
      </button>
    </main>
  )
}
