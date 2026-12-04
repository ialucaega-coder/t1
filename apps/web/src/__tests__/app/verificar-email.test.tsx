/**
 * /verificar-email: canjea el token del fragmento UNA vez (aunque React monte dos
 * veces), lo saca de la URL, marca el email verificado en la sesión y maneja el link
 * inválido/vencido.
 */
import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const verifyEmail = vi.fn();
const markEmailVerified = vi.fn();
const authState = { isAuthenticated: false };
vi.mock('@/lib/api/index', () => ({
  authApi: { verifyEmail: (...args: unknown[]) => verifyEmail(...args) },
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ isAuthenticated: authState.isAuthenticated, markEmailVerified }),
}));

import VerificarEmailPage from '@/app/(auth)/verificar-email/page';

function setHash(hash: string) {
  window.history.replaceState(null, '', `/verificar-email${hash}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  authState.isAuthenticated = false;
  verifyEmail.mockResolvedValue({ verified: true });
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('verificar-email', () => {
  it('canjea el token una sola vez (StrictMode), lo saca de la URL y marca verificado', async () => {
    setHash('#token=SECRETO_VERIF');
    render(
      <StrictMode>
        <VerificarEmailPage />
      </StrictMode>,
    );
    await screen.findByText('¡Email verificado!');
    expect(verifyEmail).toHaveBeenCalledTimes(1);
    expect(verifyEmail).toHaveBeenCalledWith('SECRETO_VERIF');
    expect(markEmailVerified).toHaveBeenCalled();
    expect(window.location.href).not.toContain('SECRETO_VERIF');
    expect(screen.getByRole('link', { name: 'Iniciar sesión' }).getAttribute('href')).toBe('/login');
  });

  it('con sesión abierta ofrece volver al panel', async () => {
    authState.isAuthenticated = true;
    setHash('#token=SECRETO_VERIF');
    render(<VerificarEmailPage />);
    await screen.findByText('¡Email verificado!');
    expect(screen.getByRole('link', { name: 'Ir al panel' }).getAttribute('href')).toBe('/dashboard');
  });

  it('sin token: link no válido y no llama al backend', async () => {
    setHash('');
    render(<VerificarEmailPage />);
    await screen.findByText('Link no válido');
    expect(verifyEmail).not.toHaveBeenCalled();
  });

  it('token inválido/vencido (error genérico): link no válido, sin marcar verificado', async () => {
    verifyEmail.mockRejectedValue(new Error('El link de verificación no es válido o ya venció. Pedí uno nuevo desde el panel.'));
    setHash('#token=VIEJO');
    render(<VerificarEmailPage />);
    await screen.findByText('Link no válido');
    expect(markEmailVerified).not.toHaveBeenCalled();
  });

  it('otro error (ej. tope) se muestra tal cual', async () => {
    verifyEmail.mockRejectedValue(new Error('Demasiados intentos. Probá de nuevo en unos minutos.'));
    setHash('#token=X');
    render(<VerificarEmailPage />);
    await screen.findByText('No pudimos verificar tu email');
    expect(screen.getByRole('alert').textContent).toMatch(/Demasiados intentos/);
  });
});
