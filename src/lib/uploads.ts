import { randomBytes } from 'node:crypto';
import { v2 as cloudinary, type UploadApiOptions, type UploadApiResponse } from 'cloudinary';
import { UploadRejectedError, UploadStoreError } from './errors.js';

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

const DELIVERY_HOST = 'res.cloudinary.com';

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  return signature.every((byte, i) => bytes[offset + i] === byte);
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

export function sniffImageType(bytes: Uint8Array): AllowedImageType | null {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';

  const header6 = asciiAt(bytes, 0, 6);
  if (header6 === 'GIF87a' || header6 === 'GIF89a') return 'image/gif';

  if (asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WEBP') return 'image/webp';

  if (asciiAt(bytes, 4, 4) === 'ftyp') {
    const brand = asciiAt(bytes, 8, 4);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
  }
  return null;
}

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

export interface CloudinaryCredentials {
  cloud_name: string;
  api_key: string;
  api_secret: string;
}

function parseCloudinaryUrl(value: string): CloudinaryCredentials | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'cloudinary:') return null;

  const credentials = {
    cloud_name: parsed.hostname,
    api_key: decodeURIComponent(parsed.username),
    api_secret: decodeURIComponent(parsed.password),
  };

  return credentials.cloud_name && credentials.api_key && credentials.api_secret
    ? credentials
    : null;
}

export function cloudinaryCredentials(): CloudinaryCredentials | null {
  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;

  if (CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET) {
    return {
      cloud_name: CLOUDINARY_CLOUD_NAME,
      api_key: CLOUDINARY_API_KEY,
      api_secret: CLOUDINARY_API_SECRET,
    };
  }

  return process.env.CLOUDINARY_URL ? parseCloudinaryUrl(process.env.CLOUDINARY_URL) : null;
}

export function isUploadConfigured(): boolean {
  return cloudinaryCredentials() !== null;
}

function configure(): void {
  const credentials = cloudinaryCredentials();

  if (!credentials) {
    throw new UploadStoreError(
      'Uploads are not configured: set CLOUDINARY_URL (or CLOUDINARY_CLOUD_NAME, ' +
        'CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET). The values are on the ' +
        'Cloudinary dashboard under Settings → API Keys. CLOUDINARY_URL must look ' +
        'like cloudinary://<api_key>:<api_secret>@<cloud_name>.',
    );
  }

  cloudinary.config({ ...credentials, secure: true });
}

export interface UploadedImage {
  url: string;
  contentType: AllowedImageType;
  bytes: number;
}

function uploadBuffer(buffer: Buffer, options: UploadApiOptions): Promise<UploadApiResponse> {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(options, (error, result) => {
      if (error) return reject(error);
      if (!result) return reject(new Error('Cloudinary returned no result.'));
      resolve(result);
    });
    stream.end(buffer);
  });
}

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

  configure();

  const publicId = `${safeBaseName(originalName)}-${randomBytes(5).toString('hex')}`;

  let result: UploadApiResponse;
  try {
    result = await uploadBuffer(buffer, {
      folder: prefix,
      public_id: publicId,
      resource_type: 'image',
      overwrite: false,
      format: EXTENSION[contentType],
    });
  } catch (error) {
    const detail =
      typeof error === 'object' && error !== null && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);

    if (/invalid signature|api_key|unauthorized|disabled account/i.test(detail)) {
      throw new UploadStoreError(
        `Cloudinary rejected the credentials for this deployment: ${detail}`,
      );
    }

    throw new UploadStoreError(`Cloudinary rejected the upload: ${detail}`);
  }

  return { url: result.secure_url, contentType, bytes: buffer.byteLength };
}

export function publicIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' || parsed.hostname !== DELIVERY_HOST) return null;

  const marker = '/image/upload/';
  const at = parsed.pathname.indexOf(marker);
  if (at === -1) return null;

  const segments = parsed.pathname.slice(at + marker.length).split('/').filter(Boolean);

  while (segments.length > 1) {
    const first = segments[0] ?? '';
    const isVersion = /^v\d+$/.test(first);
    const isTransform = /^[a-z]{1,3}_[^/]*$/.test(first) || first.includes(',');
    if (!isVersion && !isTransform) break;
    segments.shift();
  }

  const last = segments.at(-1);
  if (!last) return null;

  segments[segments.length - 1] = last.replace(/\.[^./]+$/, '');
  const id = segments.join('/');
  return id || null;
}

export async function renameImage(
  url: string | null | undefined,
  toPrefix: string,
): Promise<string | null> {
  const publicId = publicIdFromUrl(url);
  if (!publicId || !isUploadConfigured()) return null;

  const basename = publicId.split('/').at(-1);
  if (!basename) return null;

  const target = `${toPrefix}/${basename}`;
  if (target === publicId) return null;

  try {
    configure();
    const result = await cloudinary.uploader.rename(publicId, target, {
      resource_type: 'image',
      overwrite: false,
      invalidate: true,
    });
    return result.secure_url;
  } catch (error) {
    console.error('[uploads] failed to move Cloudinary asset', publicId, '->', target, error);
    return null;
  }
}

export async function removeImage(url: string | null | undefined): Promise<void> {
  const publicId = publicIdFromUrl(url);
  if (!publicId || !isUploadConfigured()) return;

  try {
    configure();
    await cloudinary.uploader.destroy(publicId, { resource_type: 'image', invalidate: true });
  } catch (error) {
    console.error('[uploads] failed to delete Cloudinary asset', publicId, error);
  }
}
