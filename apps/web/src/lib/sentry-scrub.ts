/**
 * Saca de los eventos de Sentry del navegador los secretos que viajan en el FRAGMENTO de
 * la URL (#token=... de /restablecer, /verificar-email y /aceptar-invitacion).
 *
 * El fragmento no llega a nuestro servidor, pero el SDK de Sentry registra la URL
 * completa de la carga (`url.full`, `http.url`, `request.url`, breadcrumbs de
 * navegación, tags): sin esto, el token de un reset de contraseña quedaba guardado en
 * Sentry mientras seguía vigente. Se recorre el evento entero (con tope de profundidad)
 * y se reemplaza cualquier fragmento que contenga un parámetro sensible.
 */
const SENSITIVE_FRAGMENT = /#[^\s"'<>]*?\b(?:token|access_token|id_token|code)=[^\s"'<>]*/gi;
const MAX_DEPTH = 12;

export function scrubUrlFragment(value: string): string {
  return value.replace(SENSITIVE_FRAGMENT, '#[Filtered]');
}

function walk(node: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof node === 'string') return scrubUrlFragment(node);
  if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return node;
  if (seen.has(node as object)) return node;
  seen.add(node as object);
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) node[i] = walk(node[i], depth + 1, seen);
    return node;
  }
  const obj = node as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    obj[key] = walk(obj[key], depth + 1, seen);
  }
  return node;
}

/** Depura en el lugar cualquier evento/transacción/breadcrumb y lo devuelve. */
export function scrubSentryEvent<T>(event: T): T {
  return walk(event, 0, new WeakSet()) as T;
}
