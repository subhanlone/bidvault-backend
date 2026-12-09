import { beforeEach, describe, expect, it, vi } from 'vitest';

const cloudinaryMock = vi.hoisted(() => ({
  config: vi.fn(),
  utils: {
    api_sign_request: vi.fn(() => 'fake-signature'),
    private_download_url: vi.fn(() => 'https://api.example.test/private-download'),
  },
  api: { resource: vi.fn(), resources: vi.fn() },
  uploader: { destroy: vi.fn() },
}));

vi.mock('cloudinary', () => ({ v2: cloudinaryMock }));

import { env } from '../src/config/env.js';
import { kycFolder } from '../src/config/kyc.js';
import {
  deleteKycImages,
  isAuthenticatedAsset,
  isOwnKycPublicId,
  listKycUploads,
  privateImageUrl,
  signKycUpload,
} from '../src/services/kyc-storage.service.js';

const folder = kycFolder(env.KYC_ENV);
const ownId = (userId: string, tail = '3f2b8c1e-aaaa-bbbb-cccc-0123456789ab') => `${folder}/kyc-${userId}-${tail}`;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('signKycUpload', () => {
  it('signs exactly allowed_formats, folder, format, headers, public_id, timestamp and type', () => {
    signKycUpload('user-1');
    expect(cloudinaryMock.utils.api_sign_request).toHaveBeenCalledTimes(1);
    const [params, secret] = cloudinaryMock.utils.api_sign_request.mock.calls[0] as unknown as [
      Record<string, unknown>,
      string,
    ];
    expect(Object.keys(params).sort()).toEqual([
      'allowed_formats',
      'folder',
      'format',
      'headers',
      'public_id',
      'timestamp',
      'type',
    ]);
    expect(secret).toBe(env.CLOUDINARY_API_SECRET);
  });

  it('returns the signed values the client must send back, with one fresh public id per call', () => {
    const first = signKycUpload('user-1');
    const second = signKycUpload('user-1');
    expect(first).toMatchObject({
      signature: 'fake-signature',
      apiKey: env.CLOUDINARY_API_KEY,
      cloudName: env.CLOUDINARY_CLOUD_NAME,
      folder,
      format: 'jpg',
      type: 'authenticated',
      allowedFormats: 'jpg,png,webp',
      headers: 'X-Robots-Tag: noindex',
    });
    expect(first.publicId).toMatch(/^kyc-user-1-[0-9a-f-]{36}$/);
    expect(second.publicId).not.toBe(first.publicId);
  });

  it('produces a public id that isOwnKycPublicId accepts once Cloudinary prefixes the folder', () => {
    const signed = signKycUpload('user-1');
    expect(isOwnKycPublicId(`${signed.folder}/${signed.publicId}`, 'user-1')).toBe(true);
  });
});

describe('isOwnKycPublicId', () => {
  it('accepts the user\'s own id', () => {
    expect(isOwnKycPublicId(ownId('user-1'), 'user-1')).toBe(true);
  });

  it('refuses another user\'s id', () => {
    expect(isOwnKycPublicId(ownId('user-2'), 'user-1')).toBe(false);
  });

  it('refuses a user id that is only a prefix of the real one', () => {
    expect(isOwnKycPublicId(ownId('user-12'), 'user-1')).toBe(false);
  });

  it('refuses another environment\'s folder', () => {
    expect(env.KYC_ENV).toBe('test');
    expect(isOwnKycPublicId('bidvault/kyc/production/kyc-user-1-abc', 'user-1')).toBe(false);
  });

  it('refuses a listing image id', () => {
    expect(isOwnKycPublicId('bidvault/listings/listing-user-1-abc', 'user-1')).toBe(false);
  });

  it('refuses path tricks after the prefix', () => {
    expect(isOwnKycPublicId(ownId('user-1', '../../listings/x'), 'user-1')).toBe(false);
    expect(isOwnKycPublicId(ownId('user-1', 'a/b'), 'user-1')).toBe(false);
    expect(isOwnKycPublicId(ownId('user-1', ''), 'user-1')).toBe(false);
  });
});

describe('privateImageUrl', () => {
  it('asks for a five-minute authenticated download link', () => {
    const before = Math.floor(Date.now() / 1000);
    expect(privateImageUrl(ownId('user-1'))).toBe('https://api.example.test/private-download');
    const after = Math.floor(Date.now() / 1000);
    const [publicId, format, options] = cloudinaryMock.utils.private_download_url.mock.calls[0] as unknown as [
      string,
      string,
      { type: string; expires_at: number },
    ];
    expect(publicId).toBe(ownId('user-1'));
    expect(format).toBe('jpg');
    expect(options.type).toBe('authenticated');
    expect(options.expires_at).toBeGreaterThanOrEqual(before + 295);
    expect(options.expires_at).toBeLessThanOrEqual(after + 305);
  });
});

