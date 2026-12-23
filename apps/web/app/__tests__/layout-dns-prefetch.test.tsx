import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/app/fonts/inter-font', () => ({ interVariables: 'fonts' }))
vi.mock('next-intl/server', () => ({ getLocale: async () => 'en', getMessages: async () => ({}) }))
vi.mock('next-intl', () => ({ NextIntlClientProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock('next-themes', () => ({ ThemeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock('@/app/providers/auth-provider', () => ({ AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }))

describe('root layout', () => {
  it('turns off DNS prefetching with one tag in <head>', async () => {
    const { default: RootLayout } = await import('../layout')
    const html = renderToStaticMarkup(await RootLayout({ children: <main>page</main> }))
    const tag = '<meta http-equiv="x-dns-prefetch-control" content="off"/>'
    const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'))
    expect(head).toContain(tag)
    expect(html.split('x-dns-prefetch-control')).toHaveLength(2)
  })
})
