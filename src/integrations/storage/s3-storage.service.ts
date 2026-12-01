import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  HeadObjectCommandOutput,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import * as crypto from 'crypto';
import { StorageConfig } from '../../config/storage.config';

export interface PresignedUploadResult {
  uploadUrl: string;
  expiresAt: Date;
}

export interface PresignedDownloadResult {
  downloadUrl: string;
  expiresAt: Date;
}

export interface VerifyObjectResult {
  verified: boolean;
  actualSize?: number;
  etag?: string;
}

@Injectable()
export class S3StorageService {
  private readonly logger = new Logger(S3StorageService.name);
  readonly s3Client: S3Client;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly endpoint?: string;
  readonly publicEndpoint?: string;
  readonly forcePathStyle: boolean;
  readonly signedUrlTtl: number;
  readonly readUrlTtl: number;
  readonly signReadUrls: boolean;
  readonly publicBaseUrl?: string;
  readonly verifyAttempts: number;
  readonly verifyRetryDelayMs: number;

  constructor(private readonly configService: ConfigService) {
    const config = this.configService.get<StorageConfig>('storage');
    this.region = config?.region || process.env.AWS_REGION || 'ap-southeast-1';
    this.bucket = config?.bucket || process.env.AWS_S3_BUCKET || 'taca-product-media-prod';
    this.accessKeyId = config?.accessKeyId || process.env.AWS_ACCESS_KEY_ID || 'minioadmin';
    this.secretAccessKey =
      config?.secretAccessKey || process.env.AWS_SECRET_ACCESS_KEY || 'minioadmin';
    this.endpoint =
      config?.endpoint?.trim() || process.env.AWS_S3_ENDPOINT?.trim() || 'http://localhost:9000';
    this.publicEndpoint =
      config?.publicEndpoint?.trim() ||
      process.env.AWS_S3_PUBLIC_ENDPOINT?.trim() ||
      this.endpoint;
    this.forcePathStyle = config?.forcePathStyle ?? process.env.AWS_S3_FORCE_PATH_STYLE === 'true';
    this.signedUrlTtl =
      config?.signedUrlTtl || parseInt(process.env.MEDIA_SIGNED_URL_TTL || '600', 10);
    this.publicBaseUrl =
      config?.publicBaseUrl || process.env.CDN_BASE_URL || process.env.AWS_S3_PUBLIC_URL;
    this.readUrlTtl = config?.readUrlTtl || parseInt(process.env.MEDIA_READ_URL_TTL || '3600', 10);
    const signReadUrlsEnv = process.env.MEDIA_SIGN_READ_URLS;
    this.signReadUrls =
      config?.signReadUrls ??
      (signReadUrlsEnv !== undefined ? signReadUrlsEnv === 'true' : !this.publicBaseUrl);
    this.verifyAttempts = Math.max(1, config?.verifyAttempts ?? 4);
    this.verifyRetryDelayMs = Math.max(0, config?.verifyRetryDelayMs ?? 500);

    this.s3Client = new S3Client({
      region: this.region,
      credentials: {
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
      },
      endpoint: this.endpoint,
      forcePathStyle: this.forcePathStyle,
    });
  }

