import { Combobox as BaseCombobox } from '@base-ui/react/combobox'

import { CheckIcon, ChevronDownIcon, XIcon } from '@/components/icons'
import { cn } from '@/lib/utils'

export interface ComboboxOption {
  value: string
  label: string
  disabled?: boolean
}

export interface ComboboxProps {
  value: string | null
  onValueChange: (value: string | null) => void
  options: ComboboxOption[]
  placeholder?: string
  emptyMessage?: string
  disabled?: boolean
  clearable?: boolean
  className?: string
  id?: string
  name?: string
  ariaLabel?: string
  ariaLabelledBy?: string
}

/**
 * Searchable single-select combobox aligned with EMAD's Alloy Pearl Select
 * surface. Uses logical spacing and `<bdi dir="auto">` so mixed English/Arabic
 * labels stay legible without Latin uppercasing or tracking (DESIGN.md §4.2).
 */
export function Combobox({
  value,
  onValueChange,
  options,
  placeholder = 'Filter or choose…',
  emptyMessage = 'No matching options.',
  disabled,
  clearable = true,
  className,
  id,
  name,
  ariaLabel,
  ariaLabelledBy,
}: ComboboxProps) {
  const selected = value == null ? null : (options.find((option) => option.value === value) ?? null)

  return (
    <BaseCombobox.Root
      items={options}
      value={selected}
      onValueChange={(next) => onValueChange(next ? next.value : null)}
      itemToStringLabel={(option) => option.label}
      itemToStringValue={(option) => option.value}
      isItemEqualToValue={(item, current) => item.value === current.value}
      disabled={disabled}
      name={name}
    >
      <BaseCombobox.InputGroup
        className={cn(
          'relative inline-flex h-9 w-full items-center rounded-[4px] border border-edge-strong bg-panel text-ink transition-colors',
          'hover:bg-panel-hover focus-within:border-[color:var(--emad-link)]',
          'has-[input:focus-visible]:outline has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-[color:var(--emad-focus-light)]',
          'data-[disabled]:cursor-not-allowed data-[disabled]:border-edge data-[disabled]:bg-[color:var(--emad-surface-raised)] data-[disabled]:text-[color:var(--emad-text-secondary)]',
          className,
        )}
      >
        <BaseCombobox.Input
          id={id}
          dir="auto"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          placeholder={placeholder}
          className={cn(
            'h-full min-w-0 flex-1 bg-transparent ps-3 pe-2 text-[13px] font-medium text-ink',
            'placeholder:text-[color:var(--emad-text-tertiary)] focus-visible:outline-none',
            'disabled:cursor-not-allowed disabled:text-[color:var(--emad-text-secondary)]',
          )}
        />
        <div className="flex shrink-0 items-center pe-1">
          {clearable ? (
            <BaseCombobox.Clear
              aria-label="Clear selection"
              className="inline-flex size-7 items-center justify-center rounded-[4px] text-ink-muted transition-colors hover:bg-panel-hover hover:text-ink disabled:pointer-events-none"
            >
              <XIcon className="size-3.5" />
            </BaseCombobox.Clear>
          ) : null}
          <BaseCombobox.Trigger
            aria-label="Toggle options"
            className="inline-flex size-7 items-center justify-center rounded-[4px] text-ink-muted transition-colors hover:bg-panel-hover hover:text-ink disabled:pointer-events-none"
          >
            <ChevronDownIcon className="size-3.5" />
          </BaseCombobox.Trigger>
        </div>
      </BaseCombobox.InputGroup>
      <BaseCombobox.Portal>
        <BaseCombobox.Positioner sideOffset={4} className="z-[70]">
          <BaseCombobox.Popup
            className={cn(
              'max-h-72 min-w-[var(--anchor-width)] overflow-y-auto rounded-[6px] border border-edge-strong bg-panel-raised py-1 shadow-[var(--emad-shadow-float)] transition-opacity duration-[--emad-motion-base]',
              'data-[ending-style]:opacity-0 data-[starting-style]:opacity-0',
            )}
          >
            <BaseCombobox.Empty className="px-3 py-2 text-[13px] text-ink-muted empty:p-0">
              {emptyMessage}
            </BaseCombobox.Empty>
            <BaseCombobox.List>
              {(option: ComboboxOption) => (
                <BaseCombobox.Item
                  key={option.value}
                  value={option}
                  disabled={option.disabled}
                  className={cn(
                    'relative flex cursor-default items-center gap-2 py-2 ps-7 pe-3 text-[13px] font-medium text-ink-muted select-none',
                    'data-[highlighted]:bg-panel-hover data-[highlighted]:text-ink',
                    'data-[selected]:font-semibold data-[selected]:text-ink',
                    'data-[disabled]:cursor-not-allowed data-[disabled]:text-[color:var(--emad-text-secondary)]',
                  )}
                >
                  <BaseCombobox.ItemIndicator className="absolute start-2 inline-flex items-center text-[color:var(--emad-link)]">
                    <CheckIcon className="size-3.5" />
                  </BaseCombobox.ItemIndicator>
                  <bdi dir="auto" className="min-w-0 truncate text-start">
                    {option.label}
                  </bdi>
                </BaseCombobox.Item>
              )}
            </BaseCombobox.List>
          </BaseCombobox.Popup>
        </BaseCombobox.Positioner>
      </BaseCombobox.Portal>
    </BaseCombobox.Root>
  )
}
