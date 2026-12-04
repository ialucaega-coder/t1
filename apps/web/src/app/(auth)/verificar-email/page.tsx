'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Loader2, MailCheck, MailX } from 'lucide-react';
import { authApi } from '@/lib/api/index';
import { useAuth } from '@/lib/auth-context';
import { takeTokenFromHash } from '@/lib/password-policy';

type Status = 'reading' | 'verifying' | 'ok' | 'invalid' | 'error';

/**
 * Canje del link de verificación: lee el token del fragmento (y lo saca de la URL) y lo
 * canjea UNA sola vez (guard por ref: en desarrollo React monta dos veces). No requiere
 * sesión: el link puede abrirse en otro navegador.
 */
export default function VerificarEmailPage() {
  const { isAuthenticated, markEmailVerified } = useAuth();
  const [status, setStatus] = useState<Status>('reading');
  const [errorMessage, setErrorMessage] = useState('');
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    const token = takeTokenFromHash();
    if (!token) {
      setStatus('invalid');
      return;
    }
    setStatus('verifying');
    authApi
      .verifyEmail(token)
      .then(() => {
        markEmailVerified();
        setStatus('ok');
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : '';
        if (message.startsWith('El link de verificación no es válido') || message === 'Validation failed') {
          setStatus('invalid');
        } else {
          setErrorMessage(message || 'No pudimos verificar tu email. Probá de nuevo.');
          setStatus('error');
        }
      });
    // markEmailVerified es estable a los fines de este efecto de una sola vez.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const next = isAuthenticated ? { href: '/dashboard', label: 'Ir al panel' } : { href: '/login', label: 'Iniciar sesión' };

  if (status === 'reading' || status === 'verifying') {
    return (
      <div className="w-full max-w-sm text-center" aria-busy="true">
        <Loader2 className="h-8 w-8 text-brand-400 animate-spin mx-auto mb-4" />
        <p className="text-sm text-slate-400">Verificando tu email...</p>
      </div>
    );
  }

  if (status === 'ok') {
    return (
      <div className="w-full max-w-sm text-center">
        <div className="inline-flex items-center justify-center h-12 w-12 rounded-xl bg-emerald-500/10 mb-4">
          <MailCheck className="h-6 w-6 text-emerald-400" />
        </div>
        <h1 className="text-2xl font-bold text-white">¡Email verificado!</h1>
        <p role="status" className="text-sm text-slate-400 mt-2">Gracias por confirmar tu email.</p>
        <Link href={next.href} className="btn-primary w-full mt-6 inline-flex justify-center">
          {next.label}
        </Link>
      </div>
    );
  }

  return (
    <div className="w-full max-w-sm text-center">
      <div className="inline-flex items-center justify-center h-12 w-12 rounded-xl bg-red-500/10 mb-4">
        <MailX className="h-6 w-6 text-red-400" />
      </div>
      <h1 className="text-2xl font-bold text-white">
        {status === 'invalid' ? 'Link no válido' : 'No pudimos verificar tu email'}
      </h1>
      <p role="alert" className="text-sm text-slate-400 mt-2">
        {status === 'invalid'
          ? 'Este link no es válido o ya venció (dura 48 horas y se puede usar una sola vez). Podés pedir uno nuevo desde el aviso del panel.'
          : errorMessage}
      </p>
      <Link href={next.href} className="btn-primary w-full mt-6 inline-flex justify-center">
        {next.label}
      </Link>
    </div>
  );
}
