import { expect, test, type Page } from '@playwright/test'
import { json, list, mockOperationalWorkflow } from './fixtures-operational'
import { mockSession } from './session'

const pub = { workspaceId: 'default', environmentId: 'local', partition: 'PUBLIC_EVIDENCE' }
const rectangle = (w: number, s: number, e: number, n: number) => ({
  type: 'Polygon',
  coordinates: [
    [
      [w, s],
      [e, s],
      [e, n],
      [w, n],
      [w, s],
    ],
  ],
})
const riyadhStudy = {
  type: 'Feature',
  id: 'region-riyadh',
  geometry: rectangle(46.732, 24.684, 46.792, 24.744),
  properties: { name: 'Riyadh Priority AOI', kind: 'country', regionKey: 'country:SAU' },
}

async function setupBase(page: Page) {
  await mockOperationalWorkflow(page)
  await page.route('**/api/v1/auth/me', (r) =>
    json(r, {
      ...mockSession(),
      resource: pub,
      resources: [pub],
      productProfile: 'map',
      permissions: [
        'operational.read',
        'sources.read',
        'sources.manage',
        'observations.read',
        'tracks.read',
        'assessments.read',
        'investigations.read',
        'investigations.create',
      ],
    }),
  )
  await page.route('**/api/v1/platform/readiness', (r) =>
    json(r, { features: [], workers: [], resource: pub, checkedAt: '2026-12-12T00:00:00Z' }),
  )
  await page.route('**/api/v1/geography/regions?*', (r) =>
    json(r, { type: 'FeatureCollection', features: [riyadhStudy] }),
  )
  await page.route('**/api/v1/map/features?*', (r) =>
    json(r, { type: 'FeatureCollection', features: [], total: 0, truncated: false }),
  )
  await page.route('**/api/v1/reference-datasets', (r) => json(r, list([])))
  await page.route('**/api/v1/imagery/jobs', (r) => json(r, list([])))
  await page.route('**/api/v1/imagery/scenes*', (r) => json(r, list([])))
  await page.route('**/api/v1/imagery/captures*', (r) => json(r, list([])))
  await page.route('**/api/v1/assessments/intelligence', (r) => json(r, list([])))
  await page.route('**/api/v1/context-packages', (r) => json(r, list([])))
  await page.route('**/api/v1/investigations*', (r) => json(r, list([])))
}

test.beforeEach(async ({ page }, info) => {
  test.skip(info.project.name !== 'no-token', 'Deterministic single-project matrix')
  await setupBase(page)
})

test('disabled sidecar mode makes zero external Google requests and still computes pure-open Area Score', async ({
  page,
}) => {
  const externalGoogleCalls: string[] = []
  page.on('request', (req) => {
    if (/maps\.googleapis\.com|mapstools\.googleapis\.com/.test(req.url())) {
      externalGoogleCalls.push(req.url())
    }
  })

  await page.route('**/api/v1/google-context/status', (r) =>
    json(r, {
      enabled: false,
      proEnabled: false,
      allowWeatherTool: false,
      compositeMapOverlay: false,
      maxToolsPerPrompt: 4,
      copilotProvider: 'deterministic',
      budgets: [],
      estimatedMonthUsd: 0,
      estimatedMonthSar: 0,
    }),
  )
  await page.route('**/api/v1/google-context/links*', (r) => json(r, list([])))
  await page.route('**/api/v1/google-context/threads', (r) => json(r, list([])))
  await page.route('**/api/v1/google-context/composite-indices', (r) => {
    if (r.request().method() === 'POST') {
      return json(
        r,
        {
          id: 'gcomp_open_1',
          cellId: 'aoi-46.732-24.684',
          areaLabel: 'Riyadh Priority AOI',
          bounds: { west: 46.732, south: 24.684, east: 46.792, north: 24.744 },
          profileVersion: 'civil_infrastructure',
          formulaVersion: 'emad.composite-activity.v1',
          compositeScore: 61.5,
          activityBand: 'high',
          hybridBlended: false,
          openMetrics: {
            areaKm2: 40.3,
            referenceFeatureCount: 120,
            placeFeatureCount: 45,
            publicEventCount: 3,
            openDensityPerKm2: 4.09,
          },
          createdBy: 'operator-01',
          computedAt: '2026-12-12T12:00:00Z',
        },
        201,
      )
    }
    return json(r, list([]))
  })

  await page.goto('/map')
  await page.getByRole('button', { name: 'Hybrid Place Intelligence' }).click()
  await expect(page.getByTestId('google-context-drawer')).toBeVisible()
  await expect(page.getByTestId('google-sidecar-badge')).toContainText('Open GIS Only (Sidecar OFF)')

  await page.getByRole('tab', { name: 'Area Score' }).click()
  await page.getByRole('button', { name: 'Compute Area Score' }).click()
  await expect(page.getByText('61.5 / 100 (high)')).toBeVisible()
  await expect(page.getByText('Pure Open GIS')).toBeVisible()
  expect(externalGoogleCalls).toEqual([])
})

