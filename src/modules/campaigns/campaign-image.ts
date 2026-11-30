import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { detectMediaMime, MAX_MEDIA_UPLOAD_BYTES } from '../media/media-validation';
import type { MediaScannerPort } from '../media/media-ports';

/** Decode and sanitize a platform-owned public campaign raster before publication. */
export async function prepareCampaignImage(bytes: Buffer, scanner: MediaScannerPort): Promise<{ bytes: Buffer; mimeType: 'image/webp'; sha256: string; width: number; height: number }> {
  if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > MAX_MEDIA_UPLOAD_BYTES || !detectMediaMime(bytes)) throw new Error('Invalid campaign image');
  if (!scanner.isConfigured() || await scanner.scan(bytes) !== 'CLEAN') throw new Error('Campaign image scan failed');
  try {
    const result = await sharp(bytes, { failOn: 'error', limitInputPixels: 40_000_000, sequentialRead: true })
      .rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82, effort: 4 }).toBuffer({ resolveWithObject: true });
    if (!result.info.width || !result.info.height) throw new Error('Invalid image dimensions');
    return { bytes: result.data, mimeType: 'image/webp', sha256: createHash('sha256').update(result.data).digest('hex'), width: result.info.width, height: result.info.height };
  } catch {
    throw new Error('Invalid campaign image');
  }
}