describe('isAuthenticatedAsset', () => {
  it('is true when the asset exists with type authenticated', async () => {
    cloudinaryMock.api.resource.mockResolvedValue({ type: 'authenticated' });
    await expect(isAuthenticatedAsset(ownId('user-1'))).resolves.toBe(true);
    expect(cloudinaryMock.api.resource).toHaveBeenCalledWith(ownId('user-1'), { type: 'authenticated' });
  });

  it('is false when Cloudinary says not found', async () => {
    cloudinaryMock.api.resource.mockRejectedValue({ error: { http_code: 404, message: 'Resource not found - secret-id' } });
    await expect(isAuthenticatedAsset(ownId('user-1'))).resolves.toBe(false);
  });

  it('throws a sanitised error that carries neither the public id nor the Cloudinary message', async () => {
    cloudinaryMock.api.resource.mockRejectedValue({ error: { http_code: 500, message: `boom ${ownId('user-1')}` } });
    const error = await isAuthenticatedAsset(ownId('user-1')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(JSON.stringify(error)).not.toContain('user-1');
    expect((error as Error).message).not.toContain('user-1');
    expect((error as Error).message).not.toContain('boom');
  });
});

describe('deleteKycImages', () => {
  it('destroys each id as an authenticated asset and invalidates the CDN', async () => {
    cloudinaryMock.uploader.destroy.mockResolvedValue({ result: 'ok' });
    await deleteKycImages([ownId('user-1', 'a'), ownId('user-1', 'b')]);
    expect(cloudinaryMock.uploader.destroy).toHaveBeenCalledTimes(2);
    expect(cloudinaryMock.uploader.destroy).toHaveBeenCalledWith(ownId('user-1', 'a'), {
      type: 'authenticated',
      invalidate: true,
    });
  });

  it('counts a not-found result as done', async () => {
    cloudinaryMock.uploader.destroy.mockResolvedValue({ result: 'not found' });
    await expect(deleteKycImages([ownId('user-1')])).resolves.toBeUndefined();
  });

  it('does nothing for an empty list', async () => {
    await deleteKycImages([]);
    expect(cloudinaryMock.uploader.destroy).not.toHaveBeenCalled();
  });

  it('tries every id, then throws a sanitised error when one fails', async () => {
    cloudinaryMock.uploader.destroy
      .mockRejectedValueOnce({ error: { http_code: 500, message: 'leaks the-id' } })
      .mockResolvedValueOnce({ result: 'ok' });
    const error = await deleteKycImages([ownId('user-1', 'a'), ownId('user-1', 'b')]).catch((e: unknown) => e);
    expect(cloudinaryMock.uploader.destroy).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain('user-1');
    expect((error as Error).message).not.toContain('leaks');
  });

  it('treats an unexpected result string as a failure', async () => {
    cloudinaryMock.uploader.destroy.mockResolvedValue({ result: 'weird' });
    await expect(deleteKycImages([ownId('user-1')])).rejects.toThrow();
  });
});

describe('listKycUploads', () => {
  it('lists authenticated assets under this environment\'s folder and follows next_cursor', async () => {
    cloudinaryMock.api.resources
      .mockResolvedValueOnce({
        resources: [{ public_id: ownId('user-1', 'a'), created_at: '2026-12-01T10:00:00Z' }],
        next_cursor: 'cursor-2',
      })
      .mockResolvedValueOnce({
        resources: [{ public_id: ownId('user-2', 'b'), created_at: '2026-12-02T10:00:00Z' }],
      });
    const uploads = await listKycUploads();
    expect(uploads).toEqual([
      { publicId: ownId('user-1', 'a'), createdAt: new Date('2026-12-01T10:00:00Z') },
      { publicId: ownId('user-2', 'b'), createdAt: new Date('2026-12-02T10:00:00Z') },
    ]);
    expect(cloudinaryMock.api.resources).toHaveBeenCalledTimes(2);
    expect(cloudinaryMock.api.resources.mock.calls[0]?.[0]).toMatchObject({
      type: 'authenticated',
      prefix: `${folder}/`,
    });
    expect(cloudinaryMock.api.resources.mock.calls[1]?.[0]).toMatchObject({ next_cursor: 'cursor-2' });
  });
});