  /**
   * Generates an AWS SigV4 Presigned PUT URL for direct client upload to S3/MinIO.
   * TTL defaults to 600s (10 minutes).
   */
  async generatePresignedUploadUrl(
    objectKey: string,
    _contentType: string,
    _sizeBytes: number,
  ): Promise<PresignedUploadResult> {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.substring(0, 8);
    const ttlSeconds = this.signedUrlTtl;
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

    const cleanKey = objectKey.replace(/^\//, '');
    const credential = `${this.accessKeyId}/${dateStamp}/${this.region}/s3/aws4_request`;

    let endpointUrl = this.endpoint || 'https://s3.amazonaws.com';
    if (!endpointUrl.startsWith('http://') && !endpointUrl.startsWith('https://')) {
      endpointUrl = `https://${endpointUrl}`;
    }
    const urlObj = new URL(endpointUrl);
    const host = urlObj.host;

    let canonicalUri: string;
    if (this.forcePathStyle) {
      canonicalUri = `/${this.bucket}/${cleanKey.split('/').map(encodeURIComponent).join('/')}`;
    } else {
      canonicalUri = `/${cleanKey.split('/').map(encodeURIComponent).join('/')}`;
    }

    const queryParams: Record<string, string> = {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': credential,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': ttlSeconds.toString(),
      'X-Amz-SignedHeaders': 'host',
    };

    const canonicalQueryString = Object.keys(queryParams)
      .sort()
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(queryParams[k])}`)
      .join('&');

    const canonicalHeaders = `host:${host}\n`;
    const signedHeaders = 'host';
    const payloadHash = 'UNSIGNED-PAYLOAD';

    const canonicalRequest = [
      'PUT',
      canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      `${dateStamp}/${this.region}/s3/aws4_request`,
      crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
    ].join('\n');

    const signingKey = this.getSignatureKey(this.secretAccessKey, dateStamp, this.region, 's3');
    const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

    const uploadUrl = `${urlObj.origin}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;

    return {
      uploadUrl,
      expiresAt,
    };
  }

  /**
   * Generates an AWS SigV4 Presigned GET URL for downloading objects directly from S3/MinIO.
   * Uses `publicEndpoint` (falling back to `endpoint`) so browser-facing URLs are signed
   * with the exact protocol, host, port, and base path the client will send.
   */
  async generatePresignedDownloadUrl(
    objectKey: string,
    ttlSeconds: number = this.signedUrlTtl,
  ): Promise<PresignedDownloadResult> {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.substring(0, 8);
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

    const cleanKey = objectKey.replace(/^\//, '');
    const credential = `${this.accessKeyId}/${dateStamp}/${this.region}/s3/aws4_request`;

    let endpointUrl = this.publicEndpoint || this.endpoint || 'https://s3.amazonaws.com';
    if (!endpointUrl.startsWith('http://') && !endpointUrl.startsWith('https://')) {
      endpointUrl = `https://${endpointUrl}`;
    }
    const urlObj = new URL(endpointUrl);
    const host = urlObj.host;
    const basePath = urlObj.pathname.replace(/\/+$/, '');
    const encodedKey = cleanKey.split('/').map(encodeURIComponent).join('/');
    const bucketSegment = `/${encodeURIComponent(this.bucket)}`;

    let canonicalUri: string;
    if (this.forcePathStyle) {
      if (basePath === bucketSegment || basePath.endsWith(bucketSegment)) {
        canonicalUri = `${basePath}/${encodedKey}`;
      } else {
        canonicalUri = `${basePath}${bucketSegment}/${encodedKey}`;
      }
    } else {
      canonicalUri = `${basePath}/${encodedKey}`;
    }

    const queryParams: Record<string, string> = {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': credential,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': ttlSeconds.toString(),
      'X-Amz-SignedHeaders': 'host',
    };

    const canonicalQueryString = Object.keys(queryParams)
      .sort()
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(queryParams[k])}`)
      .join('&');

    const canonicalHeaders = `host:${host}\n`;
    const signedHeaders = 'host';
    const payloadHash = 'UNSIGNED-PAYLOAD';

    const canonicalRequest = [
      'GET',
      canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      `${dateStamp}/${this.region}/s3/aws4_request`,
      crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
    ].join('\n');

    const signingKey = this.getSignatureKey(this.secretAccessKey, dateStamp, this.region, 's3');
    const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

    const downloadUrl = `${urlObj.origin}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;

    return {
      downloadUrl,
      expiresAt,
    };
  }

  /**
   * Convenience helper returning only the Presigned GET URL string.
   */
  async getPresignedGetUrl(objectKey: string, ttlSeconds?: number): Promise<string> {
    const { downloadUrl } = await this.generatePresignedDownloadUrl(objectKey, ttlSeconds);
    return downloadUrl;
  }

