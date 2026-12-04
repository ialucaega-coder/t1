/**
 * /olvide-mi-clave (pública): pide el link y muestra SIEMPRE el mismo mensaje (sin
 * revelar si el email tiene cuenta); errores de validación o de tope se muestran.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const forgotPassword = vi.fn();
vi.mock('@/lib/api/index', () => ({
  authApi: { forgotPassword: (...args: unknown[]) => forgotPassword(...args) },
}));

import OlvideMiClavePage from '@/app/(auth)/olvide-mi-clave/page';

function submit(email: string) {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: email } });
  fireEvent.click(screen.getByRole('button', { name: /Enviarme el link/ }));
}

beforeEach(() => {
  vi.clearAllMocks();
  forgotPassword.mockResolvedValue({ message: 'lo que sea' });
});

describe('olvide-mi-clave', () => {
  it('envía el email (recortado) y muestra el mensaje genérico', async () => {
    render(<OlvideMiClavePage />);
    submit('  ana@example.com ');
    await screen.findByText('Revisá tu email');
    expect(forgotPassword).toHaveBeenCalledWith('ana@example.com');
    expect(screen.getByRole('status').textContent).toMatch(/Si el email corresponde a una cuenta/);
  });

  it('el texto mostrado NO depende de lo que responda el server (no enumera cuentas)', async () => {
    forgotPassword.mockResolvedValue({ message: 'Ese email no existe' });
    render(<OlvideMiClavePage />);
    submit('nadie@example.com');
    await screen.findByText('Revisá tu email');
    expect(document.body.textContent).not.toMatch(/no existe/);
  });

  it('un 400 de validación pide un email válido; un 429 muestra el mensaje del server', async () => {
    forgotPassword.mockRejectedValueOnce(new Error('Validation failed'));
    render(<OlvideMiClavePage />);
    submit('ana@example.com');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/email válido/));

    forgotPassword.mockRejectedValueOnce(new Error('Demasiados intentos. Probá de nuevo en unos minutos.'));
    fireEvent.click(screen.getByRole('button', { name: /Enviarme el link/ }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Demasiados intentos/));
    expect(screen.queryByText('Revisá tu email')).toBeNull();
  });
});
