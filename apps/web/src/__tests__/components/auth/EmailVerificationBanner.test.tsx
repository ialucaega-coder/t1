/**
 * Aviso no bloqueante de verificación de email en el panel: solo con pendiente, se
 * puede descartar (por sesión del navegador) y reenviar el mail.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const resendVerification = vi.fn();
const authState: { user: { id: string; email: string } | null; emailVerificationPending: boolean } = {
  user: { id: 'u1', email: 'ana@example.com' },
  emailVerificationPending: true,
};
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ ...authState, resendVerification }),
}));

import { EmailVerificationBanner } from '@/components/auth/EmailVerificationBanner';

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  authState.user = { id: 'u1', email: 'ana@example.com' };
  authState.emailVerificationPending = true;
  resendVerification.mockResolvedValue({ sent: true });
});

describe('EmailVerificationBanner', () => {
  it('se muestra con el email cuando la verificación está pendiente', () => {
    render(<EmailVerificationBanner />);
    expect(screen.getByRole('region', { name: 'Verificación de email' }).textContent).toContain('ana@example.com');
  });

  it('no se muestra para cuentas sin exigencia o ya verificadas, ni sin sesión', () => {
    authState.emailVerificationPending = false;
    const { container, rerender } = render(<EmailVerificationBanner />);
    expect(container.innerHTML).toBe('');
    authState.emailVerificationPending = true;
    authState.user = null;
    rerender(<EmailVerificationBanner />);
    expect(container.innerHTML).toBe('');
  });

  it('"Reenviar" pide un mail nuevo y avisa', async () => {
    render(<EmailVerificationBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Reenviar' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/link nuevo/));
    expect(resendVerification).toHaveBeenCalledTimes(1);
  });

  it('si el reenvío falla o no sale, lo dice', async () => {
    resendVerification.mockResolvedValueOnce({ sent: false });
    render(<EmailVerificationBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Reenviar' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/No pudimos enviar/));

    resendVerification.mockRejectedValueOnce(new Error('Ya te mandamos varios mails de verificación.'));
    fireEvent.click(screen.getByRole('button', { name: 'Reenviar' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/varios mails/));
  });

  it('se descarta y sigue oculto al volver a montar en la misma sesión', () => {
    const { unmount } = render(<EmailVerificationBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Descartar aviso' }));
    expect(screen.queryByRole('region')).toBeNull();
    unmount();
    render(<EmailVerificationBanner />);
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('descartar es por usuario: otro usuario en el mismo navegador sí lo ve', () => {
    window.sessionStorage.setItem('email-verification-banner-dismissed:u1', '1');
    authState.user = { id: 'u2', email: 'otro@example.com' };
    render(<EmailVerificationBanner />);
    expect(screen.getByRole('region')).toBeTruthy();
  });
});
