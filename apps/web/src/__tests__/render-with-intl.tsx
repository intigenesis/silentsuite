import { render, type RenderOptions } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement, ReactNode } from 'react'
import { getMessagesForLocale } from '../../i18n/messages'
import type { AppLocale } from '../../i18n/locale'

export function renderWithIntl(
  ui: ReactElement,
  options?: Omit<RenderOptions, 'wrapper'> & { locale?: AppLocale },
) {
  const { locale = 'en', ...renderOptions } = options ?? {}
  // The same merge the app uses, so a missing translation falls back to English.
  const messages = getMessagesForLocale(locale)
  function IntlWrapper({ children }: { children: ReactNode }) {
    return (
      <NextIntlClientProvider locale={locale} messages={messages}>
        {children}
      </NextIntlClientProvider>
    )
  }
  return render(ui, { wrapper: IntlWrapper, ...renderOptions })
}
