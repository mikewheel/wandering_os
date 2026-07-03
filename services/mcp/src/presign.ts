import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

export type Presigner = (s3Key: string) => Promise<string>

/** 15-min presigned GET on asset objects only (PRD §7.3). */
export function createS3Presigner(s3: S3Client, bucket: string, ttlSec = 900): Presigner {
  return (s3Key) =>
    getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: s3Key }), {
      expiresIn: ttlSec,
    })
}
