import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import sharp from 'sharp'

/**
 * Photo asks must SEE the image (PRD §8.1 step 2): fetch the attachment from
 * S3, downscale the longest edge to ≤ 1568 px, and attach as a base64 image
 * block. 1568 px is the standard-tier vision cap (where the API downsamples
 * anyway, ≤ 1568 visual tokens); Sonnet 5 is high-resolution tier and would
 * accept up to 2576 px on the long edge — but at up to ~3× the visual tokens
 * (≤ 4784). A trail snapshot doesn't need dense-document fidelity, so we keep
 * 1568 as a deliberate cost cap — the vision docs recommend exactly this
 * ("downsample images before sending to control token costs") — and it stays
 * the hard API cap for the standard-tier WOS_MODEL haiku fallback. Verified
 * 2026-07-06 against
 * https://platform.claude.com/docs/en/build-with-claude/vision.md
 */
export const MAX_IMAGE_EDGE_PX = 1_568

export interface ReplyImage {
  mediaType: 'image/jpeg'
  base64: string
}

export async function downscaleToImageBlock(
  bytes: Uint8Array,
  maxEdge: number = MAX_IMAGE_EDGE_PX,
): Promise<ReplyImage> {
  const data = await sharp(bytes)
    .rotate() // bake EXIF orientation in before resizing
    .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer()
  return { mediaType: 'image/jpeg', base64: data.toString('base64') }
}

/** S3-backed image fetcher for the responder's ports. Throws → retry → DLT. */
export function createS3ImageFetcher(
  s3: S3Client,
  bucket: string,
): (s3Key: string) => Promise<ReplyImage> {
  return async (s3Key) => {
    const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: s3Key }))
    const bytes = await result.Body?.transformToByteArray()
    if (!bytes || bytes.length === 0) throw new Error(`empty asset body for ${s3Key}`)
    return downscaleToImageBlock(bytes)
  }
}
