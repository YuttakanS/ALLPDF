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
}

/**
 * Phase 1H / H1b: asks for the password of a protected PDF. Loaded lazily (App uses
 * React.lazy), so it costs nothing until a protected file is opened.
 *
 * The password lives only in this component's input state while the dialog is open.
 * It is handed to `onSubmit` and then cleared; it is never stored anywhere else.
 */
export const PasswordDialog: React.FC<PasswordDialogProps> = ({
  fileName,
  wrongPassword,
  checking,
  onSubmit,
  onCancel,
}) => {
  const { t } = useI18n();
  const [password, setPassword] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const ids = useId();
  const titleId = `${ids}-title`;
  const descId = `${ids}-desc`;
  const errorId = `${ids}-error`;
  const inputId = `${ids}-input`;

  // Focus the password field when the dialog opens and after a wrong password
  useEffect(() => {
    if (!checking) inputRef.current?.focus();
  }, [checking, wrongPassword]);

  // Escape cancels, also while focus is outside the dialog (e.g. during a check)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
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
            autoComplete="off"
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
