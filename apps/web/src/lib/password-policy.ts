/**
 * Política de contraseña del registro (8–128, minúscula, mayúscula y número), para
 * avisar en el cliente antes de enviar. El backend la vuelve a validar siempre.
 */
export function passwordProblem(password: string): string | null {
  if (password.length < 8) return 'La contraseña debe tener al menos 8 caracteres.';
  if (password.length > 128) return 'La contraseña no puede superar los 128 caracteres.';
  if (!/[a-z]/.test(password)) return 'La contraseña debe incluir al menos una letra minúscula.';
  if (!/[A-Z]/.test(password)) return 'La contraseña debe incluir al menos una letra mayúscula.';
  if (!/[0-9]/.test(password)) return 'La contraseña debe incluir al menos un número.';
  return null;
}

/**
 * Lee `token` del FRAGMENTO de la URL (#token=...) y lo saca de la barra de direcciones
 * y del historial. El fragmento no viaja al servidor ni en el Referer. Devuelve '' si no
 * hay token o si tiene un largo imposible.
 */
export function takeTokenFromHash(): string {
  if (typeof window === 'undefined') return '';
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const found = params.get('token') ?? '';
  if (window.location.hash) {
    window.history.replaceState(null, '', window.location.pathname);
  }
  return found.length > 0 && found.length <= 200 ? found : '';
}
