/**
 * sanitizeString no debe dejar reconstruir patrones peligrosos partiéndolos con etiquetas.
 */
import { describe, it, expect } from 'vitest';
import { sanitizeString } from '../../middleware/security';

describe('sanitizeString: patrones partidos por etiquetas', () => {
  it('no reconstruye un manejador de evento (on<b>click</b>=)', () => {
    expect(sanitizeString('on<b>click</b>=alert(1)')).not.toMatch(/onclick\s*=/i);
    expect(sanitizeString('o<x>nclick=alert(1)')).not.toMatch(/onclick\s*=/i);
  });

  it('no reconstruye javascript: ni data:text/html', () => {
    expect(sanitizeString('java<x>script:alert(1)')).not.toMatch(/javascript\s*:/i);
    expect(sanitizeString('javascr<a>ipt:alert(1)')).not.toMatch(/javascript\s*:/i);
    expect(sanitizeString('data<x>:text/html,<script>')).not.toMatch(/data\s*:\s*text\/html/i);
  });

  it('sigue dejando texto legítimo y los casos normales', () => {
    expect(sanitizeString('x < 5 y > 3')).toBe('x < 5 y > 3');
    expect(sanitizeString('hola <b>mundo</b>')).toBe('hola mundo');
    expect(sanitizeString('precio: 10 (on sale = yes)')).toBe('precio: 10 (on sale = yes)');
  });

  it('termina rápido con entradas adversas (sin ReDoS ni bucle infinito)', () => {
    const t0 = Date.now();
    const out = sanitizeString('<'.repeat(20000) + 'on<b>click</b>='.repeat(2000));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(typeof out).toBe('string');
  });
});
