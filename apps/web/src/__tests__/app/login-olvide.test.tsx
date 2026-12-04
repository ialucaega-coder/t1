/** El login ofrece "¿Olvidaste tu contraseña?" hacia la página pública de recupero. */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ login: vi.fn() }) }));

import LoginPage from '@/app/(auth)/login/page';

describe('login', () => {
  it('tiene el link a /olvide-mi-clave', () => {
    render(<LoginPage />);
    expect(screen.getByRole('link', { name: '¿Olvidaste tu contraseña?' }).getAttribute('href')).toBe('/olvide-mi-clave');
  });
});
