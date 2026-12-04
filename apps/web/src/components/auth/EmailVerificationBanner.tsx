'use client';

import { useEffect, useState } from 'react';
import { MailWarning, X } from 'lucide-react';
import { useAuth } from '@/lib/auth-context';

const DISMISS_KEY = 'email-verification-banner-dismissed';

function readDismissed(userId: string): boolean {
  try {
    return window.sessionStorage.getItem(`${DISMISS_KEY}:${userId}`) === '1';
  } catch {
    return false;
  }
}

function saveDismissed(userId: string): void {
  try {
    window.sessionStorage.setItem(`${DISMISS_KEY}:${userId}`, '1');
  } catch {
    /* sin storage: se oculta solo en esta vista */
  }
}

/**
 * Aviso NO bloqueante de "confirmá tu email" para quien se registró y todavía no verificó.
 * Se puede descartar (vuelve en la próxima sesión del navegador) y reenviar el mail.
 * Las cuentas previas a la verificación nunca lo ven (el backend responde false).
 */
export function EmailVerificationBanner() {
  const { user, emailVerificationPending, resendVerification } = useAuth();
  const [dismissed, setDismissed] = useState(false);
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (user) setDismissed(readDismissed(user.id));
  }, [user]);

  if (!user || !emailVerificationPending || dismissed) return null;

  const handleResend = async () => {
    setSending(true);
    setFeedback(null);
    try {
      const { sent } = await resendVerification();
      setFeedback(
        sent
          ? { kind: 'ok', text: `Te mandamos un link nuevo a ${user.email}.` }
          : { kind: 'error', text: 'No pudimos enviar el mail ahora. Probá de nuevo en un rato.' },
      );
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'No pudimos enviar el mail.' });
    } finally {
      setSending(false);
    }
  };

  const handleDismiss = () => {
    saveDismissed(user.id);
    setDismissed(true);
  };

  return (
    <div
      role="region"
      aria-label="Verificación de email"
      className="mb-4 flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm"
    >
      <MailWarning className="h-4 w-4 text-amber-400 mt-0.5 shrink-0" aria-hidden="true" />
      <div className="flex-1 min-w-0">
        <p className="text-slate-200">
          Confirmá tu email <strong className="break-all">{user.email}</strong> con el link que te mandamos. Así podés
          recuperar tu cuenta si olvidás la contraseña.
        </p>
        {feedback && (
          <p role="status" className={`mt-1 text-xs ${feedback.kind === 'ok' ? 'text-emerald-400' : 'text-red-400'}`}>
            {feedback.text}
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={handleResend}
        disabled={sending}
        className="shrink-0 text-xs font-medium text-amber-300 hover:text-amber-200 disabled:opacity-50"
      >
        {sending ? 'Enviando...' : 'Reenviar'}
      </button>
      <button
        type="button"
        onClick={handleDismiss}
        aria-label="Descartar aviso"
        className="shrink-0 text-slate-400 hover:text-white"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
