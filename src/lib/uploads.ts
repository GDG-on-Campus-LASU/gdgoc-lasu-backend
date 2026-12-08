/**
 * Image uploads, stored in Cloudinary.
 *
 * Cloudinary rather than the filesystem because serverless filesystems are
 * ephemeral and read-only at runtime: anything written beside the code
 * vanishes on the next deploy and is invisible to other instances meanwhile.
 * The database keeps only the returned URL.
 *
 * The content type is sniffed from the file's own leading bytes rather than
 * taken from the multipart part's Content-Type header or its filename, both of
 * which the client controls. The upload is also pinned to `resource_type:
 * 'image'`, so a file called "avatar.jpg.html" is refused here or stored as an
 * image — it cannot end up served as HTML from the delivery domain.
 *
 * Uploads are unsigned-proof: the API secret stays server-side and the browser
 * never talks to Cloudinary directly, so there is no upload preset to lock
 * down. Delivery URLs are public (`secure_url`), which is what the website
 * needs to show them to every visitor.
 */
import { randomBytes } from 'node:crypto';
import { v2 as cloudinary, type UploadApiOptions, type UploadApiResponse } from 'cloudinary';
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

/** Only URLs on this host are ours to delete. */
const DELIVERY_HOST = 'res.cloudinary.com';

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

/** Slug-safe basename; the delivery extension comes from the sniffed type. */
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

/** cloudinary://<api_key>:<api_secret>@<cloud_name> */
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

/**
 * The credentials this deployment will upload with, or null if it cannot.
 *
 * CLOUDINARY_URL is parsed here rather than left to the SDK, which looks the
 * variable up once when its config is first touched and then only *merges*
 * later `config({...})` calls. Because `import` is hoisted above loadEnv(),
 * the SDK is loaded before .env has been read locally, so it would cache an
 * empty config and every upload would fail with a 503 — while working on
 * Vercel, where the variables are injected before the process starts. Reading
 * the environment ourselves, per call, makes load order irrelevant.
 */
export function cloudinaryCredentials(): CloudinaryCredentials | null {
  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;

  // The explicit triple wins, which makes an override predictable.
  if (CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET) {
    return {
      cloud_name: CLOUDINARY_CLOUD_NAME,
      api_key: CLOUDINARY_API_KEY,
      api_secret: CLOUDINARY_API_SECRET,
    };
  }

  return process.env.CLOUDINARY_URL ? parseCloudinaryUrl(process.env.CLOUDINARY_URL) : null;
}

/**
 * True when this deployment has usable credentials.
 *
 * A malformed CLOUDINARY_URL counts as unconfigured, so /health says so rather
 * than reporting the variable's mere presence.
 */
export function isUploadConfigured(): boolean {
  return cloudinaryCredentials() !== null;
}

/** Applies credentials to the SDK. Called per request, never at import. */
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

/** Buffer upload, promisified — the SDK's buffer path is stream-only. */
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

  configure();

  // Two people uploading "photo.jpg" must not collide, and a new photo for one
  // member must not silently replace another's. The suffix is ours rather than
  // the SDK's `unique_filename`, which is ignored when public_id is given.
  const publicId = `${safeBaseName(originalName)}-${randomBytes(5).toString('hex')}`;

  let result: UploadApiResponse;
  try {
    result = await uploadBuffer(buffer, {
      folder: prefix,
      public_id: publicId,
      // Never let Cloudinary infer "raw" or "video" from the bytes: an asset
      // stored as raw is served with its own content type.
      resource_type: 'image',
      // The id already carries a random suffix, so a collision here means a
      // genuine clash we would rather hear about than overwrite.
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

/**
 * The public id a delivery URL refers to, or null if the URL is not ours.
 *
 * Cloudinary deletes by public id, not by URL, and the database stores only
 * the URL — so it has to be read back out. Exported for its own sake because
 * the parsing is the fiddly part: the path may carry a version segment
 * (`v1699999999`) and transformation segments (`w_400,c_fill`) before the id,
 * and the id itself may contain slashes from its folder.
 */
export function publicIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' || parsed.hostname !== DELIVERY_HOST) return null;

  // /<cloud>/image/upload/<...>/<public_id>.<ext>
  const marker = '/image/upload/';
  const at = parsed.pathname.indexOf(marker);
  if (at === -1) return null;

  const segments = parsed.pathname.slice(at + marker.length).split('/').filter(Boolean);

  // Drop the version and any transformation segments that precede the id.
  while (segments.length > 1) {
    const first = segments[0] ?? '';
    const isVersion = /^v\d+$/.test(first);
    const isTransform = /^[a-z]{1,3}_[^/]*$/.test(first) || first.includes(',');
    if (!isVersion && !isTransform) break;
    segments.shift();
  }

  const last = segments.at(-1);
  if (!last) return null;

  // The extension is a delivery detail; the public id does not include it.
  segments[segments.length - 1] = last.replace(/\.[^./]+$/, '');
  const id = segments.join('/');
  return id || null;
}

/**
 * Moves a stored image into another folder, returning its new URL.
 *
 * Used when a submission is approved: the photo was uploaded to `submissions/`
 * because an unreviewed image is not a team photo, and it belongs under
 * `team/` once a lead accepts it.
 *
 * Returns null when there is nothing to move — a URL that is not ours (a
 * /public path from the original static import), or a failed rename. Both mean
 * the caller should keep the URL it already has: the old one still serves, so
 * a failure here is untidy rather than broken, and it must not fail an
 * approval that has otherwise gone through.
 */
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
      // The name carries a random suffix already, so a clash would be a real
      // collision rather than a re-upload of the same photo.
      overwrite: false,
      invalidate: true,
    });
    return result.secure_url;
  } catch (error) {
    console.error('[uploads] failed to move Cloudinary asset', publicId, '->', target, error);
    return null;
  }
}

/**
 * Deletes a previously stored image, by URL.
 *
 * No-ops for the /public paths carried over from the original static import —
 * those are repo files, not Cloudinary assets. Failure is swallowed: an
 * orphaned asset is a cleanup chore, while a throw here would fail the delete
 * the caller actually asked for.
 */
export async function removeImage(url: string | null | undefined): Promise<void> {
  const publicId = publicIdFromUrl(url);
  if (!publicId || !isUploadConfigured()) return;

  try {
    configure();
    // invalidate clears the CDN copy too, so a replaced photo does not keep
    // being served from an edge cache for hours.
    await cloudinary.uploader.destroy(publicId, { resource_type: 'image', invalidate: true });
  } catch (error) {
    console.error('[uploads] failed to delete Cloudinary asset', publicId, error);
  }
}
