import { Slider as BaseSlider } from '@base-ui/react/slider'

import { cn } from '@/lib/utils'

export interface SliderProps {
  /** Controlled numeric value. */
  value?: number
  /** Initial numeric value when uncontrolled. */
  defaultValue?: number
  /** Minimum value. Should be strictly less than `max`. */
  min?: number
  /** Maximum value. Should be strictly greater than `min`. */
  max?: number
  /** Step increment for keyboard and pointer updates. */
  step?: number
  /** Step increment for PageUp/PageDown and Shift+Arrow keys. */
  largeStep?: number
  disabled?: boolean
  id?: string
  name?: string
  ariaLabel?: string
  ariaLabelledBy?: string
  ariaDescribedBy?: string
  /** Formats the accessible `aria-valuetext` for screen readers. */
  getAriaValueText?: (value: number, formattedValue: string) => string
  /** Fires on every draft change (keyboard, drag, or track press). */
  onValueChange?: (value: number) => void
  /** Fires when an interaction commits a new value. */
  onValueCommitted?: (value: number) => void
  className?: string
}

/**
 * Continuous or discrete range slider built on Base UI Slider.
 *
 * Keyboard, pointer, touch, and RTL direction (via `<DirectionProvider>`) are
 * handled by Base UI. Uses Alloy Pearl control borders and `--emad-link` for
 * the analytical track fill so status colours and brand lime stay separate
 * (DESIGN.md §2.3, §3.1).
 */
export function Slider({
  value,
  defaultValue,
  min = 0,
  max = 100,
  step = 1,
  largeStep,
  disabled,
  id,
  name,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  getAriaValueText,
  onValueChange,
  onValueCommitted,
  className,
}: SliderProps) {
  return (
    <BaseSlider.Root<number>
      value={value}
      defaultValue={defaultValue}
      min={min}
      max={max}
      step={step}
      largeStep={largeStep}
      disabled={disabled}
      id={id}
      name={name}
      aria-labelledby={ariaLabelledBy}
      onValueChange={onValueChange ? (next) => onValueChange(next) : undefined}
      onValueCommitted={onValueCommitted ? (next) => onValueCommitted(next) : undefined}
      className={cn('relative flex w-full flex-col select-none', className)}
    >
      <BaseSlider.Control
        className={cn(
          'flex h-9 w-full cursor-pointer touch-none items-center px-2 select-none',
          'data-[disabled]:cursor-not-allowed',
        )}
      >
        <BaseSlider.Track
          className={cn(
            'h-1.5 w-full rounded-full border border-edge-strong bg-[color:var(--emad-surface-inset)]',
            'data-[disabled]:border-edge data-[disabled]:bg-[color:var(--emad-surface-raised)]',
          )}
        >
          <BaseSlider.Indicator
            className={cn(
              'rounded-full bg-[color:var(--emad-link)] transition-[background-color] duration-[--emad-motion-fast]',
              'data-[disabled]:bg-[color:var(--emad-border-control)]',
            )}
          />
          <BaseSlider.Thumb
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            aria-describedby={ariaDescribedBy}
            getAriaValueText={
              getAriaValueText
                ? (formattedValue, thumbValue) => getAriaValueText(thumbValue, formattedValue)
                : undefined
            }
            className={cn(
              'size-4 rounded-full border-2 border-[color:var(--emad-link)] bg-panel shadow-[var(--emad-shadow-control)] transition-colors duration-[--emad-motion-fast]',
              'hover:bg-panel-hover',
              'data-[dragging]:border-[color:var(--emad-industrial-graphite)] data-[dragging]:bg-[color:var(--emad-surface-selected)]',
              'has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[color:var(--emad-focus-light)]',
              'data-[disabled]:border-edge-strong data-[disabled]:bg-[color:var(--emad-surface-raised)] data-[disabled]:shadow-none',
            )}
          />
        </BaseSlider.Track>
      </BaseSlider.Control>
    </BaseSlider.Root>
  )
}
