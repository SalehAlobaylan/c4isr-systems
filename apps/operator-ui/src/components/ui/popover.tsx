import { Popover as BasePopover } from '@base-ui/react/popover'
import type { ReactElement, ReactNode } from 'react'

import { XIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

export interface PopoverProps {
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  modal?: boolean | 'trap-focus'
  children: ReactNode
}

/**
 * Anchored floating surface built on Base UI Popover. Handles Escape,
 * outside-press dismissal, focus restoration, and RTL placement automatically.
 */
export function Popover({ open, defaultOpen, onOpenChange, modal = false, children }: PopoverProps) {
  return (
    <BasePopover.Root
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange ? (next) => onOpenChange(next) : undefined}
      modal={modal}
    >
      {children}
    </BasePopover.Root>
  )
}

export interface PopoverTriggerProps {
  render?: ReactElement
  nativeButton?: boolean
  disabled?: boolean
  className?: string
  ariaLabel?: string
  children?: ReactNode
}

export function PopoverTrigger({
  render,
  nativeButton,
  disabled,
  className,
  ariaLabel,
  children,
}: PopoverTriggerProps) {
  return (
    <BasePopover.Trigger
      render={render as ReactElement<Record<string, unknown>> | undefined}
      nativeButton={nativeButton}
      disabled={disabled}
      aria-label={ariaLabel}
      className={className}
    >
      {children}
    </BasePopover.Trigger>
  )
}

export interface PopoverPopupProps {
  children: ReactNode
  side?: 'top' | 'right' | 'bottom' | 'left' | 'inline-start' | 'inline-end'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  collisionPadding?: number
  initialFocus?: BasePopover.Popup.Props['initialFocus']
  finalFocus?: BasePopover.Popup.Props['finalFocus']
  className?: string
}

export function PopoverPopup({
  children,
  side = 'bottom',
  align = 'start',
  sideOffset = 6,
  collisionPadding = 8,
  initialFocus,
  finalFocus,
  className,
}: PopoverPopupProps) {
  return (
    <BasePopover.Portal>
      <BasePopover.Positioner
        side={side}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className="z-[70]"
      >
        <BasePopover.Popup
          initialFocus={initialFocus}
          finalFocus={finalFocus}
          className={cn(
            'min-w-56 max-w-[min(92vw,400px)] rounded-[6px] border border-edge-strong bg-panel-raised p-4 text-[13px] leading-[18px] text-ink shadow-[var(--emad-shadow-float)] transition-opacity duration-[--emad-motion-base]',
            'data-[ending-style]:opacity-0 data-[starting-style]:opacity-0',
            className,
          )}
        >
          {children}
        </BasePopover.Popup>
      </BasePopover.Positioner>
    </BasePopover.Portal>
  )
}

export function PopoverTitle({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <BasePopover.Title className={cn('text-[14px] leading-5 font-semibold text-ink', className)}>
      {children}
    </BasePopover.Title>
  )
}

export function PopoverDescription({
  children,
  className,
}: {
  children: ReactNode
  className?: string
}) {
  return (
    <BasePopover.Description className={cn('text-[13px] leading-[18px] text-ink-muted', className)}>
      {children}
    </BasePopover.Description>
  )
}

export interface PopoverCloseProps {
  render?: ReactElement
  ariaLabel?: string
  className?: string
  children?: ReactNode
}

export function PopoverClose({
  render,
  ariaLabel = 'Close popover',
  className,
  children,
}: PopoverCloseProps) {
  if (!render && children === undefined) {
    return (
      <BasePopover.Close
        className={className}
        render={
          <Button variant="ghost" size="icon-sm" aria-label={ariaLabel}>
            <XIcon className="size-3.5" />
          </Button>
        }
      />
    )
  }

  return (
    <BasePopover.Close
      render={render as ReactElement<Record<string, unknown>> | undefined}
      aria-label={ariaLabel}
      className={className}
    >
      {children}
    </BasePopover.Close>
  )
}
