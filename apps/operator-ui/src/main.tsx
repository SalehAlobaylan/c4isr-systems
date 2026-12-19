/* Must come first: it fixes the cascade layer order for the whole document. */
import { DirectionProvider, type TextDirection } from '@base-ui/react/direction-provider'
import { RouterProvider } from '@tanstack/react-router'
import { StrictMode, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'

/*
 * Approved typefaces, bundled locally rather than fetched at runtime.
 *
 * IBM Plex Sans / Sans Arabic / Mono are SIL Open Font License 1.1, and shipping
 * the files with the application means operator legibility never depends on a
 * third-party CDN being reachable (DESIGN.md §5.1). Only the subsets and weights
 * the interface actually uses are imported.
 */
import '@fontsource/ibm-plex-sans/latin-400.css'
import '@fontsource/ibm-plex-sans/latin-500.css'
import '@fontsource/ibm-plex-sans/latin-600.css'
import '@fontsource/ibm-plex-sans/latin-700.css'
import '@fontsource/ibm-plex-sans-arabic/arabic-400.css'
import '@fontsource/ibm-plex-sans-arabic/arabic-500.css'
import '@fontsource/ibm-plex-sans-arabic/arabic-600.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/latin-500.css'
import '@fontsource/ibm-plex-mono/latin-600.css'

import { WorkspaceProvider } from '@/components/WorkspaceProvider'
import { RealtimeProvider } from '@/realtime/RealtimeProvider'
import { router } from '@/router'

/*
 * The one stylesheet. It imports the design tokens, the shell and component
 * vocabulary, and the board and picture stylesheets, and it fixes the cascade
 * layer order. See `src/index.css`.
 */
import '@/index.css'

function readDocumentDirection(): TextDirection {
  const explicit = document.documentElement.dir.trim().toLowerCase()
  if (explicit === 'rtl') return 'rtl'
  if (explicit === 'ltr') return 'ltr'
  if (typeof getComputedStyle === 'function') {
    return getComputedStyle(document.documentElement).direction === 'rtl' ? 'rtl' : 'ltr'
  }
  return 'ltr'
}

/**
 * Keeps Base UI's `<DirectionProvider>` synchronized with `<html dir="...">`
 * so dynamic LTR/RTL switches update keyboard navigation and floating placement.
 */
function RootDirectionProvider({ children }: { children: ReactNode }) {
  const [direction, setDirection] = useState<TextDirection>(readDocumentDirection)

  useEffect(() => {
    const target = document.documentElement
    const sync = () => {
      const next = readDocumentDirection()
      setDirection((current) => (current === next ? current : next))
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(target, { attributes: true, attributeFilter: ['dir'] })
    return () => observer.disconnect()
  }, [])

  return <DirectionProvider direction={direction}>{children}</DirectionProvider>
}

import { AppErrorBoundary } from '@/components/shared/AppErrorBoundary'

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Root element #root not found')

createRoot(rootElement).render(
  <StrictMode>
    <RootDirectionProvider>
      <AppErrorBoundary>
        <WorkspaceProvider>
          <RealtimeProvider>
            <RouterProvider router={router} />
          </RealtimeProvider>
        </WorkspaceProvider>
      </AppErrorBoundary>
    </RootDirectionProvider>
  </StrictMode>,
)
