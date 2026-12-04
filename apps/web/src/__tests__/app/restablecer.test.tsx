/**
 * /restablecer (pública): lee el token del fragmento y lo saca de la URL, valida la
 * contraseña con la política del registro, canjea y maneja el link inválido/vencido
 * con el mensaje genérico del backend.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const resetPassword = vi.fn();
vi.mock('@/lib/api/index', () => ({
  authApi: { resetPassword: (...args: unknown[]) => resetPassword(...args) },
}));

import RestablecerPage from '@/app/(auth)/restablecer/page';

const INVALID_MSG = 'El link para restablecer la contraseña no es válido o ya venció. Pedí uno nuevo.';
const GOOD = 'NuevaClave123';

function setHash(hash: string) {
  window.history.replaceState(null, '', `/restablecer${hash}`);
}

function fill(password = GOOD, confirm = password) {
  fireEvent.change(screen.getByLabelText('Contraseña nueva'), { target: { value: password } });
  fireEvent.change(screen.getByLabelText('Repetí la contraseña'), { target: { value: confirm } });
  fireEvent.click(screen.getByRole('button', { name: /Cambiar contraseña/ }));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetPassword.mockResolvedValue({ message: 'ok' });
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('restablecer', () => {
  it('sin token muestra "Link no válido" con la opción de pedir otro, y ningún formulario', async () => {
    setHash('');
    render(<RestablecerPage />);
    await screen.findByText('Link no válido');
    expect(screen.getByRole('link', { name: /Pedir un link nuevo/ }).getAttribute('href')).toBe('/olvide-mi-clave');
    expect(screen.queryByLabelText('Contraseña nueva')).toBeNull();
  });

  it('lee el token del fragmento y lo saca de la barra de direcciones', async () => {
    setHash('#token=SECRETO_RESET');
    render(<RestablecerPage />);
    await screen.findByLabelText('Contraseña nueva');
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain('SECRETO_RESET');
  });

  it('envía token y contraseña y confirma (invitando a iniciar sesión)', async () => {
    setHash('#token=SECRETO_RESET');
    render(<RestablecerPage />);
    await screen.findByLabelText('Contraseña nueva');
    fill();
    await screen.findByText('Contraseña actualizada');
    expect(resetPassword).toHaveBeenCalledWith('SECRETO_RESET', GOOD);
    expect(screen.getByRole('link', { name: 'Iniciar sesión' }).getAttribute('href')).toBe('/login');
  });

  it('valida en el cliente: floja o que no coincide NO llega al backend', async () => {
    setHash('#token=SECRETO_RESET');
    render(<RestablecerPage />);
    await screen.findByLabelText('Contraseña nueva');
    fill('abcdefgh');
    expect((await screen.findByRole('alert')).textContent).toMatch(/mayúscula/);
    fill(GOOD, 'Otra12345');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/no coinciden/));
    expect(resetPassword).not.toHaveBeenCalled();
  });

  it('link inválido/vencido (error genérico) pasa a la pantalla de link no válido', async () => {
    resetPassword.mockRejectedValue(new Error(INVALID_MSG));
    setHash('#token=SECRETO_RESET');
    render(<RestablecerPage />);
    await screen.findByLabelText('Contraseña nueva');
    fill();
    await screen.findByText('Link no válido');
  });

  it('otros errores se muestran sin perder el formulario', async () => {
    resetPassword.mockRejectedValue(new Error('Demasiados intentos. Probá de nuevo en unos minutos.'));
    setHash('#token=SECRETO_RESET');
    render(<RestablecerPage />);
    await screen.findByLabelText('Contraseña nueva');
    fill();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Demasiados intentos/));
    expect(screen.getByLabelText('Contraseña nueva')).toBeTruthy();
  });
});
