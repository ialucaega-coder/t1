/**
 * El token de los links de cuenta (#token=...) no debe llegar a Sentry del navegador:
 * url.full / request.url / breadcrumbs / tags del evento se depuran (M2).
 */
import { describe, it, expect } from 'vitest';
import { scrubSentryEvent, scrubUrlFragment } from '@/lib/sentry-scrub';

const TOKEN = 'Q2xhdmVTZWNyZXRhRGVsUmVzZXRfMTIzNDU2Nzg5MGFiY2RlZg';

describe('sentry-scrub', () => {
  it('quita el fragmento con token de /restablecer, /verificar-email y /aceptar-invitacion', () => {
    for (const path of ['/restablecer', '/verificar-email', '/aceptar-invitacion']) {
      const out = scrubUrlFragment(`https://panel.example.com${path}#token=${TOKEN}`);
      expect(out).toBe(`https://panel.example.com${path}#[Filtered]`);
      expect(out).not.toContain(TOKEN);
    }
  });

  it('no toca URLs sin secreto en el fragmento', () => {
    expect(scrubUrlFragment('https://panel.example.com/dashboard#seccion')).toBe('https://panel.example.com/dashboard#seccion');
    expect(scrubUrlFragment('texto sin url')).toBe('texto sin url');
  });

  it('depura un evento de transacción completo (url.full del span de carga, request, tags, breadcrumbs)', () => {
    const url = `https://panel.example.com/restablecer#token=${TOKEN}`;
    const event = {
      type: 'transaction',
      transaction: '/restablecer',
      request: { url },
      tags: { url },
      contexts: { trace: { data: { 'url.full': url, 'http.url': url } } },
      spans: [{ op: 'pageload', data: { 'url.full': url } }],
      breadcrumbs: [{ category: 'navigation', data: { from: url, to: '/login' } }],
      extra: { nested: { deep: [url] } },
    };
    const out = scrubSentryEvent(event);
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(out.transaction).toBe('/restablecer');
    expect(out.breadcrumbs[0].data.to).toBe('/login');
  });

  it('tolera ciclos y valores no string', () => {
    const a: Record<string, unknown> = { n: 1, b: true, nil: null, url: `x#token=${TOKEN}` };
    a.self = a;
    const out = scrubSentryEvent(a);
    expect(out.url).toBe('x#[Filtered]');
    expect(out.n).toBe(1);
  });
});
