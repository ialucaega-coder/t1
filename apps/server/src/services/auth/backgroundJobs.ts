/**
 * Trabajo desacoplado de la respuesta HTTP (mandar mails de cuenta).
 *
 * `runAfterResponse` agenda la tarea en el próximo tick (setImmediate), así la ruta
 * responde ANTES de tocar la base o el proveedor de mail: el tiempo de respuesta no
 * depende de si el email existe ni de cuánto tarda Resend. La tarea nunca tumba el
 * proceso: un error se loguea y se descarta.
 *
 * Tope de tareas en vuelo (MAX_INFLIGHT): con el proveedor de mail lento, una ráfaga de
 * pedidos (aun dentro de los rate limits, desde muchas IPs) podía acumular promesas sin
 * límite. Pasado el tope la tarea se DESCARTA con un log: para el usuario es igual que
 * un mail que no llegó (puede pedirlo de nuevo), y la respuesta HTTP no cambia.
 *
 * `waitForBackgroundJobs` existe para los tests (esperar a que terminen las tareas en
 * vuelo antes de afirmar qué se mandó y qué no).
 */
export const MAX_INFLIGHT = 50;
const inflight = new Set<Promise<unknown>>();

/** Agenda la tarea después de la respuesta. Devuelve false si se descartó por el tope. */
export function runAfterResponse(task: () => Promise<unknown>, label = 'tarea'): boolean {
  if (inflight.size >= MAX_INFLIGHT) {
    console.warn(`[auth] Demasiadas tareas en segundo plano (${inflight.size}); se descarta ${label}.`);
    return false;
  }
  const p: Promise<unknown> = new Promise<void>((resolve) => setImmediate(resolve))
    .then(task)
    .catch((err) => {
      console.error(`[auth] Falló ${label} en segundo plano:`, (err as Error)?.message ?? err);
    })
    .finally(() => inflight.delete(p));
  inflight.add(p);
  return true;
}

/** Cantidad de tareas en vuelo (para tests y métricas). */
export function backgroundJobsInFlight(): number {
  return inflight.size;
}

export async function waitForBackgroundJobs(): Promise<void> {
  while (inflight.size > 0) {
    await Promise.allSettled([...inflight]);
  }
}
