import * as React from 'react';

import { DisclosureBody } from '@/shared/ui/DisclosureBody';

type CollapsibleContextValue = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The trigger's change: animated, unlike one the owner makes itself. */
  onToggleByUser: (open: boolean) => void;
  /** Whether `open` is what the user last asked for with the trigger. */
  openedOrClosedByUser: boolean;
};

const CollapsibleContext = React.createContext<CollapsibleContextValue | null>(null);

export function useCollapsible() {
  const ctx = React.useContext(CollapsibleContext);
  if (!ctx) throw new Error('Collapsible components must be used within <Collapsible>');
  return ctx;
}

type CollapsibleProps = {
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
} & React.HTMLAttributes<HTMLDivElement>;

/** Used by the chat module for collapsible tool output and by the shared Reasoning primitive. */
export const Collapsible = React.forwardRef<HTMLDivElement, CollapsibleProps>(
  ({ defaultOpen = false, open: controlledOpen, onOpenChange: controlledOnOpenChange, className, children, ...props }, ref) => {
    const [internalOpen, setInternalOpen] = React.useState(defaultOpen);
    const isControlled = controlledOpen !== undefined;
    const open = isControlled ? controlledOpen : internalOpen;
    const onOpenChange = React.useCallback(
      (next: boolean) => {
        if (!isControlled) setInternalOpen(next);
        controlledOnOpenChange?.(next);
      },
      [isControlled, controlledOnOpenChange]
    );

    // The open state the user last asked for with the trigger. The body
    // animates a change only when it lands on this, so a change its owner
    // makes by itself (a thinking block that opens while it streams and
    // closes when done) stays instant.
    const [userRequestedOpen, setUserRequestedOpen] = React.useState<boolean | null>(null);
    const onToggleByUser = React.useCallback(
      (next: boolean) => {
        setUserRequestedOpen(next);
        onOpenChange(next);
      },
      [onOpenChange]
    );
    const openedOrClosedByUser = open === userRequestedOpen;

    const value = React.useMemo(
      () => ({ open, onOpenChange, onToggleByUser, openedOrClosedByUser }),
      [open, onOpenChange, onToggleByUser, openedOrClosedByUser]
    );

    return (
      <CollapsibleContext.Provider value={value}>
        <div ref={ref} data-state={open ? 'open' : 'closed'} className={className} {...props}>
          {children}
        </div>
      </CollapsibleContext.Provider>
    );
  }
);
Collapsible.displayName = 'Collapsible';

/** Toggle slot of Collapsible, used by the chat module and the shared Reasoning primitive. */
export const CollapsibleTrigger = React.forwardRef<HTMLButtonElement, React.ButtonHTMLAttributes<HTMLButtonElement>>(
  ({ onClick, children, className, ...props }, ref) => {
    const { open, onToggleByUser } = useCollapsible();

    const handleClick = React.useCallback(
      (e: React.MouseEvent<HTMLButtonElement>) => {
        onToggleByUser(!open);
        onClick?.(e);
      },
      [open, onToggleByUser, onClick]
    );

    return (
      <button
        ref={ref}
        type="button"
        aria-expanded={open}
        data-state={open ? 'open' : 'closed'}
        onClick={handleClick}
        className={className}
        {...props}
      >
        {children}
      </button>
    );
  }
);
CollapsibleTrigger.displayName = 'CollapsibleTrigger';

/**
 * Body slot of Collapsible, used by the chat module and the shared Reasoning
 * primitive. A DisclosureBody that stays mounted while closed, so what it
 * holds keeps its state; it moves only when the trigger changed it.
 */
export const CollapsibleContent = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, children, ...props }, ref) => {
    const { open, openedOrClosedByUser } = useCollapsible();

    return (
      <DisclosureBody
        ref={ref}
        open={open}
        animate={openedOrClosedByUser}
        keepMounted
        data-state={open ? 'open' : 'closed'}
        className={className}
        {...props}
      >
        {children}
      </DisclosureBody>
    );
  }
);
CollapsibleContent.displayName = 'CollapsibleContent';
