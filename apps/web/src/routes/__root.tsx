import { ErrorComponent, HeadContent, Link, Scripts, createRootRoute, useRouterState } from '@tanstack/react-router'
import { TanStackRouterDevtoolsPanel } from '@tanstack/react-router-devtools'
import { TanStackDevtools } from '@tanstack/react-devtools'
import { lazy, Suspense, useEffect } from 'react'

import appCss from '../styles.css?url'
import { paletteScript } from '../lib/palette'
import { reloadForStaleChunk } from '../lib/stale-chunk-reload'

const Providers = lazy(() => import('../providers').then((module) => ({ default: module.Providers })))

function isLanding(matches: ReadonlyArray<{ routeId: string }>) {
  return matches.some((match) => match.routeId === '/')
}

export const Route = createRootRoute({
  head: ({ matches }) => ({
    meta: [
      {
        charSet: 'utf-8',
      },
      {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1, interactive-widget=resizes-content',
      },
      {
        title: 'autopr',
      },
    ],
    links: [
      ...(isLanding(matches) ? [] : [{ rel: 'stylesheet', href: appCss }]),
      {
        rel: 'icon',
        href: '/favicon.ico',
        sizes: '16x16 32x32 48x48',
      },
      {
        rel: 'icon',
        type: 'image/png',
        href: '/logo192.png',
        sizes: '192x192',
      },
      {
        rel: 'apple-touch-icon',
        href: '/apple-touch-icon.png',
      },
      {
        rel: 'manifest',
        href: '/manifest.json',
      },
    ],
  }),
  shellComponent: RootDocument,
  errorComponent: ErrorComponent,
  onCatch: reloadForStaleChunk,
  notFoundComponent: NotFound,
})

function NotFound() {
  return (
    <main className="flex min-h-[calc(100vh-4rem)] items-center justify-center px-6 py-16">
      <section className="mx-auto max-w-md text-center">
        <p className="type-mono-label uppercase text-muted-foreground">404</p>
        <h1 className="type-card-heading mt-3 text-foreground">Page not found</h1>
        <p className="mt-4 text-sm leading-6 text-muted-foreground">
          The page you’re looking for doesn’t exist or may have moved.
        </p>
        <Link
          to="/"
          className="type-button mt-8 inline-flex h-10 items-center justify-center rounded-[var(--radius-pill)] bg-primary px-6 text-primary-foreground shadow-none transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          Back to home
        </Link>
      </section>
    </main>
  )
}

function RootDocument({ children }: { children: React.ReactNode }) {
  const landing = useRouterState({ select: (state) => isLanding(state.matches) })

  useEffect(() => {
    if (import.meta.env.DEV) {
      void import('react-grab')
    }
  }, [])

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: paletteScript }} />
        <HeadContent />
      </head>
      <body>
        {landing ? children : (
          <Suspense fallback={null}>
            <Providers>{children}</Providers>
          </Suspense>
        )}
        {import.meta.env.DEV ? (
          <TanStackDevtools
            config={{
              position: 'bottom-right',
            }}
            plugins={[
              {
                name: 'Tanstack Router',
                render: <TanStackRouterDevtoolsPanel />,
              },
            ]}
          />
        ) : null}
        <Scripts />
      </body>
    </html>
  )
}
