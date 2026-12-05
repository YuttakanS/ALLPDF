import { useEffect, useRef, type RefObject } from 'react';

/** Controls that can take focus inside `root`, in tab order */
export function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'input, button, select, textarea, a[href], [tabindex]:not([tabindex="-1"])'
    )
  ).filter((el) => !(el as HTMLInputElement).disabled && el.getClientRects().length > 0);
}

/** Open dialogs, oldest first. Only the newest one answers the keyboard. */
const openDialogs: object[] = [];

/**
 * Phase 1H / H4: what makes a dialog modal for the keyboard (H1b.1 had this in the
 * password dialog only; the split and help dialogs use it too now).
 *  - Escape closes it, also when focus is outside the dialog.
 *  - Tab and Shift+Tab stay inside it and wrap around.
 *  - When it opens, focus moves into it (the first control, or the dialog itself),
 *    unless something inside has the focus already.
 *  - When it closes, focus goes back to the control that had it before, if that
 *    control is still on the page.
 * The dialog element needs `tabIndex={-1}` so it can hold the focus when none of its
 * controls can.
 */
export function useModalDialog(
  dialogRef: RefObject<HTMLElement | null>,
  open: boolean,
  onClose: () => void
): void {
  // The focused control before the dialog opened. Read while rendering: a control
  // with autoFocus takes the focus before any effect runs.
  const returnTo = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current && typeof document !== 'undefined') {
    returnTo.current = document.activeElement as HTMLElement | null;
  }
  wasOpen.current = open;

  useEffect(() => {
    if (!open) return;
    const token = {};
    openDialogs.push(token);
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      (focusableIn(dialog)[0] ?? dialog).focus();
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (openDialogs[openDialogs.length - 1] !== token) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      const root = dialogRef.current;
      if (e.key !== 'Tab' || !root) return;
      const items = focusableIn(root);
      const at = items.indexOf(document.activeElement as HTMLElement);
      let next: HTMLElement | null = null;
      if (items.length === 0) next = root;
      else if (e.shiftKey && at <= 0) next = items[items.length - 1] ?? null;
      else if (!e.shiftKey && (at === -1 || at === items.length - 1)) next = items[0] ?? null;
      if (next) {
        e.preventDefault();
        next.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      openDialogs.splice(openDialogs.indexOf(token), 1);
    };
  }, [dialogRef, open, onClose]);

  // Give the focus back when the dialog closes. Its own effect, so a new `onClose`
  // function alone (the effect above runs again) does not move the focus.
  useEffect(() => {
    if (!open) return;
    return () => {
      const target = returnTo.current;
      if (target && target !== document.body && target.isConnected) target.focus();
    };
  }, [open]);
}
