async function getEncryptionKey(env, sys) {
  let secret = (sys && sys.jwt_secret) || env.TURNSTILE_SECRET_KEY || env.API_SECRET;
  if (!secret) throw new Error('Missing ticket secret');
  secret += '_turnstile';
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(hash).slice(0, 32),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
  return keyMaterial;
}

export const TICKET_TTL = 1800;

export async function clientBinding(request) {
  const source = JSON.stringify([request.headers.get('CF-Connecting-IP'), request.headers.get('User-Agent')]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
  return btoa(String.fromCharCode(...new Uint8Array(digest, 0, 16)));
}

export async function encryptTurnstileData(request, env, sys) {
  const data = { binding: await clientBinding(request), expires: Date.now() + TICKET_TTL * 1000 };
  const key = await getEncryptionKey(env, sys);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoder = new TextEncoder();
  const encodedData = encoder.encode(JSON.stringify(data));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv },
    key,
    encodedData
  );
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return btoa(String.fromCharCode(...combined));
}

async function decryptTurnstileData(encoded, env, sys) {
  try {
    const key = await getEncryptionKey(env, sys);
    const decoded = new Uint8Array(atob(encoded).split('').map(c => c.charCodeAt(0)));
    const iv = decoded.slice(0, 12);
    const ciphertext = decoded.slice(12);
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv },
      key,
      ciphertext
    );
    const encoder = new TextDecoder();
    return JSON.parse(encoder.decode(decrypted));
  } catch {
    return null;
  }
}

export async function isTurnstileVerified(request, env, sys) {
  const protocols = request.headers.get('Sec-WebSocket-Protocol')?.split(/,\s*/) || [];
  const protocol = protocols.find(item => item.startsWith('cfsm-ts.'));
  const encoded = request.headers.get('X-Turnstile-Verified') ||
    (protocol && protocol.slice(8).replaceAll('-', '+').replaceAll('_', '/')) ||
    request.headers.get('Cookie')?.match(/(?:^|;\s*)cfsm_ts=([^;]+)/)?.[1];
  if (!encoded || encoded.length > 1024) return false;
  const data = await decryptTurnstileData(encoded, env, sys);
  return Boolean(data && Date.now() < data.expires && data.binding === await clientBinding(request));
}

export function ticketHeaders(ticket) {
  return ticket ? { 'Set-Cookie': `cfsm_ts=${ticket}; Path=/; Max-Age=${TICKET_TTL}; Secure; HttpOnly; SameSite=Lax` } : {};
}
