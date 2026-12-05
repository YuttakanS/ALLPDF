import React, { useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../i18n';

export interface PasswordDialogProps {
  /** Name of the protected file, if known */
  fileName: string | null;
  /** The last password tried was wrong */
  wrongPassword: boolean;
  /** A password is being checked */
  checking: boolean;
  onSubmit: (password: string) => void;
  onCancel: () => void;
  /** Files dropped anywhere on the dialog or its backdrop (H1b.1: they open as usual) */
  onDropFiles: (files: File[]) => void;
}

const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files');

/** Controls that can take focus inside the dialog, in tab order */
function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>('input, button, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')
  ).filter((el) => !(el as HTMLInputElement).disabled && el.getClientRects().length > 0);
}

/**
 * Phase 1H / H1b: asks for the password of a protected PDF. Loaded lazily (App uses
 * React.lazy), so it costs nothing until a protected file is opened.
 *
 * The password lives only in this component's input state while the dialog is open.
 * It is handed to `onSubmit` and then cleared; it is never stored anywhere else.
 *
 * H1b.1: the dialog is modal for the keyboard too. Tab and Shift+Tab stay inside it,
 * and when it closes, focus goes back to the control that had it before. Its backdrop
 * covers the whole window, so it is also where a file dropped meanwhile lands; the
 * dialog hands such files on (a new file replaces the one that asked for a password).
 */
export const PasswordDialog: React.FC<PasswordDialogProps> = ({
  fileName,
  wrongPassword,
  checking,
  onSubmit,
  onCancel,
  onDropFiles,
}) => {
  const { t } = useI18n();
  const [password, setPassword] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // The focused control before the dialog opened. Read during the first render:
  // autoFocus moves focus to the password field before any effect runs.
  const [returnFocusTo] = useState(() =>
    typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)
  );
  const ids = useId();
  const titleId = `${ids}-title`;
  const descId = `${ids}-desc`;
  const errorId = `${ids}-error`;
  const inputId = `${ids}-input`;

  // Focus the password field when the dialog opens and after a wrong password. While a
  // password is checked the field is disabled, so the dialog itself keeps the focus.
  useEffect(() => {
    if (!checking) inputRef.current?.focus();
    else dialogRef.current?.focus();
  }, [checking, wrongPassword]);

  // Give focus back when the dialog closes (if that control is still on the page)
  useEffect(
    () => () => {
      if (returnFocusTo && returnFocusTo !== document.body && returnFocusTo.isConnected) {
        returnFocusTo.focus();
      }
    },
    [returnFocusTo]
  );

  // Escape cancels, also while focus is outside the dialog (e.g. during a check).
  // Tab and Shift+Tab wrap around inside the dialog.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
        return;
      }
      const dialog = dialogRef.current;
      if (e.key !== 'Tab' || !dialog) return;
      const items = focusableIn(dialog);
      const at = items.indexOf(document.activeElement as HTMLElement);
      let next: HTMLElement | null = null;
      if (items.length === 0) next = dialog;
      else if (e.shiftKey && at <= 0) next = items[items.length - 1] ?? null;
      else if (!e.shiftKey && (at === -1 || at === items.length - 1)) next = items[0] ?? null;
      if (next) {
        e.preventDefault();
        next.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (checking || password.length === 0) return;
    const value = password;
    setPassword('');
    onSubmit(value);
  };

  return (
    <div
      data-testid="password-dialog-backdrop"
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDrop={(e) => {
        const files = Array.from(e.dataTransfer.files);
        if (files.length === 0) return;
        e.preventDefault();
        onDropFiles(files);
      }}
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.45)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1100,
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        data-testid="password-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        style={{
          backgroundColor: '#ffffff',
          borderRadius: '8px',
          boxShadow: '0 8px 24px rgba(0,0,0,0.25)',
          padding: '20px 24px',
          width: 'min(420px, calc(100vw - 32px))',
          outline: 'none',
        }}
      >
        <h2 id={titleId} style={{ margin: '0 0 8px', fontSize: '1.1rem' }}>
          {t('password.title')}
        </h2>
        <p id={descId} style={{ margin: '0 0 16px', color: '#3c4043', wordBreak: 'break-word' }}>
          {fileName ? t('password.description', { name: fileName }) : t('password.descriptionNoName')}
        </p>
        <form onSubmit={submit}>
          <label htmlFor={inputId} style={{ display: 'block', fontWeight: 500, marginBottom: '4px' }}>
            {t('password.label')}
          </label>
          <input
            ref={inputRef}
            id={inputId}
            data-testid="password-input"
            type="password"
            autoComplete="new-password"
            autoFocus
            value={password}
            disabled={checking}
            aria-invalid={wrongPassword}
            aria-describedby={wrongPassword ? errorId : undefined}
            onChange={(e) => setPassword(e.target.value)}
            style={{
              width: '100%',
              boxSizing: 'border-box',
              padding: '6px 8px',
              fontSize: '1rem',
              border: `1px solid ${wrongPassword ? '#d93025' : '#dadce0'}`,
              borderRadius: '4px',
            }}
          />
          <div aria-live="polite" style={{ minHeight: '1.4em', marginTop: '6px', fontSize: '0.85rem' }}>
            {wrongPassword && !checking && (
              <span id={errorId} data-testid="password-error" role="alert" style={{ color: '#d93025' }}>
                {t('error.WrongPassword')}
              </span>
            )}
            {checking && <span style={{ color: '#5f6368' }}>{t('password.checking')}</span>}
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '12px' }}>
            <button
              type="button"
              data-testid="password-cancel"
              onClick={onCancel}
              style={{ padding: '6px 14px', borderRadius: '4px', border: '1px solid #dadce0', background: '#fff' }}
            >
              {t('password.cancel')}
            </button>
            <button
              type="submit"
              data-testid="password-submit"
              disabled={checking || password.length === 0}
              style={{
                padding: '6px 14px',
                borderRadius: '4px',
                border: 'none',
                background: '#1a73e8',
                color: '#fff',
                opacity: checking || password.length === 0 ? 0.6 : 1,
              }}
            >
              {t('password.submit')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default PasswordDialog;
