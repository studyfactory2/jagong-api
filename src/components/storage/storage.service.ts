import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';

// S3 호환 (Cloudflare R2 / 네이버 NCP / AWS S3) — endpoint만 바꾸면 동일 코드.
// 비공개 버킷 + 서명 URL. 키 없으면 stub.
type S3Like = {
  S3Client: new (cfg: unknown) => { send: (cmd: unknown) => Promise<unknown> };
  PutObjectCommand: new (input: unknown) => unknown;
  GetObjectCommand: new (input: unknown) => unknown;
  DeleteObjectCommand: new (input: unknown) => unknown;
};
type Presigner = {
  getSignedUrl: (
    client: unknown,
    command: unknown,
    opts: { expiresIn: number },
  ) => Promise<string>;
};

@Injectable()
export class StorageService {
  private endpoint = process.env.STORAGE_ENDPOINT;
  private region = process.env.STORAGE_REGION ?? 'auto';
  private bucket = process.env.STORAGE_BUCKET;
  private accessKeyId = process.env.STORAGE_ACCESS_KEY;
  private secretAccessKey = process.env.STORAGE_SECRET_KEY;

  private configured(): boolean {
    return !!(
      this.endpoint &&
      this.bucket &&
      this.accessKeyId &&
      this.secretAccessKey
    );
  }

  // 변수 specifier라 SDK 미설치 상태에서도 빌드 OK (런타임에만 로드)
  private async load() {
    const pkg: string = '@aws-sdk/client-s3';
    const s3 = (await import(pkg)) as unknown as S3Like;
    const client = new s3.S3Client({
      region: this.region,
      endpoint: this.endpoint,
      credentials: {
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
      },
      forcePathStyle: true, // R2/NCP 호환
    });
    return { s3, client };
  }

  // 업로드 → 저장 key 반환 (공개 URL 아님)
  public async upload(
    buffer: Buffer,
    contentType: string,
    prefix = 'receipts',
  ): Promise<string> {
    const ext = contentType.includes('png')
      ? 'png'
      : contentType.includes('webp')
        ? 'webp'
        : 'jpg';
    const key = `${prefix}/${randomUUID()}.${ext}`;

    if (!this.configured()) {
      console.log('[Storage STUB] would upload →', key, `${buffer.length}b`);
      return key; // 스텁: 실제 저장 없이 key만
    }

    const { s3, client } = await this.load();
    await client.send(
      new s3.PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
      }),
    );
    return key;
  }

  // 비공개 객체용 단기 서명 URL (기본 5분)
  public async signedUrl(
    key: string | null,
    expiresIn = 300,
  ): Promise<string | null> {
    if (!key) return null;
    if (!this.configured()) {
      console.log('[Storage STUB] signed url →', key);
      return null; // 스텁
    }
    const { s3, client } = await this.load();
    const presignPkg: string = '@aws-sdk/s3-request-presigner';
    const { getSignedUrl } = (await import(presignPkg)) as unknown as Presigner;
    return await getSignedUrl(
      client,
      new s3.GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn },
    );
  }

  public async delete(key: string | null): Promise<void> {
    if (!key) return;
    if (!this.configured()) {
      console.log('[Storage STUB] would delete →', key);
      return;
    }

    const { s3, client } = await this.load();
    await client.send(
      new s3.DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }
}
