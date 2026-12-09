import { v2 as cloudinary } from 'cloudinary';
import { env } from '../config/env.js';
import { KYC_IMAGE_URL_TTL_SECONDS, kycFolder } from '../config/kyc.js';

/**
 * The one module through which seller KYC talks to Cloudinary (spec 6.4). Nothing else imports
 * `cloudinary` for KYC images.
 *
 * KYC images are `type=authenticated`: the plain delivery URL does not serve them, and an admin
 * sees one only through a signed link that expires after KYC_IMAGE_URL_TTL_SECONDS.
 *
 * Global constraint: a Cloudinary error can carry public ids, so nothing here logs or rethrows
 * one. Failures become a KycStorageError that names only the operation.
 */

// The listing flow signs with the secret directly and never configures the SDK, but the Admin
// API, `destroy` and `private_download_url` read the SDK's global configuration.
cloudinary.config({
  cloud_name: env.CLOUDINARY_CLOUD_NAME,
  api_key: env.CLOUDINARY_API_KEY,
  api_secret: env.CLOUDINARY_API_SECRET,
  secure: true,
});

const ALLOWED_FORMATS = 'jpg,png,webp';
const FORMAT = 'jpg';
const TYPE = 'authenticated';
const RESPONSE_HEADERS = 'X-Robots-Tag: noindex';
const LIST_PAGE_SIZE = 500;

type Operation = 'isAuthenticatedAsset' | 'deleteKycImages' | 'listKycUploads';

/** A KYC storage failure. Carries the operation name only, never a public id or a Cloudinary message. */
export class KycStorageError extends Error {
  constructor(readonly operation: Operation) {
    super(`KYC storage operation failed: ${operation}`);
    this.name = 'KycStorageError';
  }
}

export interface KycUploadSignature {
  signature: string;
  timestamp: number;
  apiKey: string;
  cloudName: string;
  folder: string;
  publicId: string;
  format: 'jpg';
  type: 'authenticated';
  allowedFormats: string;
  headers: string;
}

/**
 * Signed upload parameters for one KYC photo. The client asks for one signature per photo: the
 * public id is signed, so reusing a signature would overwrite the first photo with the second.
 *
 * `publicId` is the id without the folder, exactly as signed; Cloudinary stores the asset under
 * `<folder>/<publicId>`, and that full id is what the upload response returns and what
 * isOwnKycPublicId checks when the client sends it back.
 *
 * Only parameters the Upload API recognises may be signed (see the long comment on the listing
 * upload-signature route about `max_file_size`).
 */
export function signKycUpload(userId: string): KycUploadSignature {
  const timestamp = Math.round(Date.now() / 1000);
  const folder = kycFolder(env.KYC_ENV);
  const publicId = `kyc-${userId}-${crypto.randomUUID()}`;
  const signature = cloudinary.utils.api_sign_request(
    {
      timestamp,
      folder,
      public_id: publicId,
      format: FORMAT,
      type: TYPE,
      allowed_formats: ALLOWED_FORMATS,
      headers: RESPONSE_HEADERS,
    },
    env.CLOUDINARY_API_SECRET,
  );
  return {
    signature,
    timestamp,
    apiKey: env.CLOUDINARY_API_KEY,
    cloudName: env.CLOUDINARY_CLOUD_NAME,
    folder,
    publicId,
    format: FORMAT,
    type: TYPE,
    allowedFormats: ALLOWED_FORMATS,
    headers: RESPONSE_HEADERS,
  };
}

/**
 * True when `publicId` is a full Cloudinary id issued by signKycUpload to this user in this
 * KYC_ENV: the folder, then `kyc-<userId>-`, then a non-empty tail with no path separator and no `..`.
 */
export function isOwnKycPublicId(publicId: string, userId: string): boolean {
  const prefix = `${kycFolder(env.KYC_ENV)}/kyc-${userId}-`;
  if (!publicId.startsWith(prefix)) {
    return false;
  }
  const tail = publicId.slice(prefix.length);
  return tail.length > 0 && !tail.includes('/') && !tail.includes('..');
}

function httpCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const nested = (error as { error?: { http_code?: unknown } }).error?.http_code;
  const top = (error as { http_code?: unknown }).http_code;
  const code = nested ?? top;
  return typeof code === 'number' ? code : undefined;
}

/** True when an asset with this public id exists and is `type=authenticated`. */
export async function isAuthenticatedAsset(publicId: string): Promise<boolean> {
  try {
    await cloudinary.api.resource(publicId, { type: TYPE });
    return true;
  } catch (error) {
    if (httpCode(error) === 404) {
      return false;
    }
    throw new KycStorageError('isAuthenticatedAsset');
  }
}

/** A signed download link for an admin that expires after KYC_IMAGE_URL_TTL_SECONDS. */
export function privateImageUrl(publicId: string): string {
  return cloudinary.utils.private_download_url(publicId, FORMAT, {
    type: TYPE,
    expires_at: Math.floor(Date.now() / 1000) + KYC_IMAGE_URL_TTL_SECONDS,
  });
}

/**
 * Deletes the given images and invalidates their CDN copies. An image that is already gone counts
 * as deleted. Every id is attempted; if any fails, throws once at the end.
 */
export async function deleteKycImages(publicIds: string[]): Promise<void> {
  const outcomes = await Promise.allSettled(
    publicIds.map(async (publicId) => {
      const response = (await cloudinary.uploader.destroy(publicId, {
        type: TYPE,
        invalidate: true,
      })) as { result?: unknown };
      if (response.result !== 'ok' && response.result !== 'not found') {
        throw new Error('unexpected destroy result');
      }
    }),
  );
  if (outcomes.some((outcome) => outcome.status === 'rejected')) {
    throw new KycStorageError('deleteKycImages');
  }
}

interface ResourcesPage {
  resources: Array<{ public_id: string; created_at: string }>;
  next_cursor?: string;
}

/**
 * Every authenticated upload under this environment's KYC folder, with its creation time. The
 * orphan-age filter lives in the caller, where a test can exercise it.
 */
export async function listKycUploads(): Promise<Array<{ publicId: string; createdAt: Date }>> {
  const uploads: Array<{ publicId: string; createdAt: Date }> = [];
  try {
    let cursor: string | undefined;
    do {
      const page = (await cloudinary.api.resources({
        type: TYPE,
        prefix: `${kycFolder(env.KYC_ENV)}/`,
        max_results: LIST_PAGE_SIZE,
        ...(cursor && { next_cursor: cursor }),
      })) as ResourcesPage;
      for (const resource of page.resources) {
        uploads.push({ publicId: resource.public_id, createdAt: new Date(resource.created_at) });
      }
      cursor = page.next_cursor;
    } while (cursor);
  } catch {
    throw new KycStorageError('listKycUploads');
  }
  return uploads;
}
