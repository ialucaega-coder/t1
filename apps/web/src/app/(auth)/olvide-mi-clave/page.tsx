'use client';

import { useState } from 'react';
import Link from 'next/link';
import { KeyRound, MailCheck } from 'lucide-react';
import { authApi } from '@/lib/api/index';

// Mismo texto pase lo que pase: no revela si el email tiene cuenta (la API tampoco).
const SENT_MESSAGE =
  'Si el email corresponde a una cuenta, en unos minutos te llega un link para restablecer la contraseña. Revisá también la carpeta de spam.';

export default function OlvideMiClavePage() {
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await authApi.forgotPassword(email.trim());
      setSent(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      setError(message === 'Validation failed' ? 'Ingresá un email válido.' : message || 'No pudimos enviar el pedido. Probá de nuevo.');
    } finally {
      setLoading(false);
    }
  };

  if (sent) {
    return (
      <div className="w-full max-w-sm text-center">
        <div className="inline-flex items-center justify-center h-12 w-12 rounded-xl bg-brand-500/20 mb-4">
          <MailCheck className="h-6 w-6 text-brand-400" />
        </div>
        <h1 className="text-2xl font-bold text-white">Revisá tu email</h1>
        <p role="status" className="text-sm text-slate-400 mt-2">{SENT_MESSAGE}</p>
        <p className="text-xs text-slate-500 mt-3">El link vence en 1 hora y se puede usar una sola vez.</p>
        <p className="text-sm text-slate-500 mt-6">
          <Link href="/login" className="text-brand-400 hover:text-brand-300">
            Volver a iniciar sesión
          </Link>
        </p>
      </div>
    );
  }

  return (
    <div className="w-full max-w-sm">
      <div className="text-center mb-8">
        <div className="inline-flex items-center justify-center h-12 w-12 rounded-xl bg-brand-500/20 mb-4">
          <KeyRound className="h-6 w-6 text-brand-400" />
        </div>
        <h1 className="text-2xl font-bold text-white">¿Olvidaste tu contraseña?</h1>
        <p className="text-sm text-slate-400 mt-1">Ingresá tu email y te mandamos un link para elegir una nueva</p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">
            {error}
          </div>
        )}
        <div>
          <label htmlFor="forgot-email" className="text-xs text-slate-500 mb-1 block">Email</label>
          <input
            id="forgot-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="input"
            placeholder="tu@email.com"
            required
            maxLength={254}
            autoComplete="email"
          />
        </div>
        <button type="submit" disabled={loading} className="btn-primary w-full disabled:opacity-50">
          {loading ? 'Enviando...' : 'Enviarme el link'}
        </button>
      </form>

      <p className="text-sm text-slate-500 text-center mt-6">
        ¿Te acordaste?{' '}
        <Link href="/login" className="text-brand-400 hover:text-brand-300">
          Iniciar sesión
        </Link>
      </p>
    </div>
  );
}
