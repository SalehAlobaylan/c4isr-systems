import { Dialog } from '@/components/ui/dialog'

interface MapShortcutsDialogProps {
  open: boolean
  onClose: () => void
}

const SHORTCUT_GROUPS: Array<{ title: string; items: Array<[string, string]> }> = [
  {
    title: 'Navigation & Search',
    items: [
      ['/ or Ctrl+K', 'Focus Omnibox (place, coords, callsign, >command)'],
      ['F', 'Toggle Focus Map (hide/restore panels & rail)'],
      ['[', 'Collapse or reopen the active left drawer'],
      ['Esc', 'Close active menu, popover, selection, or drawer'],
    ],
  },
  {
    title: 'Intel Panels & Workbenches',
    items: [
      ['L', 'Toggle Map Layers & Basemap'],
      ['R or B', 'Toggle Scoped Records & Data Radar'],
      ['C', 'Toggle Coverage & Smart Fetch'],
      ['I', 'Toggle Investigations & Citations'],
      ['T', 'Toggle Spatial Tools (Measure, Draw, Buffer)'],
      ['V', 'Toggle Saved Views & Shareable Links'],
      ['?', 'Show or hide this shortcuts guide'],
    ],
  },
  {
    title: 'Map Lenses & 3D Views',
    items: [
      ['E', 'Toggle Iso-Exposure Probe (click map to pin/unpin)'],
      ['O', 'Toggle Outage Rerouting & C2 corridor graph'],
      ['G', 'Toggle 3D Globe / flat Mercator projection'],
      ['Intel | Sim rail', 'Switch the left rail between live Intel and synthetic Simulation panels'],
    ],
  },
  {
    title: 'Canvas Interactions',
    items: [
      ['Hover feature', 'Inspect telemetry tooltip without selecting'],
      ['Right-click map', 'Copy coords, measure, buffer, probe exposure, outage, 3D cutout, deconstruct'],
    ],
  },
]

export function MapShortcutsDialog({ open, onClose }: MapShortcutsDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      title="Map keyboard shortcuts"
      description="Shortcuts pause automatically while typing in inputs or dialogs."
      wide
    >
      <div className="map-shortcuts-body !p-0">
        {SHORTCUT_GROUPS.map((group) => (
          <section key={group.title} className="map-shortcuts-group">
            <h3>{group.title}</h3>
            <dl>
              {group.items.map(([keyCombo, desc]) => (
                <div key={keyCombo} className="map-shortcuts-row">
                  <dt>
                    <kbd>{keyCombo}</kbd>
                  </dt>
                  <dd>{desc}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  )
}
