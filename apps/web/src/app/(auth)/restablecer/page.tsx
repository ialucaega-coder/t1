'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Eye, EyeOff, KeyRound, ShieldCheck, LinkIcon } from 'lucide-react';
import { authApi } from '@/lib/api/index';
import { passwordProblem, takeTokenFromHash } from '@/lib/password-policy';

// Prefijo del mensaje genérico que devuelve el backend ante CUALQUIER fallo del canje
// (token inexistente, usado, vencido, cuenta dada de baja...). No revela cuál fue.
const INVALID_PREFIX = 'El link para restablecer la contraseña no es válido';

export default function RestablecerPage() {
  // null = todavía leyendo la URL; '' = no había token.
  const [token, setToken] = useState<string | null>(null);
  const readRef = useRef<string | null>(null);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [done, setDone] = useState(false);
  const [loading, setLoading] = useState(false);

  // El token viaja en el fragmento: se lee una vez y se saca de la URL y del historial.
  useEffect(() => {
    if (readRef.current === null) readRef.current = takeTokenFromHash();
    setToken(readRef.current);
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!token) return;
    const problem = passwordProblem(password);
    if (problem) {
      setError(problem);
      return;
    }
    if (password !== confirm) {
      setError('Las contraseñas no coinciden.');
      return;
    }
    setLoading(true);
    try {
      await authApi.resetPassword(token, password);
      setDone(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (message.startsWith(INVALID_PREFIX)) setInvalid(true);
      else if (message === 'Validation failed') setError('La contraseña no cumple los requisitos.');
      else setError(message || 'No pudimos cambiar la contraseña. Probá de nuevo.');
    } finally {
      setLoading(false);
    }
  };

  if (token === null) return null;

  if (done) {
    return (
      <div className="w-full max-w-sm text-center">
        <div className="inline-flex items-center justify-center h-12 w-12 rounded-xl bg-emerald-500/10 mb-4">
          <ShieldCheck className="h-6 w-6 text-emerald-400" />
        </div>
        <h1 className="text-2xl font-bold text-white">Contraseña actualizada</h1>
        <p role="status" className="text-sm text-slate-400 mt-2">
          Cerramos todas tus sesiones abiertas por seguridad. Iniciá sesión con la contraseña nueva.
        </p>
        <Link href="/login" className="btn-primary w-full mt-6 inline-flex justify-center">
          Iniciar sesión
        </Link>
      </div>
    );
  }

  if (token === '' || invalid) {
    return (
      <div className="w-full max-w-sm text-center">
        <div className="inline-flex items-center justify-center h-12 w-12 rounded-xl bg-red-500/10 mb-4">
          <LinkIcon className="h-6 w-6 text-red-400" />
        </div>
        <h1 className="text-2xl font-bold text-white">Link no válido</h1>
        <p className="text-sm text-slate-400 mt-2">
          Este link no es válido o ya venció (dura 1 hora y se puede usar una sola vez). Pedí uno nuevo.
        </p>
        <Link href="/olvide-mi-clave" className="btn-primary w-full mt-6 inline-flex justify-center">
          Pedir un link nuevo
        </Link>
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
        <h1 className="text-2xl font-bold text-white">Elegí una contraseña nueva</h1>
        <p className="text-sm text-slate-400 mt-1">Al cambiarla se cierran todas tus sesiones abiertas</p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">
            {error}
          </div>
        )}
        <div>
          <label htmlFor="reset-password" className="text-xs text-slate-500 mb-1 block">Contraseña nueva</label>
          <div className="relative">
            <input
              id="reset-password"
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="input pr-10"
              placeholder="Mínimo 8 caracteres, con mayúscula y número"
              required
              minLength={8}
              maxLength={128}
              autoComplete="new-password"
            />
            <button
              type="button"
              onClick={() => setShowPassword(!showPassword)}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-white"
              aria-label={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
            >
              {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </div>
        <div>
          <label htmlFor="reset-confirm" className="text-xs text-slate-500 mb-1 block">Repetí la contraseña</label>
          <input
            id="reset-confirm"
            type={showPassword ? 'text' : 'password'}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            className="input"
            placeholder="Repetí la contraseña"
            required
            maxLength={128}
            autoComplete="new-password"
          />
        </div>
        <button type="submit" disabled={loading} className="btn-primary w-full disabled:opacity-50">
          {loading ? 'Guardando...' : 'Cambiar contraseña'}
        </button>
      </form>
    </div>
  );
}
