import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useMatches } from '@tanstack/react-router'
import { AuthKitProvider, useAccessToken, useAuth } from '@workos/authkit-tanstack-react-start/client'
import { ConvexProviderWithAuth, ConvexReactClient } from 'convex/react'
import { ThemeProvider } from 'next-themes'
import { useCallback, useMemo, useState } from 'react'
import { flushSync } from 'react-dom'

import { savedData } from '#/lib/saved-data'
import { holdSocketFor, SignedInSocket } from '#/lib/signed-in-socket'

const convexUrl = import.meta.env.VITE_CONVEX_URL

if (!convexUrl) {
  throw new Error('Missing VITE_CONVEX_URL in your web environment')
}

const convex = new ConvexReactClient(convexUrl, { webSocketConstructor: SignedInSocket })

export function Providers({ children }: { children: React.ReactNode }) {
  const initialAuth = useMatches({
    select: (matches) => {
      for (const { loaderData } of matches) {
        if (loaderData && 'initialAuth' in loaderData) return loaderData.initialAuth
      }
    },
  })
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 60_000,
            refetchOnWindowFocus: false,
          },
        },
      }),
  )

  return (
    <AuthKitProvider
      initialAuth={initialAuth}
      onSessionExpired={false}
    >
      <ThemeProvider
        attribute="class"
        defaultTheme="dark"
        enableSystem
        disableTransitionOnChange
      >
        <ConvexProviderWithAuth client={convex} useAuth={useAuthFromAuthKit}>
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        </ConvexProviderWithAuth>
      </ThemeProvider>
    </AuthKitProvider>
  )
}

async function retryUntilAnswered<A>(request: () => Promise<A>) {
  for (let delay = 1_000; ; delay = Math.min(delay * 2, 16_000)) {
    try {
      return await request()
    } catch {
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

function useAuthFromAuthKit() {
  const { loading, user } = useAuth()
  const { getAccessToken, refresh } = useAccessToken()
  const [endedFor, setEndedFor] = useState<typeof user>(null)

  const fetchAccessToken = useCallback(
    async ({ forceRefreshToken }: { forceRefreshToken?: boolean } = {}) => {
      if (!user) return null
      const token = await holdSocketFor(retryUntilAnswered(forceRefreshToken ? refresh : getAccessToken))
      if (token) savedData.signedInWith(token)
      if (forceRefreshToken && !token) flushSync(() => setEndedFor(user))
      return token ?? null
    },
    [getAccessToken, refresh, user],
  )

  return useMemo(
    () => ({
      isLoading: loading,
      isAuthenticated: user !== null && user !== endedFor,
      fetchAccessToken,
    }),
    [endedFor, fetchAccessToken, loading, user],
  )
}
