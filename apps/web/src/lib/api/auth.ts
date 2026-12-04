import { httpClient } from './http-client';
import type { User, Business } from '@/types';

// Respuesta del login: si la cuenta tiene 2FA activo y no se mandó el código,
// la API responde 200 con { twoFactorRequired: true } y SIN token.
export interface LoginResponse {
  token?: string;
  user?: User;
  business?: Business;
  twoFactorRequired?: boolean;
}

export async function login(email: string, password: string, twoFactorCode?: string) {
  const res = await httpClient.post<LoginResponse>('/auth/login', {
    email,
    password,
    // Solo mandamos el código cuando el usuario ya lo ingresó (segundo paso).
    ...(twoFactorCode ? { twoFactorCode } : {}),
  });
  // Cuando viene twoFactorRequired no hay token: no lo seteamos.
  if (res.token) httpClient.setToken(res.token);
  return res;
}

export async function register(data: { email: string; password: string; name: string; businessName: string }) {
  const res = await httpClient.post<{ token: string; user: User; business: Business; emailVerificationPending?: boolean }>(
    '/auth/register',
    data,
  );
  httpClient.setToken(res.token);
  return res;
}

export function getMe() {
  return httpClient.get<{ user: User; business: Business; emailVerificationPending?: boolean }>('/auth/me');
}

// --- Recuperar contraseña ---

// Pide el link para restablecer la contraseña. La API responde SIEMPRE lo mismo, exista
// o no la cuenta: la pantalla muestra ese mensaje tal cual.
export function forgotPassword(email: string) {
  return httpClient.post<{ message: string }>('/auth/forgot-password', { email });
}

// Canjea el link (token del fragmento) y fija la contraseña nueva. El server revoca
// TODAS las sesiones: limpiamos el token local para no seguir con uno revocado.
export async function resetPassword(token: string, password: string) {
  const res = await httpClient.post<{ message: string }>('/auth/reset-password', { token, password });
  httpClient.setToken(null);
  return res;
}

// --- Verificación de email (no bloqueante) ---

export function verifyEmail(token: string) {
  return httpClient.post<{ verified: boolean }>('/auth/verify-email', { token });
}

// Reenvía el mail de verificación al usuario logueado (emite un link nuevo).
export function resendVerification() {
  return httpClient.post<{ emailVerificationPending: boolean; sent: boolean }>('/auth/resend-verification', {});
}

// Respuesta de PATCH /auth/me. Si se cambió la contraseña el server revoca la sesión actual y
// devuelve un `token` NUEVO: hay que guardarlo, o el usuario queda deslogueado en el siguiente request.
export interface UpdateProfileResponse {
  user: User;
  business: Business;
  token?: string;
}

export function updateProfile(data: { name?: string; currentPassword?: string; newPassword?: string }) {
  return httpClient.patch<UpdateProfileResponse>('/auth/me', data);
}

export async function logout() {
  // Avisamos al server para que revoque la sesión (best-effort): aunque el
  // token siga sin expirar, queda inutilizable. Si la llamada falla (red caída,
  // token ya inválido), igual limpiamos localmente para no trabar el logout.
  try {
    await httpClient.post('/auth/logout', {});
  } catch {
    // Ignorado a propósito: el logout local no debe depender del server.
  }
  httpClient.setToken(null);
}

// --- Autenticación en dos pasos (2FA / TOTP) ---

// Devuelve si la cuenta tiene el 2FA activado y cuántos códigos de recuperación
// sin usar le quedan.
export function getTwoFactorStatus() {
  return httpClient.get<{ enabled: boolean; recoveryCodesRemaining?: number }>('/auth/2fa/status');
}

// Inicia el alta: devuelve el QR (data URL listo para <img>) y el otpauth URI
// como fallback copiable para apps autenticadoras.
export function setupTwoFactor() {
  return httpClient.post<{ otpauthUri: string; qrDataUrl: string }>('/auth/2fa/setup', {});
}

// Verifica el código de 6 dígitos y activa el 2FA. Lanza (400) si es inválido.
// Devuelve los códigos de recuperación EN CLARO: es la única vez que se ven.
export function verifyTwoFactor(code: string) {
  return httpClient.post<{ enabled: boolean; recoveryCodes: string[] }>('/auth/2fa/verify', { code });
}

// Desactiva el 2FA pidiendo un código válido (6 dígitos o código de
// recuperación). Lanza (400) si es inválido.
export function disableTwoFactor(code: string) {
  return httpClient.post<{ enabled: boolean }>('/auth/2fa/disable', { code });
}

// Emite un juego nuevo de códigos de recuperación (invalida los anteriores).
// Pide un segundo factor vigente (6 dígitos o código de recuperación).
export function regenerateRecoveryCodes(code: string) {
  return httpClient.post<{ recoveryCodes: string[] }>('/auth/2fa/recovery-codes', { code });
}
