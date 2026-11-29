import { Toolbar as BaseToolbar } from '@base-ui/react/toolbar'
import type { ButtonHTMLAttributes, ReactElement, ReactNode } from 'react'

import { buttonClasses, type ButtonSize, type ButtonVariant } from '@/components/ui/button'
import { cn } from '@/lib/utils'

export interface ToolbarProps {
  orientation?: 'horizontal' | 'vertical'
  disabled?: boolean
  loopFocus?: boolean
  ariaLabel?: string
  ariaLabelledBy?: string
  className?: string
  children: ReactNode
}

/**
 * Roving-tabindex control strip built on Base UI Toolbar. Arrow keys navigate
 * controls in reading order (honouring `<DirectionProvider>` for RTL).
 */
export function Toolbar({
  orientation = 'horizontal',
  disabled,
  loopFocus = true,
  ariaLabel,
  ariaLabelledBy,
  className,
  children,
}: ToolbarProps) {
  return (
    <BaseToolbar.Root
      orientation={orientation}
      disabled={disabled}
      loopFocus={loopFocus}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className={cn(
        'inline-flex items-center gap-1 rounded-[4px] border border-edge-strong bg-panel p-1 text-ink',
        orientation === 'vertical' ? 'flex-col items-stretch' : 'flex-row flex-wrap',
        className,
      )}
    >
      {children}
    </BaseToolbar.Root>
  )
}

export interface ToolbarGroupProps {
  disabled?: boolean
  ariaLabel?: string
  className?: string
  children: ReactNode
}

export function ToolbarGroup({ disabled, ariaLabel, className, children }: ToolbarGroupProps) {
  return (
    <BaseToolbar.Group
      disabled={disabled}
      aria-label={ariaLabel}
      className={cn(
        'inline-flex items-center gap-1',
        'data-[orientation=vertical]:flex-col data-[orientation=vertical]:items-stretch',
        className,
      )}
    >
      {children}
    </BaseToolbar.Group>
  )
}

export interface ToolbarButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className'> {
  variant?: ButtonVariant
  size?: ButtonSize
  pressed?: boolean
  focusableWhenDisabled?: boolean
  render?: ReactElement
  className?: string
}

export function ToolbarButton({
  variant = 'ghost',
  size = 'sm',
  pressed,
  focusableWhenDisabled = true,
  render,
  className,
  type = 'button',
  ...props
}: ToolbarButtonProps) {
  return (
    <BaseToolbar.Button
      type={type}
      aria-pressed={pressed}
      focusableWhenDisabled={focusableWhenDisabled}
      render={render as ReactElement<Record<string, unknown>> | undefined}
      className={cn(
        buttonClasses({ variant, size }),
        'aria-[pressed=true]:border-edge-strong aria-[pressed=true]:bg-[color:var(--emad-surface-selected)] aria-[pressed=true]:text-ink',
        className,
      )}
      {...props}
    />
  )
}

export interface ToolbarSeparatorProps {
  orientation?: 'horizontal' | 'vertical'
  className?: string
}

export function ToolbarSeparator({ orientation, className }: ToolbarSeparatorProps) {
  return (
    <BaseToolbar.Separator
      orientation={orientation}
      className={cn(
        'shrink-0 bg-[color:var(--emad-border-subtle-soft)]',
        'data-[orientation=vertical]:mx-1 data-[orientation=vertical]:h-5 data-[orientation=vertical]:w-px',
        'data-[orientation=horizontal]:my-1 data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full',
        className,
      )}
    />
  )
}