test('enabled sidecar renders mandatory Google Maps attribution, strips XSS links, resolves $0 IDs, and hands off clean-room', async ({
  page,
}) => {
  const threadMessages = [
    {
      id: 'gmsg_u1',
      threadId: 'gthread_1',
      authorPrincipalId: 'operator-01',
      role: 'user',
      promptText: 'أقرب المستشفيات في الرياض',
      sourceLinks: [],
      createdAt: '2026-12-12T12:00:00Z',
      expiresAt: '2028-12-11T12:00:00Z',
    },
    {
      id: 'gmsg_a1',
      threadId: 'gthread_1',
      authorPrincipalId: 'operator-01',
      role: 'assistant',
      groundedOutputText: 'ملخص السياق المكاني: مستشفى الملك فهد التخصصي.',
      sourceLinks: [
        {
          title: 'King Fahad Specialist Hospital',
          placeId: 'ChIJ_RIYADH_HOSP_1',
          placeUrl: 'https://maps.google.com/?cid=1001',
          reviewsUrl: 'https://maps.google.com/?cid=1001&reviews=1',
        },
        {
          title: 'Malicious Link',
          placeId: 'ChIJ_XSS',
          placeUrl: 'javascript:alert(1)',
        },
      ],
      createdAt: '2026-12-12T12:00:01Z',
      expiresAt: '2028-12-11T12:00:01Z',
    },
  ]

  await page.route('**/api/v1/google-context/status', (r) =>
    json(r, {
      enabled: true,
      proEnabled: true,
      allowWeatherTool: false,
      compositeMapOverlay: false,
      maxToolsPerPrompt: 4,
      copilotProvider: 'deterministic',
      budgets: [
        {
          sku: 'MAPS_GROUNDING_ESSENTIALS',
          periodMonth: '2026-12',
          periodDay: '2026-12-12',
          monthlySpent: 14,
          monthlyCap: 9500,
          monthlyFreeCap: 10000,
          monthlyRemaining: 9486,
          dailySpent: 14,
          dailyCap: 500,
          dailyRemaining: 486,
          estimatedMonthUsd: 0,
          estimatedMonthSar: 0,
        },
      ],
      estimatedMonthUsd: 0,
      estimatedMonthSar: 0,
    }),
  )
  await page.route('**/api/v1/google-context/links*', (r) => json(r, list([])))
  await page.route('**/api/v1/google-context/composite-indices', (r) => json(r, list([])))
  await page.route('**/api/v1/google-context/threads', (r) => {
    if (r.request().method() === 'POST') {
      return json(
        r,
        {
          id: 'gthread_1',
          title: 'أقرب المستشفيات في الرياض',
          authorPrincipalId: 'operator-01',
          createdAt: '2026-12-12T12:00:00Z',
          updatedAt: '2026-12-12T12:00:00Z',
          expiresAt: '2028-12-11T12:00:00Z',
        },
        201,
      )
    }
    return json(r, list([]))
  })
  await page.route('**/api/v1/google-context/threads/gthread_1/messages', (r) =>
    json(
      r,
      {
        threadId: 'gthread_1',
        userMessage: threadMessages[0],
        assistant: threadMessages[1],
        contentTokens: ['tok_10m_free'],
        tokenTtlSec: 600,
        attribution: 'Google Maps',
        cleanRoomHint: {
          studyBounds: { west: 46.732, south: 24.684, east: 46.792, north: 24.744 },
          linkedPlaceIds: ['ChIJ_RIYADH_HOSP_1'],
          reminder: 'Verify physical facts using EMAD primary evidence only.',
        },
      },
      201,
    ),
  )
  await page.route('**/api/v1/google-context/threads/gthread_1', (r) =>
    json(r, {
      id: 'gthread_1',
      title: 'أقرب المستشفيات في الرياض',
      authorPrincipalId: 'operator-01',
      createdAt: '2026-12-12T12:00:00Z',
      updatedAt: '2026-12-12T12:00:01Z',
      expiresAt: '2028-12-11T12:00:01Z',
      messages: threadMessages,
    }),
  )
  await page.route('**/api/v1/google-context/resolve', (r) =>
    json(r, {
      sku: 'RESOLUTION_FREE',
      resolved: [
        {
          input: 'مستشفى الملك فهد التخصصي',
          placeId: 'ChIJ_RIYADH_HOSP_1',
          resolvedVia: 'resolve_names',
        },
      ],
    }),
  )

  await page.goto('/map')
  await page.getByRole('button', { name: 'Hybrid Place Intelligence' }).click()
  await expect(page.getByTestId('google-sidecar-badge')).toContainText('Live Google Sidecar ON')
  await expect(page.getByTestId('sku-budget-meter')).toContainText('14/9500 mo')

  // Copilot turn + mandatory Google Maps attribution + XSS link stripped
  await page.getByPlaceholder(/Ask in Arabic or English/i).fill('أقرب المستشفيات في الرياض')
  await page.getByRole('button', { name: 'Ask Copilot' }).click()

  const attrSpan = page.getByTestId('google-maps-attribution').locator('span[translate="no"]')
  await expect(attrSpan).toHaveText('Google Maps')
  await expect(page.getByRole('link', { name: 'King Fahad Specialist Hospital' })).toHaveAttribute(
    'href',
    'https://maps.google.com/?cid=1001',
  )
  await expect(page.getByRole('link', { name: 'Malicious Link' })).toHaveCount(0)

  // $0 Resolver tab
  await page.getByRole('tab', { name: 'Resolve ($0)' }).click()
  await page.getByPlaceholder(/مستشفى الملك فهد التخصصي/).fill('مستشفى الملك فهد التخصصي')
  await page.getByRole('button', { name: 'Resolve ($0)' }).click()
  await expect(page.getByText('ChIJ_RIYADH_HOSP_1')).toBeVisible()

  // Clean-Room Assessment handoff opens EMAD Investigations tool
  await page.getByRole('tab', { name: 'Copilot (2y)' }).click()
  await page.getByTestId('clean-room-assessment-btn').click()
  await expect(page).toHaveURL(/tool=investigations/)
})