  /**
   * Uploads an in-memory buffer directly to S3/MinIO bucket.
   */
  async uploadBuffer(
    objectKey: string,
    buffer: Buffer,
    contentType: string,
    contentDisposition?: string,
  ): Promise<void> {
    const cleanKey = objectKey.replace(/^\//, '');
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: cleanKey,
      Body: buffer,
      ContentType: contentType,
      ...(contentDisposition ? { ContentDisposition: contentDisposition } : {}),
    });
    await this.s3Client.send(command);
  }

  /**
   * Downloads an object from S3 as a complete Buffer with size bound check.
   */
  async downloadBuffer(
    objectKey: string,
    maxSizeBytes: number = 20 * 1024 * 1024,
  ): Promise<Buffer> {
    if (!objectKey || typeof objectKey !== 'string' || !objectKey.trim()) {
      throw new Error('S3 objectKey must be a non-empty string');
    }
    const cleanKey = objectKey.replace(/^\//, '');
    if (cleanKey.includes('..') || cleanKey.includes('\\')) {
      throw new Error('S3 objectKey contains invalid path traversal sequences');
    }
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: cleanKey,
    });
    const response = await this.s3Client.send(command);
    if (!response.Body) {
      throw new Error(`S3 response body is empty for key: ${objectKey}`);
    }
    if (response.ContentLength && response.ContentLength > maxSizeBytes) {
      const bodyStream = response.Body as any;
      if (typeof bodyStream?.destroy === 'function') {
        bodyStream.destroy();
      }
      throw new Error(`S3 object ${objectKey} exceeds max size of ${maxSizeBytes} bytes`);
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const stream = response.Body as unknown as NodeJS.ReadableStream;
    for await (const chunk of stream) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
      totalBytes += buf.length;
      if (totalBytes > maxSizeBytes) {
        if (typeof (stream as any)?.destroy === 'function') {
          (stream as any).destroy();
        }
        throw new Error(
          `S3 download exceeded max size of ${maxSizeBytes} bytes for key ${objectKey}`,
        );
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }

  /**
   * Deletes multiple objects from the S3 bucket in batches of up to 1000 keys.
   * Catches errors and logs warnings to avoid interrupting transaction rollbacks.
   */
  async deleteObjects(keys: string[]): Promise<void> {
    if (!keys || keys.length === 0) {
      return;
    }

    const cleanKeys = keys
      .filter((k) => typeof k === 'string' && k.trim().length > 0)
      .map((k) => k.replace(/^\//, ''));

    if (cleanKeys.length === 0) {
      return;
    }

    const BATCH_SIZE = 1000;
    for (let i = 0; i < cleanKeys.length; i += BATCH_SIZE) {
      const batch = cleanKeys.slice(i, i + BATCH_SIZE);
      try {
        const command = new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: {
            Objects: batch.map((Key) => ({ Key })),
            Quiet: true,
          },
        });
        const response = await this.s3Client.send(command);
        if (response?.Errors && response.Errors.length > 0) {
          this.logger.warn(
            `Failed to delete ${response.Errors.length} objects in S3: ${JSON.stringify(response.Errors)}`,
          );
        }
      } catch (error: unknown) {
        const errMsg = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Failed to delete S3 objects batch (${batch.length} keys): ${errMsg}`);
      }
    }
  }

  /**
   * HEAD có thử lại: storage S3-compatible (rclone trên Google Drive...) có thể chưa thấy object
   * ngay sau khi client PUT xong, hoặc trả lỗi tạm thời ở request đầu. Chỉ thử lại khi HEAD lỗi;
   * lệch size/sha256 là kết quả cuối cùng, không thử lại.
   */
  private async headWithRetry(
    command: HeadObjectCommand,
    key: string,
  ): Promise<HeadObjectCommandOutput> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.verifyAttempts; attempt++) {
      try {
        return await this.s3Client.send(command);
      } catch (error: unknown) {
        lastError = error;
        if (attempt < this.verifyAttempts) {
          this.logger.debug(
            `HEAD ${key} failed (attempt ${attempt}/${this.verifyAttempts}), retrying`,
          );
          await new Promise((resolve) => setTimeout(resolve, this.verifyRetryDelayMs * attempt));
        }
      }
    }
    throw lastError;
  }

  /**
   * Verifies that the object was successfully uploaded to S3/MinIO via HEAD request.
   */
  async verifyObjectUploaded(
    objectKey: string,
    expectedSha256?: string,
    expectedSize?: number,
  ): Promise<VerifyObjectResult> {
    try {
      const cleanKey = objectKey.replace(/^\//, '');
      const command = new HeadObjectCommand({
        Bucket: this.bucket,
        Key: cleanKey,
      });
      const response = await this.headWithRetry(command, cleanKey);
      const actualSize = response.ContentLength ?? 0;
      const etag = response.ETag?.replace(/"/g, '') ?? '';

      if (expectedSize !== undefined && actualSize !== expectedSize) {
        this.logger.warn(
          `Object size mismatch for key=${cleanKey}: expected=${expectedSize}, actual=${actualSize}`,
        );
        return { verified: false, actualSize, etag };
      }

      const metaSha256 = response.Metadata?.['sha256'] || response.Metadata?.['sha-256'];
      if (
        expectedSha256 &&
        metaSha256 &&
        metaSha256.toLowerCase() !== expectedSha256.toLowerCase()
      ) {
        this.logger.warn(
          `Object SHA-256 mismatch for key=${cleanKey}: expected=${expectedSha256}, actual=${metaSha256}`,
        );
        return { verified: false, actualSize, etag };
      }

      return { verified: true, actualSize, etag };
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Failed to verify object upload for key=${objectKey}: ${errMsg}`);
      return { verified: false };
    }
  }

  /**
   * Resolves a browser-accessible read URL for a media object key.
   * Uses CDN/public proxy URL when configured; otherwise signs an AWS SigV4
   * Presigned GET URL so private S3/MinIO buckets do not return 403 Forbidden.
   */
  async resolveMediaUrl(objectKey: string): Promise<string> {
    if (this.signReadUrls) {
      const { downloadUrl } = await this.generatePresignedDownloadUrl(objectKey, this.readUrlTtl);
      return downloadUrl;
    }
    return this.getPublicUrl(objectKey);
  }

  /**
   * Resolves the public accessible URL for a given object key.
   */
  getPublicUrl(objectKey: string): string {
    const cleanKey = objectKey.replace(/^\//, '');
    if (this.publicBaseUrl) {
      return `${this.publicBaseUrl.replace(/\/$/, '')}/${cleanKey}`;
    }

    let endpointUrl = this.endpoint || 'https://s3.amazonaws.com';
    if (!endpointUrl.startsWith('http://') && !endpointUrl.startsWith('https://')) {
      endpointUrl = `https://${endpointUrl}`;
    }
    const cleanEndpoint = endpointUrl.replace(/\/$/, '');

    if (this.forcePathStyle) {
      return `${cleanEndpoint}/${this.bucket}/${cleanKey}`;
    }
    return `https://${this.bucket}.s3.${this.region}.amazonaws.com/${cleanKey}`;
  }

  private getSignatureKey(
    key: string,
    dateStamp: string,
    regionName: string,
    serviceName: string,
  ): Buffer {
    const kDate = crypto
      .createHmac('sha256', 'AWS4' + key)
      .update(dateStamp)
      .digest();
    const kRegion = crypto.createHmac('sha256', kDate).update(regionName).digest();
    const kService = crypto.createHmac('sha256', kRegion).update(serviceName).digest();
    const kSigning = crypto.createHmac('sha256', kService).update('aws4_request').digest();
    return kSigning;
  }
}