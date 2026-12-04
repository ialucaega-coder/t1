/**
 * Mails de cuenta: restablecer contraseña y verificar email. Plantillas (link como
 * botón, datos escapados) y envío (asunto fijo, sin loguear el link, degrada a false
 * sin RESEND_API_KEY).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sendMock = vi.fn();
vi.mock('resend', () => ({
  Resend: vi.fn().mockImplementation(() => ({ emails: { send: sendMock } })),
}));

import { sendPasswordResetEmail, sendEmailVerificationEmail } from '../../services/email';
import { passwordResetTemplate, emailVerificationTemplate } from '../../services/email-templates';

const savedKey = process.env.RESEND_API_KEY;
const RESET_URL = 'https://panel.test.example/restablecer#token=SECRETO_RESET';
const VERIFY_URL = 'https://panel.test.example/verificar-email#token=SECRETO_VERIF';

beforeEach(() => {
  vi.clearAllMocks();
  process.env.RESEND_API_KEY = 'test-key';
  sendMock.mockResolvedValue({ error: null });
});

afterEach(() => {
  if (savedKey === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = savedKey;
});

describe('mail de restablecer contraseña', () => {
  it('la plantilla trae el link como botón y la vigencia', () => {
    const html = passwordResetTemplate({ resetUrl: RESET_URL, ttlLabel: '1 hora' });
    expect(html).toContain(`href="${RESET_URL}"`);
    expect(html).toContain('1 hora');
    expect(html).toMatch(/ignorá este mail/);
  });

  it('un link con comillas no rompe el atributo href (escapado)', () => {
    const html = passwordResetTemplate({ resetUrl: 'https://x.example/r#token=a"onmouseover="alert(1)', ttlLabel: '1 hora' });
    expect(html).not.toContain('"onmouseover="');
    expect(html).toContain('&quot;onmouseover=&quot;');
  });

  it('se envía con asunto fijo y no se loguea el link', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(sendPasswordResetEmail('ana@example.com', { resetUrl: RESET_URL, ttlLabel: '1 hora' })).resolves.toBe(true);
    const sent = sendMock.mock.calls[0][0];
    expect(sent).toMatchObject({ to: 'ana@example.com', subject: 'Restablecé tu contraseña de Mr. Go Assistance' });
    expect(sent.html).toContain('SECRETO_RESET');
    expect(JSON.stringify(log.mock.calls)).not.toContain('SECRETO_RESET');
    log.mockRestore();
  });

  it('sin RESEND_API_KEY devuelve false sin lanzar', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    delete process.env.RESEND_API_KEY;
    await expect(sendPasswordResetEmail('ana@example.com', { resetUrl: RESET_URL, ttlLabel: '1 hora' })).resolves.toBe(false);
    warn.mockRestore();
  });
});

describe('mail de verificación de email', () => {
  it('escapa y sanea el nombre (sin HTML ni saltos de línea)', () => {
    const html = emailVerificationTemplate({ userName: 'Ana <script>x</script>\r\nBcc: y', verifyUrl: VERIFY_URL, ttlLabel: '48 horas' });
    expect(html).toContain(`href="${VERIFY_URL}"`);
    expect(html).toContain('48 horas');
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('Ana &lt;script&gt;');
  });

  it('sin nombre no deja un saludo roto', () => {
    const html = emailVerificationTemplate({ userName: '', verifyUrl: VERIFY_URL, ttlLabel: '48 horas' });
    expect(html).toContain('Hola, confirmá');
  });

  it('se envía con asunto fijo', async () => {
    await sendEmailVerificationEmail('ana@example.com', { userName: 'Ana', verifyUrl: VERIFY_URL, ttlLabel: '48 horas' });
    expect(sendMock.mock.calls[0][0].subject).toBe('Confirmá tu email en Mr. Go Assistance');
  });
});
