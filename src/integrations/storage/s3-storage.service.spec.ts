import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { DeleteObjectsCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { S3StorageService } from './s3-storage.service';

describe('S3StorageService', () => {
  let service: S3StorageService;
  let mockSend: jest.Mock;

  const mockConfig: Record<string, unknown> = {
    region: 'ap-southeast-1',
    accessKeyId: 'test-key-id',
    secretAccessKey: 'test-secret-key',
    bucket: 'test-bucket',
    endpoint: 'http://localhost:9000',
    forcePathStyle: true,
    signedUrlTtl: 600,
    publicBaseUrl: undefined,
    verifyAttempts: 3,
    verifyRetryDelayMs: 0,
  };

  beforeEach(async () => {
    mockSend = jest.fn();
    jest.spyOn(S3Client.prototype, 'send').mockImplementation(mockSend);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        S3StorageService,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'storage') return mockConfig;
              return null;
            }),
          },
        },
      ],
    }).compile();

    service = module.get<S3StorageService>(S3StorageService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('generatePresignedUploadUrl', () => {
    it('should generate valid AWS SigV4 presigned PUT URL with required query parameters', async () => {
      const objectKey = 'products/shop-1/product-1/media-1.webp';
      const contentType = 'image/webp';
      const sizeBytes = 1024;

      const result = await service.generatePresignedUploadUrl(objectKey, contentType, sizeBytes);

      expect(result).toBeDefined();
      expect(result.uploadUrl).toBeDefined();
      expect(result.expiresAt).toBeInstanceOf(Date);

      const parsedUrl = new URL(result.uploadUrl);
      expect(parsedUrl.pathname).toContain('/test-bucket/products/shop-1/product-1/media-1.webp');
      expect(parsedUrl.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
      expect(parsedUrl.searchParams.get('X-Amz-Credential')).toContain('test-key-id');
      expect(parsedUrl.searchParams.get('X-Amz-Expires')).toBe('600');
      expect(parsedUrl.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
      expect(parsedUrl.searchParams.get('X-Amz-Signature')).toBeDefined();
      expect(parsedUrl.searchParams.get('X-Amz-Signature')?.length).toBe(64);
    });

    it('should set expiresAt according to configured signedUrlTtl', async () => {
      const before = Date.now();
      const result = await service.generatePresignedUploadUrl('key.jpg', 'image/jpeg', 500);
      const after = Date.now();

      const expectedMin = before + 600 * 1000;
      const expectedMax = after + 600 * 1000;
      expect(result.expiresAt.getTime()).toBeGreaterThanOrEqual(expectedMin);
      expect(result.expiresAt.getTime()).toBeLessThanOrEqual(expectedMax);
    });
  });

  describe('verifyObjectUploaded', () => {
    it('should return verified: true when HEAD request succeeds with matching size and sha256', async () => {
      const sha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
      mockSend.mockResolvedValueOnce({
        ContentLength: 1024,
        ETag: '"d41d8cd98f00b204e9800998ecf8427e"',
        Metadata: { sha256 },
      });

      const result = await service.verifyObjectUploaded('test.webp', sha256, 1024);

      expect(result.verified).toBe(true);
      expect(result.actualSize).toBe(1024);
      expect(result.etag).toBe('d41d8cd98f00b204e9800998ecf8427e');
      expect(mockSend).toHaveBeenCalledWith(expect.any(HeadObjectCommand));
    });

    it('should return verified: false when size does not match expected size', async () => {
      mockSend.mockResolvedValueOnce({
        ContentLength: 2048,
        ETag: '"etag-123"',
      });

      const result = await service.verifyObjectUploaded('test.webp', undefined, 1024);

      expect(result.verified).toBe(false);
      expect(result.actualSize).toBe(2048);
    });

    it('should return verified: false when sha256 metadata does not match', async () => {
      mockSend.mockResolvedValueOnce({
        ContentLength: 1024,
        Metadata: { sha256: 'different-sha256' },
      });

      const result = await service.verifyObjectUploaded('test.webp', 'expected-sha256', 1024);

      expect(result.verified).toBe(false);
    });

    it('should return verified: false when HEAD object throws NotFound or NoSuchKey', async () => {
      const notFoundError = new Error('NotFound');
      notFoundError.name = 'NotFound';
      mockSend.mockRejectedValue(notFoundError);

      const result = await service.verifyObjectUploaded('nonexistent.webp');

      expect(result.verified).toBe(false);
      expect(mockSend).toHaveBeenCalledTimes(3);
    });

    it('should retry HEAD and verify when the object becomes visible after a transient error', async () => {
      const transient = new Error('UnknownError');
      transient.name = 'UnknownError';
      mockSend.mockRejectedValueOnce(transient).mockResolvedValueOnce({
        ContentLength: 1024,
        ETag: '"etag-retry"',
      });

      const result = await service.verifyObjectUploaded('late.webp', undefined, 1024);

      expect(result.verified).toBe(true);
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('should not retry when size mismatches (final answer)', async () => {
      mockSend.mockResolvedValueOnce({ ContentLength: 2048 });

      const result = await service.verifyObjectUploaded('test.webp', undefined, 1024);

      expect(result.verified).toBe(false);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });
  });

  describe('getPublicUrl', () => {
    it('should return path-style URL when forcePathStyle is true', () => {
      const url = service.getPublicUrl('products/shop-1/product-1/media-1.webp');
      expect(url).toBe('http://localhost:9000/test-bucket/products/shop-1/product-1/media-1.webp');
    });

    it('should return custom CDN URL if publicBaseUrl is configured', async () => {
      const customModule = await Test.createTestingModule({
        providers: [
          S3StorageService,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn(() => ({
                ...mockConfig,
                publicBaseUrl: 'https://cdn.example.com',
              })),
            },
          },
        ],
      }).compile();

      const customService = customModule.get<S3StorageService>(S3StorageService);
      const url = customService.getPublicUrl('products/shop-1/product-1/media-1.webp');
      expect(url).toBe('https://cdn.example.com/products/shop-1/product-1/media-1.webp');
    });
  });

  describe('generatePresignedDownloadUrl', () => {
    it('should generate valid AWS SigV4 presigned GET URL with configured signedUrlTtl (600s)', async () => {
      const objectKey = 'exports/products-shop-1-12345.xlsx';
      const result = await service.generatePresignedDownloadUrl(objectKey);

      expect(result).toBeDefined();
      expect(result.downloadUrl).toBeDefined();
      expect(result.expiresAt).toBeInstanceOf(Date);

      const parsedUrl = new URL(result.downloadUrl);
      expect(parsedUrl.pathname).toContain('/test-bucket/exports/products-shop-1-12345.xlsx');
      expect(parsedUrl.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
      expect(parsedUrl.searchParams.get('X-Amz-Credential')).toContain('test-key-id');
      expect(parsedUrl.searchParams.get('X-Amz-Expires')).toBe('600');
      expect(parsedUrl.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
      expect(parsedUrl.searchParams.get('X-Amz-Signature')).toBeDefined();
      expect(parsedUrl.searchParams.get('X-Amz-Signature')?.length).toBe(64);
    });

    it('should support custom ttlSeconds', async () => {
      const objectKey = 'exports/products-shop-1-12345.csv';
      const before = Date.now();
      const result = await service.generatePresignedDownloadUrl(objectKey, 900);
      const after = Date.now();

      const expectedMin = before + 900 * 1000;
      const expectedMax = after + 900 * 1000;
      expect(result.expiresAt.getTime()).toBeGreaterThanOrEqual(expectedMin);
      expect(result.expiresAt.getTime()).toBeLessThanOrEqual(expectedMax);
      const parsedUrl = new URL(result.downloadUrl);
      expect(parsedUrl.searchParams.get('X-Amz-Expires')).toBe('900');
    });

    it('should provide getPresignedGetUrl helper returning the downloadUrl string', async () => {
      const objectKey = 'products/shop-1/item.webp';
      const url = await service.getPresignedGetUrl(objectKey);
      expect(url).toBeDefined();
      const parsed = new URL(url);
      expect(parsed.pathname).toBe('/test-bucket/products/shop-1/item.webp');
      expect(parsed.searchParams.get('X-Amz-Expires')).toBe('600');
      expect(parsed.searchParams.get('X-Amz-Signature')).toBeDefined();
    });

    it('should use configured publicEndpoint host and origin instead of Docker-internal minio:9000', async () => {
      const dockerModule = await Test.createTestingModule({
        providers: [
          S3StorageService,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn(() => ({
                ...mockConfig,
                endpoint: 'http://minio:9000',
                publicEndpoint: 'http://localhost:9000',
              })),
            },
          },
        ],
      }).compile();

      const dockerService = dockerModule.get<S3StorageService>(S3StorageService);
      const result = await dockerService.generatePresignedDownloadUrl('images/test.jpg');

      const parsedUrl = new URL(result.downloadUrl);
      expect(parsedUrl.host).toBe('localhost:9000');
      expect(parsedUrl.origin).toBe('http://localhost:9000');
      expect(result.downloadUrl).not.toContain('minio:9000');
      expect(parsedUrl.pathname).toBe('/test-bucket/images/test.jpg');
    });

    it('should fallback to endpoint when publicEndpoint is not configured (backward compatibility)', async () => {
      const fallbackModule = await Test.createTestingModule({
        providers: [
          S3StorageService,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn(() => ({
                ...mockConfig,
                endpoint: 'http://minio:9000',
                publicEndpoint: undefined,
              })),
            },
          },
        ],
      }).compile();

      const fallbackService = fallbackModule.get<S3StorageService>(S3StorageService);
      const result = await fallbackService.generatePresignedDownloadUrl('images/test.jpg');

      const parsedUrl = new URL(result.downloadUrl);
      expect(parsedUrl.protocol).toBe('http:');
      expect(parsedUrl.host).toBe('minio:9000');
      expect(parsedUrl.origin).toBe('http://minio:9000');
      expect(parsedUrl.pathname).toBe('/test-bucket/images/test.jpg');
      expect(result.downloadUrl).not.toContain('localhost');
    });

    it('should sign Presigned GET with exact protocol, hostname, port, and path of production publicEndpoint', async () => {
      const crypto = await import('crypto');
      const prodModule = await Test.createTestingModule({
        providers: [
          S3StorageService,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn(() => ({
                ...mockConfig,
                endpoint: 'http://minio:9000',
                publicEndpoint: 'https://s3.prod.example.com:8443/storage/',
              })),
            },
          },
        ],
      }).compile();

      const prodService = prodModule.get<S3StorageService>(S3StorageService);
      const result = await prodService.generatePresignedDownloadUrl('products/cover.png', 900);

      const parsedUrl = new URL(result.downloadUrl);
      expect(parsedUrl.protocol).toBe('https:');
      expect(parsedUrl.hostname).toBe('s3.prod.example.com');
      expect(parsedUrl.port).toBe('8443');
      expect(parsedUrl.host).toBe('s3.prod.example.com:8443');
      expect(parsedUrl.pathname).toBe('/storage/test-bucket/products/cover.png');

      // Recompute SigV4 signature using parsedUrl's exact host and pathname to verify signing matches URL
      const amzDate = parsedUrl.searchParams.get('X-Amz-Date')!;
      const dateStamp = amzDate.substring(0, 8);
      const queryParams: Record<string, string> = {
        'X-Amz-Algorithm': parsedUrl.searchParams.get('X-Amz-Algorithm')!,
        'X-Amz-Credential': parsedUrl.searchParams.get('X-Amz-Credential')!,
        'X-Amz-Date': amzDate,
        'X-Amz-Expires': parsedUrl.searchParams.get('X-Amz-Expires')!,
        'X-Amz-SignedHeaders': parsedUrl.searchParams.get('X-Amz-SignedHeaders')!,
      };
      const canonicalQueryString = Object.keys(queryParams)
        .sort()
        .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(queryParams[k])}`)
        .join('&');
      const canonicalRequest = [
        'GET',
        parsedUrl.pathname,
        canonicalQueryString,
        `host:${parsedUrl.host}\n`,
        'host',
        'UNSIGNED-PAYLOAD',
      ].join('\n');
      const stringToSign = [
        'AWS4-HMAC-SHA256',
        amzDate,
        `${dateStamp}/ap-southeast-1/s3/aws4_request`,
        crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
      ].join('\n');
      const kDate = crypto
        .createHmac('sha256', 'AWS4' + 'test-secret-key')
        .update(dateStamp)
        .digest();
      const kRegion = crypto.createHmac('sha256', kDate).update('ap-southeast-1').digest();
      const kService = crypto.createHmac('sha256', kRegion).update('s3').digest();
      const kSigning = crypto.createHmac('sha256', kService).update('aws4_request').digest();
      const expectedSig = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

      expect(parsedUrl.searchParams.get('X-Amz-Signature')).toBe(expectedSig);
    });

    it('should not duplicate bucket path when publicEndpoint or publicBaseUrl contains bucket suffix', async () => {
      const publicModule = await Test.createTestingModule({
        providers: [
          S3StorageService,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn(() => ({
                ...mockConfig,
                endpoint: 'http://minio:9000',
                publicEndpoint: 'http://localhost:9000/test-bucket',
                publicBaseUrl: 'http://localhost:9000/test-bucket',
              })),
            },
          },
        ],
      }).compile();

      const publicStorage = publicModule.get<S3StorageService>(S3StorageService);
      const result = await publicStorage.generatePresignedDownloadUrl('products/cover.png');

      const parsedUrl = new URL(result.downloadUrl);
      expect(parsedUrl.pathname).toBe('/test-bucket/products/cover.png');
      expect(parsedUrl.pathname).not.toContain('/test-bucket/test-bucket/');
    });

    it('should correctly format path-style URL and include correct Host in signed headers', async () => {
      const objectKey = 'products/shop-xyz/item-123.jpg';
      const result = await service.generatePresignedDownloadUrl(objectKey);

      expect(result.downloadUrl.startsWith('http://localhost:9000/test-bucket/')).toBe(true);
      const parsedUrl = new URL(result.downloadUrl);
      expect(parsedUrl.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    });

    it('should verify signature date and expiration timestamp validity', async () => {
      const nowMs = Date.now();
      const result = await service.generatePresignedDownloadUrl('images/item.png', 600);
      expect(result.expiresAt.getTime()).toBeGreaterThan(nowMs);
      expect(result.expiresAt.getTime()).toBeLessThanOrEqual(nowMs + 600 * 1000 + 1000);

      const parsedUrl = new URL(result.downloadUrl);
      const amzDate = parsedUrl.searchParams.get('X-Amz-Date');
      expect(amzDate).toMatch(/^\d{8}T\d{6}Z$/);
    });
  });

  describe('uploadBuffer', () => {
    it('should send PutObjectCommand with correct parameters', async () => {
      mockSend.mockResolvedValueOnce({});
      const buffer = Buffer.from('test content');
      await service.uploadBuffer('exports/test.csv', buffer, 'text/csv');

      expect(mockSend).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            Bucket: 'test-bucket',
            Key: 'exports/test.csv',
            Body: buffer,
            ContentType: 'text/csv',
          }),
        }),
      );
    });
  });

  describe('deleteObjects', () => {
    it('should return immediately without calling send when keys array is empty', async () => {
      await service.deleteObjects([]);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('should send DeleteObjectsCommand with Quiet: true and clean keys', async () => {
      mockSend.mockResolvedValueOnce({ Deleted: [{ Key: 'products/img1.webp' }] });

      const keys = ['/products/img1.webp', 'products/img2.webp'];
      await service.deleteObjects(keys);

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend).toHaveBeenCalledWith(expect.any(DeleteObjectsCommand));

      const calledCommand = mockSend.mock.calls[0][0];
      expect(calledCommand.input).toEqual({
        Bucket: 'test-bucket',
        Delete: {
          Objects: [{ Key: 'products/img1.webp' }, { Key: 'products/img2.webp' }],
          Quiet: true,
        },
      });
    });

    it('should chunk keys into batches of 1000 if keys exceed 1000', async () => {
      mockSend.mockResolvedValue({ Deleted: [] });

      const totalKeys = 1050;
      const keys = Array.from({ length: totalKeys }, (_, i) => `key-${i}.png`);

      await service.deleteObjects(keys);

      expect(mockSend).toHaveBeenCalledTimes(2);

      const firstBatch = mockSend.mock.calls[0][0];
      expect(firstBatch.input.Delete.Objects.length).toBe(1000);
      expect(firstBatch.input.Delete.Objects[0].Key).toBe('key-0.png');
      expect(firstBatch.input.Delete.Objects[999].Key).toBe('key-999.png');

      const secondBatch = mockSend.mock.calls[1][0];
      expect(secondBatch.input.Delete.Objects.length).toBe(50);
      expect(secondBatch.input.Delete.Objects[0].Key).toBe('key-1000.png');
      expect(secondBatch.input.Delete.Objects[49].Key).toBe('key-1049.png');
    });

    it('should catch error, log warning, and not throw when S3 send fails', async () => {
      mockSend.mockRejectedValueOnce(new Error('S3 Access Denied'));

      await expect(service.deleteObjects(['test-file.jpg'])).resolves.not.toThrow();
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should handle response containing errors without throwing', async () => {
      mockSend.mockResolvedValueOnce({
        Errors: [{ Key: 'test-file.jpg', Code: 'AccessDenied', Message: 'Access Denied' }],
      });

      await expect(service.deleteObjects(['test-file.jpg'])).resolves.not.toThrow();
      expect(mockSend).toHaveBeenCalledTimes(1);
    });
  });

  describe('downloadBuffer', () => {
    it('should download object and concatenate stream chunks into Buffer', async () => {
      const { Readable } = await import('stream');
      const testData = Buffer.from('hello world s3 buffer');
      const stream = new Readable();
      stream.push(testData);
      stream.push(null);

      mockSend.mockResolvedValueOnce({
        Body: stream,
      });

      const result = await service.downloadBuffer('test/key.xlsx');
      expect(result).toEqual(testData);
      expect(mockSend).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            Bucket: 'test-bucket',
            Key: 'test/key.xlsx',
          }),
        }),
      );
    });

    it('should throw error when S3 response body is empty', async () => {
      mockSend.mockResolvedValueOnce({
        Body: null,
      });

      await expect(service.downloadBuffer('test/key.xlsx')).rejects.toThrow(
        'S3 response body is empty',
      );
    });

    it('should reject objectKey with path traversal sequences (".." or "\\")', async () => {
      await expect(service.downloadBuffer('../secret.xlsx')).rejects.toThrow(
        'S3 objectKey contains invalid path traversal sequences',
      );
      await expect(service.downloadBuffer('test\\key.xlsx')).rejects.toThrow(
        'S3 objectKey contains invalid path traversal sequences',
      );
    });

    it('should destroy stream and reject when ContentLength exceeds maxSizeBytes', async () => {
      const { Readable } = await import('stream');
      const stream = new Readable();
      const destroySpy = jest.spyOn(stream, 'destroy');

      mockSend.mockResolvedValueOnce({
        Body: stream,
        ContentLength: 30 * 1024 * 1024, // 30MB > 20MB limit
      });

      await expect(service.downloadBuffer('large.xlsx')).rejects.toThrow(
        'exceeds max size of 20971520 bytes',
      );
      expect(destroySpy).toHaveBeenCalled();
    });

    it('should destroy stream and reject when cumulative stream chunks exceed maxSizeBytes', async () => {
      const { Readable } = await import('stream');
      const stream = new Readable({
        read() {},
      });
      const destroySpy = jest.spyOn(stream, 'destroy');

      mockSend.mockResolvedValueOnce({
        Body: stream,
        ContentLength: undefined, // Content-Length not set
      });

      const promise = service.downloadBuffer('stream-large.xlsx', 100); // 100 bytes limit
      stream.push(Buffer.alloc(60, 'a'));
      stream.push(Buffer.alloc(60, 'b')); // 120 bytes > 100 bytes

      await expect(promise).rejects.toThrow('S3 download exceeded max size of 100 bytes');
      expect(destroySpy).toHaveBeenCalled();
    });
  });

  describe('storageConfig', () => {
    const originalEndpoint = process.env.AWS_S3_ENDPOINT;
    const originalPublicEndpoint = process.env.AWS_S3_PUBLIC_ENDPOINT;

    afterEach(() => {
      if (originalEndpoint === undefined) {
        delete process.env.AWS_S3_ENDPOINT;
      } else {
        process.env.AWS_S3_ENDPOINT = originalEndpoint;
      }
      if (originalPublicEndpoint === undefined) {
        delete process.env.AWS_S3_PUBLIC_ENDPOINT;
      } else {
        process.env.AWS_S3_PUBLIC_ENDPOINT = originalPublicEndpoint;
      }
    });

    it('should read both AWS_S3_ENDPOINT and AWS_S3_PUBLIC_ENDPOINT from env', async () => {
      process.env.AWS_S3_ENDPOINT = 'http://minio:9000';
      process.env.AWS_S3_PUBLIC_ENDPOINT = 'https://media.example.com:8443/s3';

      const { default: storageConfig } = await import('../../config/storage.config');
      const cfg = storageConfig();

      expect(cfg.endpoint).toBe('http://minio:9000');
      expect(cfg.publicEndpoint).toBe('https://media.example.com:8443/s3');
    });

    it('should fallback publicEndpoint to AWS_S3_ENDPOINT when AWS_S3_PUBLIC_ENDPOINT is not set', async () => {
      process.env.AWS_S3_ENDPOINT = 'https://s3.internal.example.com';
      delete process.env.AWS_S3_PUBLIC_ENDPOINT;

      const { default: storageConfig } = await import('../../config/storage.config');
      const cfg = storageConfig();

      expect(cfg.endpoint).toBe('https://s3.internal.example.com');
      expect(cfg.publicEndpoint).toBe('https://s3.internal.example.com');
    });
  });
});
