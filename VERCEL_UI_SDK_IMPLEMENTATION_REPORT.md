# Vercel UI SDK implementation report for EMAD

**Prepared 21 November 2026. Status: Declined (`@ui-sdk/*` not adopted).**

## Adoption decision

The team declined `@ui-sdk/*` (`0.1.0-beta.13`) rather than adding a second, beta-stage UI behavior library alongside Base UI. Instead, EMAD:

- Upgraded its existing Base UI dependency to stable `@base-ui/react` 1.0.
- Added optional single-upload `baselineKnownAt` support to `reviewFloodMapping` (returning `baselineCutoff` and `baselineVersionIds` in `FloodMappingReview`) so two cutoffs are evaluated atomically on one validated upload.
- Shipped the flood two-cutoff comparison directly on Base UI and native controls.
- Documented EMAD's Base UI components in [Base UI component guide](apps/operator-ui/src/components/ui/README.md).

The sections below preserve the original evaluation notes, pilot specification, and follow-on considerations for reference. [Current product scope](EMAD_CURRENT_SCOPE.md) · [OpenAPI contract](api/openapi/environment-library.yaml) · [Flood product summary](internal/geoenv/flood_products.go)

## Original evaluation scope

Evaluate Vercel UI SDK in one Environment Library workflow. Let a reviewer choose two UTC cutoffs for the same retained flood mapping file and see which product versions had been delivered by each cutoff. EMAD already has the authorized review endpoint, the cutoff rule, and a browser fixture. This gives the team a concrete way to compare UI SDK with its existing controls before adding a second behavior library to the app. [Current product scope](EMAD_CURRENT_SCOPE.md) · [Environment Library test](apps/operator-ui/tests/e2e/environment-library.spec.ts)

The pilot belongs to civilian geographic data review. Source and layer search, terrain inspection, and release lineage are follow-on uses. Each has its own adoption decision. A reviewer should be able to complete the pilot using the Environment Library alone, with a keyboard or pointer and without a model service.

## SDK findings and fit

