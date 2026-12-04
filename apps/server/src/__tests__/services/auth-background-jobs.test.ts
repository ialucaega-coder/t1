/**
 * Tareas de cuenta después de responder (services/auth/backgroundJobs.ts): corren
 * desacopladas, un error no se propaga y hay un tope de tareas en vuelo (M3).
 */
import { describe, it, expect, vi } from 'vitest';
import {
  runAfterResponse,
  waitForBackgroundJobs,
  backgroundJobsInFlight,
  MAX_INFLIGHT,
} from '../../services/auth/backgroundJobs';

describe('backgroundJobs', () => {
  it('corre la tarea DESPUÉS del tick actual (no bloquea al que la agenda)', async () => {
    const task = vi.fn(async () => undefined);
    expect(runAfterResponse(task)).toBe(true);
    expect(task).not.toHaveBeenCalled();
    await waitForBackgroundJobs();
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('un error de la tarea se loguea y no se propaga', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    runAfterResponse(async () => {
      throw new Error('boom');
    }, 'prueba');
    await waitForBackgroundJobs();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it(`descarta (con log) pasado el tope de ${MAX_INFLIGHT} tareas en vuelo`, async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    for (let i = 0; i < MAX_INFLIGHT; i++) expect(runAfterResponse(() => gate)).toBe(true);
    expect(backgroundJobsInFlight()).toBe(MAX_INFLIGHT);

    const extra = vi.fn(async () => undefined);
    expect(runAfterResponse(extra, 'el mail de más')).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('se descarta el mail de más'));

    release();
    await waitForBackgroundJobs();
    expect(extra).not.toHaveBeenCalled();
    expect(backgroundJobsInFlight()).toBe(0);
    // Liberado el cupo, vuelve a aceptar.
    expect(runAfterResponse(extra)).toBe(true);
    await waitForBackgroundJobs();
    expect(extra).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
