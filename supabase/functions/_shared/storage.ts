// ============================================================
// Object storage for signatures and walkaround photos.
//
// Both buckets are private (0011). Nothing here ever returns a
// public URL; reads go through short-lived signed URLs requested by
// an authenticated operator.
// ============================================================
import { env } from './env.ts';

const MAX_BYTES = 2 * 1024 * 1024;

/** Decode a `data:image/png;base64,…` URL, refusing anything else. */
export function decodeImageDataUrl(dataUrl: string): { bytes: Uint8Array; contentType: string } {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl ?? '');
  if (!match) throw new Error('signature must be a base64 png, jpeg or webp data URL');

  const binary = atob(match[2]);
  if (binary.length > MAX_BYTES) throw new Error('image too large');

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes, contentType: match[1] };
}

export async function upload(
  bucket: string, path: string, bytes: Uint8Array, contentType: string,
): Promise<string> {
  const response = await fetch(`${env.supabaseUrl}/storage/v1/object/${bucket}/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.serviceKey}`,
      apikey: env.serviceKey,
      'Content-Type': contentType,
      'x-upsert': 'false',
    },
    body: bytes,
  });
  if (!response.ok) {
    throw new Error(`storage upload failed: ${response.status} ${await response.text()}`);
  }
  return `${bucket}/${path}`;
}

export async function signedUrl(
  bucketAndPath: string, expiresInSeconds = 600,
): Promise<string> {
  const [bucket, ...rest] = bucketAndPath.split('/');
  const path = rest.join('/');
  const response = await fetch(
    `${env.supabaseUrl}/storage/v1/object/sign/${bucket}/${path}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.serviceKey}`,
        apikey: env.serviceKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expiresIn: expiresInSeconds }),
    },
  );
  if (!response.ok) throw new Error(`could not sign ${bucketAndPath}`);
  const body = await response.json();
  return `${env.supabaseUrl}/storage/v1${body.signedURL}`;
}
