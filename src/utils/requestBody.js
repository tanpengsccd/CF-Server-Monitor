import { AppError } from './errors.js';

export const ADMIN_BODY_LIMIT = 128 * 1024;

export async function readBoundedText(request, limit = ADMIN_BODY_LIMIT) {
  const tooLarge = () => new AppError('Payload too large', 413);
  if (Number(request.headers.get('Content-Length')) > limit) throw tooLarge();
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > limit) {
        reader.cancel().catch(() => {});
        throw tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function readBoundedJson(request, limit) {
  const text = await readBoundedText(request, limit);
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError('Invalid JSON', 400);
  }
}