Shu Ding’s post links to **Sink**, the live gallery for Vercel UI SDK. The upstream release is in beta. On the review date the registry listed **0.1.0-beta.13** for both React and core. The React adapter requires React and React DOM 19 or newer. The registry metadata for the reviewed release also lists an optional React types peer at 19.2.10 or newer. The operator UI declares React and React DOM 19.3 and matching major-version types. Confirm the full peer range and exports against the selected packages at implementation time. [Shu’s post](https://x.com/shuding/status/2123414608413364579) · [Sink](https://ui-sdk.dev/sink) · [React package](https://registry.npmjs.org/@ui-sdk%2Freact) · [Core package](https://registry.npmjs.org/@ui-sdk%2Fcore) · [EMAD dependencies](apps/operator-ui/package.json)

- **Behavior and state.** Core provides keyboard navigation, focus, popup dismissal, selection, typeahead, and other composable behaviors. A custom primitive defines state, methods, and slots with `definePrimitive`. The React adapter’s `createParts` turns those slots into the parts the app renders. Components expose state through attributes that EMAD can style using its tokens. Use the shipped components for the pilot and compose a primitive only where it reduces app-owned interaction code. [Core introduction](https://ui-sdk.dev/docs/core) · [Rendering a primitive](https://ui-sdk.dev/docs/core/kernel/render-a-primitive) · [Pinned upstream source](https://github.com/vercel-labs/ui/tree/855bc7fd4df3d61aee33d9d975dc3e4f71debc6c)
- **Place in the stack.** Base UI already handles EMAD’s common controls. The comparison should test UI SDK’s incremental value in coordinating a timeline, time selection and evidence details. Keep the domain data in generated OpenAPI types and use the current API client for review. TanStack Query remains the normal choice for catalog and lineage reads. MapLibre and Three.js own map and terrain rendering. [Existing Select wrapper](apps/operator-ui/src/components/ui/select.tsx) · [Environment Library](apps/operator-ui/src/features/workspace/EnvironmentLibrary.tsx) · [UI SDK React installation](https://ui-sdk.dev/docs/react/installation)
- **Development assistance.** Use the package’s version-matched `docs/llms.txt`, `core.md`, and `rendering.md` when asking a coding agent to implement interactions. Specify the keyboard, focus and invalidation behavior in the task and verify it in the browser. The skill shipped inside core provides SDK-specific guidance. [Build with an agent](https://ui-sdk.dev/docs/agents/build-with-an-agent) · [SDK skill](https://ui-sdk.dev/docs/agents/skills)

### Evidence from the review

Playwright with Chromium verified three interactions in the public examples. Arrow Down changed the command highlight. Arrow Right moved focus and selected the adjacent tab. Two keydown events moved the slider from 50 to 52, and key release logged one commit. EMAD’s existing Go test for the flood cutoff passed during this review. The proposed comparison still needs implementation and measurement. The Dresden browser fixture uses mocked data to check the UI path. [Public gallery](https://ui-sdk.dev/sink) · [Slider commit demo](https://ui-sdk.dev/docs/react/components/slider#saving-on-commit) · [Go cutoff test](internal/geoenv/historical_evidence_test.go) · [Dresden fixture](apps/operator-ui/tests/e2e/environment-library.spec.ts)

## Pilot design

### Reviewer flow

1. Open **Copernicus flood mapping** from a visible, non-withdrawn Environment Library release. Enter a public activation code and select the reviewed JSON using the current form. Use its source ID, reviewed admission ID and SHA-256. Reuse a selected file for both cutoffs within the session.
2. Enter **Cutoff A** and **Cutoff B** as exact UTC times. A is the earlier baseline and B may equal A. Use a labeled timestamp input for each, with validation and an explicit **Compare cutoffs** action. Interpret offset-free form values as UTC before submitting. An optional slider can step through timestamps from already reviewed results. Keep exact input available for arbitrary cutoffs. Give the slider a readable UTC value and keep movement in draft state.
3. On success, show **Present at both cutoffs** and **Delivered between cutoffs**. Show the counts and two applied timestamps before the version list. Make each row inspectable by keyboard, with area, product type and version, delivery timestamp, and source imagery acquisition time where supplied. A separate disclosure can hold hashes, source attribution, and the original and current admission IDs.
4. Give an empty valid result its own message, such as “No delivered versions from this file by the selected cutoff.” Show incomplete requests and validation or authorization errors as errors. Leave focus on the relevant field or control where possible. Announce the result once on completion. Keep the existing one-cutoff review as a reachable path.

Use `Timeline` for chronological event focus and `Slider` for optional cutoff navigation. `onValueChange` can update the draft label. `onValueCommit` can finish an interaction locally. Only the explicit compare action submits a review. Use stable `versionId` keys for results. When the focused item leaves the list, move focus to the comparison heading or the nearest retained item in a predictable order. Use native elements for the exact timestamp inputs and the fallback. [Timeline component](https://ui-sdk.dev/docs/react/components/timeline) · [Slider component](https://ui-sdk.dev/docs/react/components/slider#saving-on-commit) · [Platform helpers](https://ui-sdk.dev/docs/core/platform)

### API and data contract

Use the existing `reviewFloodMapping` operation. It sends the selected file as an `application/octet-stream` body to `POST /api/v1/environment-releases/{id}/flood-mapping`. The query contains `manifestSha256`, `sourceId`, `admissionId`, `inputSha256`, `activation`, `knownAt`, and the optional `baselineKnownAt` parameter added under the adoption decision above. When `baselineKnownAt` is supplied (`baselineCutoff <= cutoff`), the server evaluates both cutoffs atomically on the single validated upload and returns `baselineCutoff` and `baselineVersionIds` alongside `products` in `FloodMappingReview`, avoiding duplicate uploads of files up to 3 MiB. [OpenAPI contract](api/openapi/environment-library.yaml) · [Typed API method](apps/operator-ui/src/lib/api.ts) · [Server review pipeline](internal/geoenv/municipal_workload.go)

Access depends on the visible release, `environments.read`, matching file and release digests, and current source terms permitting internal analysis of the requested edition. The existing server also rechecks visibility, release integrity and source terms after processing the upload. The read returns metadata and lineage. Compare only responses that both match the submitted release ID, manifest SHA-256, source ID, reviewed admission ID, file SHA-256 and activation. Check each returned cutoff against its requested instant. Require the responses to agree on current admission, product edition and coverage. If anything differs, clear the comparison, refresh the affected context and let the reviewer submit again. [Server review pipeline](internal/geoenv/municipal_workload.go) · [Flood output schema](api/openapi/environment-library.yaml)

The Go implementation includes delivered versions whose delivery timestamp is **at or before** the cutoff and labels coverage `versions-in-supplied-response`. Use the server result as the basis of the comparison. Because both requests are cumulative over one file, A’s version IDs must be a subset of B’s. Derive the added rows as B minus A using `versionId`. Flag an inconsistent pair if a version in A is absent from B or its metadata disagrees. Sort by delivery time and preserve the separate distinctions between versions, products, and source imagery acquisitions. [Flood product summary](internal/geoenv/flood_products.go) · [Existing cutoff unit test](internal/geoenv/historical_evidence_test.go)

The displayed time is provider delivery time within the retained response. The file’s retention, admission history, and current permission carry their own meanings. Keep the reviewed activation and area visible even when the selected environment has a different geography. Only enable map or terrain linking when a supported spatial relationship has been verified. One area’s missing versions describe the limits of the retained response. For sources such as retrospective outage annotations with unknown availability, use a reported-interval view and label availability separately. [Existing historical evidence views](apps/operator-ui/src/features/workspace/HistoricalEvidenceReview.tsx)

### Frontend integration and lifecycle

- Add the pilot beside the existing flood branch in `HistoricalEvidenceReview.tsx`. Use a small comparison component that owns draft timestamps, applied timestamps, and the active request. Keep file and request state in memory. Reuse the generated response shape and the existing review method. Keep the same styles, error semantics and workspace sign-in path for both comparison variants.
- Capture an immutable copy of the selected release, source, file and cutoffs when submitting. Give each submission one cancellation scope tied to the workspace signal. Supersede the active request before a new submission, and invalidate it on release, workspace, selected file or reviewed source changes. Check the captured context before displaying results so a late response can never repopulate the wrong view.
- Publish the comparison when both responses are valid. If one fails, clear the pair, state which cutoff failed where the error permits it, and retry both together on a new explicit submission. Keep any displayed result labeled with its applied cutoffs while editing drafts. On a context change, clear results and focus the next available control.
- Scope imports to the comparison component. Use the SDK’s component subpaths and place the SDK variant behind a local lazy entry point. Start with EMAD’s typography, focus ring and spacing. Confirm the actual build chunk boundaries and test popups beside the map, where focus and layering can interact with existing controls.

[Workspace signal](apps/operator-ui/src/lib/workspaceContext.ts) · [Historical evidence review](apps/operator-ui/src/features/workspace/HistoricalEvidenceReview.tsx) · [Operator UI Vite configuration](apps/operator-ui/vite.config.ts)

## Delivery sequence and acceptance

1. **Confirm the baseline.** Record the EMAD revision, reviewed fixture version, current browser configuration and install profile. Verify the one-cutoff workflow first. Extend the mocked Dresden fixture to include a valid A response just before delivery and a B response at delivery. Use the same timestamp and lineage values in both variants.
2. **Build two comparable variants.** Implement the shared request and version comparison once. Use native inputs, a results list and existing Base UI where appropriate as the baseline. Add a lazy SDK variant with Timeline and Slider over the same state, fixture and styling. Install only the two exact versions chosen for the experiment. Keep them together in the lockfile and inspect the resolved core graph for duplication.
3. **Run correctness checks.** Use the existing Go cutoff test and the Environment Library Playwright suite. Add a focused comparison case for the exact delivery instant, one-sided failure, stale responses, mixed admission or wrong manifest, and a valid empty result. Include equal cutoffs, an invalid time order, a mismatched file hash and release switching. Verify that the one-cutoff and outage workflows remain usable.
4. **Run interaction and performance checks.** Complete the comparison by keyboard, pointer and touch at desktop and compact widths. Verify reachable labels and results in a screen reader, local Arabic and mixed-direction labels, timestamp formatting, and focus recovery when rows disappear. In the browser trace check zero requests while editing or scrubbing, at most two requests per applied pair, and one for equal cutoffs. Measure cold and warm opening time, input-to-visible-update time, and compressed JS bytes for the initial app and the comparison route on the same build profile.
5. **Decide on adoption.** Require equivalent correctness, no added SDK bytes on routes outside the feature, and a demonstrable usability or maintainability gain from the SDK. Record the results from both variants, including task completion, focus defects, added bytes and changes to app-owned event handlers. Set any route budget against the measured baseline before deciding. If the benefit is small, ship the baseline variant. If the SDK wins, retain the ability to select the baseline during the beta and document how to remove the SDK imports and pins if an upgrade fails qualification.

Run from the repository root during implementation. The Go check already exists. Extend the existing browser spec as part of the pilot. [Package scripts](apps/operator-ui/package.json) · [Playwright configuration](apps/operator-ui/playwright.config.ts) · [SDK testing guide](https://ui-sdk.dev/docs/core/testing)

~~~powershell
# Historical evaluation commands — @ui-sdk/* was declined and is NOT installed.
# Verification commands for the shipped Base UI + baselineKnownAt implementation:
pnpm --filter '@c4isr/operator-ui' typecheck
pnpm --filter '@c4isr/operator-ui' build
pnpm --filter '@c4isr/operator-ui' test:e2e environment-library.spec.ts
go test ./internal/geoenv/...
~~~

Record the implementation revision, resolved package versions, fixture ID, browser and device, measurements, and the reviewer’s adoption decision in one delivery note. Keep installed-environment measurements identified separately from browser tests with mocked responses.

## Follow-on features

### Source and layer search

Use a controlled `Combobox` over the existing authorized catalog and environment release reads. Match English and Arabic titles, source aliases, and product editions through the existing search path where available. Render the release date, area, and coverage in each result. Use stable IDs for selection. Keep request cancellation and pagination in the query layer. Verify that a delayed response for an older query cannot change the displayed results and that duplicate translated names remain distinguishable. Consider `Command` when reviewers have a demonstrated need to find actions across views. [Combobox async search](https://ui-sdk.dev/docs/react/components/combobox#async-search) · [Command](https://ui-sdk.dev/docs/react/components/command)

### Terrain inspection

Provide a `Toolbar` and a keyboard-operable DOM list for retained map or 3D features. Start with a prepared release that has a stable feature identity and a linked source. Selecting an item drives the viewer through its existing selection and overlay interface. Choosing a feature in 3D updates the same list selection. Test focus return from details, usable controls on touch, and correct selection after changing releases. Qualify the separate geographic viewer build if any shared preview module starts importing the SDK. [Toolbar](https://ui-sdk.dev/docs/react/components/toolbar) · [Terrain preview](apps/operator-ui/src/features/workspace/TerrainPreview.tsx) · [Geographic viewer entry](apps/operator-ui/geographic-viewer/main.tsx)

### Release lineage

Build a searchable tree over the existing lineage response. Start from a prepared member and let the reviewer find its source edition, input hash, retention information and rights. Use the recorded input-to-member links for every relationship. If branching warrants a graph, `createViewport` can provide pan and zoom for a 2D view over the same data. Keep the tree available for keyboard inspection and show an explicit status when a linkage is missing. [Lineage service](internal/geoenv/lineage.go) · [Environment Library](apps/operator-ui/src/features/workspace/EnvironmentLibrary.tsx) · [Canvas behaviors](https://ui-sdk.dev/docs/core/behaviors/canvas)

## Optional assistant integration

Start only after the human workflow is usable. The first product assistant can answer “Which retained versions had been delivered by this date?” using a typed, read-only query authorized by the existing workspace and release checks. Given a trusted response, return version IDs, delivery timestamps, the applied cutoff, and source coverage. Offer a suggested cutoff the reviewer can inspect and apply. For the pilot, use explicitly selected review data or a server-authorized summary and keep raw uploads out of the model context. [Agent integration guide](https://ui-sdk.dev/docs/agents/connect-an-agent)

For a later bridge experiment, `createAgent` exposes registered component state through `snapshot` and `query` and invokes supported methods through `act`. Review the read surface independently of `allow`, which checks requested actions. Explicitly declare the actions on custom primitives. Include only the controls and fields needed for the task, and validate the release and cutoff on the application side. A failed action can leave earlier steps applied. Design actions around reversible view state, and use EMAD’s server audit trail for persisted decisions. SDK history and staging are experimental and operate on UI values. [Bridge reference](https://ui-sdk.dev/docs/agents/connect-an-agent/reference) · [Permissions](https://ui-sdk.dev/docs/agents/connect-an-agent/permissions) · [History and undo](https://ui-sdk.dev/docs/agents/connect-an-agent/history-and-undo)

Evaluate WebMCP in a dedicated test view with public fixtures when supported browser builds are available. Chrome describes it as early preview, and UI SDK’s `registerTools` maps the bridge to the browser’s `document.modelContext` API. Verify exactly what a client can read, what each exposed action changes, and how the tools behave on workspace exit or browser configurations that lack the API. Use the normal in-app workflow as the reference for task completion and data access. [UI SDK WebMCP](https://ui-sdk.dev/docs/agents/connect-an-agent/webmcp) · [Chrome WebMCP guidance](https://developer.chrome.com/docs/modern-web-guidance/guides/webmcp/webmcp)
