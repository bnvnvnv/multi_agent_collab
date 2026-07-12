import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export function focusTrapDestination(
  key: string,
  shiftKey: boolean,
  activeIndex: number,
  itemCount: number,
): number | null {
  if (key !== 'Tab' || itemCount === 0) return null;
  if (activeIndex < 0) return shiftKey ? itemCount - 1 : 0;
  if (shiftKey && activeIndex === 0) return itemCount - 1;
  if (!shiftKey && activeIndex === itemCount - 1) return 0;
  return null;
}

function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((element) => (
    element.getAttribute('aria-hidden') !== 'true'
    && element.tabIndex >= 0
    && element.getClientRects().length > 0
  ));
}

interface FocusContainmentOptions {
  active: boolean;
  containerRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  onEscape?: () => void;
  trapFocus?: boolean;
  restoreFocus?: boolean;
}

/** Keyboard containment shared by modal dialogs and non-modal drawers. */
export function useFocusContainment({
  active,
  containerRef,
  initialFocusRef,
  onEscape,
  trapFocus = true,
  restoreFocus = true,
}: FocusContainmentOptions): void {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    if (!active) return;

    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = window.requestAnimationFrame(() => {
      const container = containerRef.current;
      const target = initialFocusRef?.current ?? (container ? focusableElements(container)[0] : null) ?? container;
      target?.focus();
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && onEscapeRef.current) {
        event.preventDefault();
        onEscapeRef.current();
        return;
      }
      if (!trapFocus || event.key !== 'Tab') return;

      const container = containerRef.current;
      if (!container) return;
      const items = focusableElements(container);
      if (items.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }
      const activeIndex = items.indexOf(document.activeElement as HTMLElement);
      const destination = focusTrapDestination(event.key, event.shiftKey, activeIndex, items.length);
      if (destination === null) return;
      event.preventDefault();
      items[destination].focus();
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown);
      if (!restoreFocus || !previousFocus) return;
      window.requestAnimationFrame(() => {
        if (previousFocus.isConnected) previousFocus.focus();
      });
    };
  }, [active, containerRef, initialFocusRef, restoreFocus, trapFocus]);
}
