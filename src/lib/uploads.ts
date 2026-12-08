/**
 * Image uploads, stored in Vercel Blob.
 *
 * Blob rather than the filesystem because serverless filesystems are
 * ephemeral and read-only at runtime: anything written beside the code
 * vanishes on the next deploy and is invisible to other instances meanwhile.
 * The database keeps only the returned URL.
 *
 * The content type is sniffed from the file's own leading bytes rather than
 * taken from the multipart part's Content-Type header or its filename, both of
 * which the client controls. The stored extension is derived from what we
 * sniffed, so a file called "avatar.jpg.html" is stored as .jpg or refused —
 * it cannot end up served as HTML from the blob domain.
 *
 * The store must use PUBLIC access. These images are shown to every visitor,
 * and a private store has no public URL to hand out; its access mode is fixed
 * when it is created, so a private store cannot be converted later.
 */
import { put, del } from '@vercel/blob';
import { UploadRejectedError, UploadStoreError } from './errors.js';

/** 6 MB. Phone photos are routinely 3-5 MB, so this leaves some room. */
export const MAX_UPLOAD_BYTES = 6 * 1024 * 1024;

export const ALLOWED_IMAGE_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
] as const;

export type AllowedImageType = (typeof ALLOWED_IMAGE_TYPES)[number];

const EXTENSION: Record<AllowedImageType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};



function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  return signature.every((byte, i) => bytes[offset + i] === byte);
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

/** The real media type, from magic bytes. Null if it is not an allowed image. */
export function sniffImageType(bytes: Uint8Array): AllowedImageType | null {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';

  const header6 = asciiAt(bytes, 0, 6);
  if (header6 === 'GIF87a' || header6 === 'GIF89a') return 'image/gif';

  // RIFF....WEBP
  if (asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WEBP') return 'image/webp';

  // ISO-BMFF: ....ftyp<brand>. AVIF uses the avif/avis brands.
  if (asciiAt(bytes, 4, 4) === 'ftyp') {
    const brand = asciiAt(bytes, 8, 4);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
  }
  return null;
}

/** Slug-safe basename; the extension comes from the sniffed type, not this. */
function safeBaseName(value: string): string {
  const base = value
    .replace(/\.[^./\\]+$/, '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  return base || 'photo';
}

export interface UploadedImage {
  url: string;
  contentType: AllowedImageType;
  bytes: number;
}

/**
 * Validate and store one image.
 *
 * Takes the raw bytes rather than a request so the sniffing and size rules are
 * testable on their own and cannot be bypassed by a second upload route.
 */
export async function storeImage(
  buffer: Buffer,
  originalName: string,
  prefix = 'team',
): Promise<UploadedImage> {
  if (buffer.byteLength === 0) throw new UploadRejectedError('The uploaded file is empty.');

  if (buffer.byteLength > MAX_UPLOAD_BYTES) {
    const limit = Math.round(MAX_UPLOAD_BYTES / (1024 * 1024));
    throw new UploadRejectedError(`File is larger than the ${limit} MB limit.`);
  }

  const contentType = sniffImageType(buffer);
  if (!contentType) {
    throw new UploadRejectedError(
      `Not a supported image. Allowed: ${ALLOWED_IMAGE_TYPES.join(', ')}.`,
    );
  }

  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    throw new UploadStoreError(
      'Uploads are not configured: BLOB_READ_WRITE_TOKEN is unset. Create a public Blob store and add its token to the environment.',
    );
  }

  const pathname = `${prefix}/${safeBaseName(originalName)}.${EXTENSION[contentType]}`;

  let result;
  try {
    result = await put(pathname, buffer, {
      access: 'public',
      contentType,
      // Two people uploading "photo.jpg" must not collide, and a new photo for
      // one member must not silently replace another's.
      addRandomSuffix: true,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    if (/private store|private access/i.test(detail)) {
      throw new UploadStoreError(
        'The Blob store attached to this deployment uses private access, which cannot serve public images. ' +
          'Create a public store (`vercel blob create-store --access public`) and set BLOB_READ_WRITE_TOKEN to its token.',
      );
    }

    throw new UploadStoreError(`The Blob store rejected the upload: ${detail}`);
  }

  return { url: result.url, contentType, bytes: buffer.byteLength };
}

/**
 * Deletes a previously stored blob, by URL.
 *
 * No-ops for the /public paths carried over from the original static import —
 * those are repo files, not blobs. Failure is swallowed: an orphaned blob is
 * a cleanup chore, while a throw here would fail the delete the caller
 * actually asked for.
 */
export async function removeImage(url: string | null | undefined): Promise<void> {
  if (!url || !url.startsWith('https://') || !url.includes('.blob.vercel-storage.com')) return;
  if (!process.env.BLOB_READ_WRITE_TOKEN) return;

  try {
    await del(url);
  } catch (error) {
    console.error('[uploads] failed to delete blob', url, error);
  }
}
