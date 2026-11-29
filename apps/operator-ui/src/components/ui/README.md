# EMAD Operator UI Primitives (`src/components/ui`)

Authoritative UI wrappers for `@c4isr/operator-ui`. Every interactive overlay or composite widget builds on **`@base-ui/react`** (`1.x`), styled with **EMAD Alloy Pearl, Balanced** tokens from [`DESIGN.md`](../../../../../DESIGN.md) and [`src/styles/tokens.css`](../../styles/tokens.css).

## Wrapper Catalog

### Base UI (`@base-ui/react`) Primitives
| File | Exports | Purpose & Layer |
| --- | --- | --- |
| `combobox.tsx` | `Combobox`, `ComboboxProps`, `ComboboxOption` | Filterable single-select (`z-[70]` portal, bidi-safe `<bdi dir="auto">`). |
| `dialog.tsx` | `Dialog`, `DialogProps` | Modal dialog with focus trap, backdrop scrim, and `Escape` dismissal (`z-50`). |
| `menu.tsx` | `Menu`, `MenuProps`, `MenuAction` | Action dropdown with keyboard hints and destructive tone (`z-[70]` portal). |
| `popover.tsx` | `Popover`, `PopoverTrigger`, `PopoverPopup`, `PopoverTitle`, `PopoverDescription`, `PopoverClose` | Anchored floating panel (`z-[70]` portal, outside-press & `Escape` handling). |
| `select.tsx` | `Select`, `SelectProps`, `SelectOption` | Filter/choice dropdown (`z-[70]` portal). |
| `separator.tsx` | `Separator`, `SeparatorProps` | Decorative horizontal/vertical hairline divider. |
| `sheet.tsx` | `Sheet`, `SheetProps` | Left/right slide-over drawer built on `@base-ui/react/dialog` (`z-50`). |
| `slider.tsx` | `Slider`, `SliderProps` | Continuous/discrete range control (keyboard, pointer, touch, RTL). |
| `tabs.tsx` | `Tabs`, `TabsList`, `TabsTab`, `TabsPanel` | Tabbed panel navigation with roving focus. |
| `toolbar.tsx` | `Toolbar`, `ToolbarButton`, `ToolbarGroup`, `ToolbarSeparator` | Roving-tabindex control strip matching `Button` variants. |
| `tooltip.tsx` | `Tooltip`, `TooltipProps` | Supplemental hover/focus hint (`z-[80]` portal); never hold essential info here. |

### Native & Styled Primitives
| File | Exports | Purpose |
| --- | --- | --- |
| `badge.tsx` | `Badge`, `BadgeProps`, `BadgeVariant` | Neutral kind/source tag (use `components/shared/badges.tsx` for operational statuses). |
| `button.tsx` | `Button`, `ButtonProps`, `buttonClasses` | Native `<button>` variants (`default`, `primary`, `secondary`, `outline`, `ghost`, `signature`, `destructive`, `success`). |
| `card.tsx` | `Card`, `CardHeader`, `CardTitle`, `CardDescription`, `CardContent`, `CardFooter` | Flat panel container with subtle structural borders. |
| `input.tsx` | `Input`, `InputProps` | Native `<input>` with 3:1 control border and `aria-invalid` cue. |
| `label.tsx` | `Label` | Form `<label>` (placeholders are never a substitute for labels). |
| `skeleton.tsx` | `Skeleton` | Flat neutral loading block (no pulse/shimmer motion). |
| `table.tsx` | `TableWrapper`, `Table`, `TableHeader`, `TableBody`, `TableFooter`, `TableRow`, `TableHead`, `TableCell`, `TableCaption` | Dense tabular-nums comparison table. |
| `toast.tsx` | `ToastViewport` | Accessible `role="status"` notification stack (`z-[90]`, backed by `@/stores/toasts`). |

## When to Use Base UI vs. Native HTML
- **Use a Base UI wrapper** (or add a new one here around `@base-ui/react/*`) for any dialog, popover, dropdown, combobox, slider, tablist, toolbar, or tooltip. Do **not** hand-roll global `pointerdown`/`keydown`/`Escape` listeners, focus traps, or portal positioning.
- **Do not add competing headless UI libraries** (Radix, Headless UI, Ariakit, `@ui-sdk/*`). Keep `@base-ui/react` as the single headless primitive layer.
- **Keep native HTML** (`<button>`, `<input>`, `<details>`, `<ol>`) when browser semantics already cover the interaction cleanly without floating layers or composite roving focus.

## RTL & Bidirectional Text (`<DirectionProvider>`)
- [`src/main.tsx`](../../main.tsx) wraps the root tree in `@base-ui/react/direction-provider` (`RootDirectionProvider`), observing `document.documentElement.dir` via `MutationObserver`.
- Base UI sliders, tabs, toolbars, and floating popups automatically invert arrow-key navigation and inline placement in RTL.
- Use CSS logical properties (`ps-*`, `pe-*`, `start-*`, `text-start`) in wrappers, wrap mixed-direction names/IDs in `<bdi dir="auto">`, and never apply `uppercase` or wide letter-spacing to Arabic copy.

## Alloy Pearl, Balanced Tokens & Classes
- `src/styles/tokens.css` is the single colour authority (no hardcoded hex values, no light/dark switch).
- Prefer Tailwind role utilities (`bg-panel`, `bg-panel-raised`, `border-edge`, `border-edge-strong`, `text-ink`, `text-ink-muted`) and `--emad-*` tokens (`--emad-link`, `--emad-focus-light`, `--emad-surface-*`, `--emad-status-*`).
- Reserve `--emad-energized-lime` strictly for rare brand accents on graphite — never for operational status, selection, or warnings.
- Match workspace-level semantic classes where appropriate: `ux-panel` for feature sections, `ux-button` for workspace action bars, and `atlas-field` for map/workspace form inputs.

## Adding a New Wrapper
1. Import from `@base-ui/react/<primitive>` (never `@base-ui-components/react/*`) and expose concise typed props in `src/components/ui/<name>.tsx`.
2. Style with Alloy Pearl tokens, `border-edge-strong` for actionable boundaries, and `--emad-focus-light` focus rings; portal floating popups at `z-[70]` (tooltips `z-[80]`, toasts `z-[90]`).
3. Verify keyboard navigation, screen-reader labels (`aria-label`/`aria-labelledby`), and RTL mirroring before adding the file to the catalog above.
