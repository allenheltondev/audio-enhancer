import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { GetObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { RawContentType, UploadRecord, VersionedObjectRef } from "@studio/contracts";

export interface PostPolicyBounds { maximumBytes: number; kmsKeyArn: string; expiresSeconds: number }
export interface PresignedPostResult { url: string; fields: Record<string, string> }
export interface S3Gateway {
  presignPost(upload: UploadRecord, bounds: PostPolicyBounds): Promise<PresignedPostResult>;
  headVersion(upload: UploadRecord): Promise<VersionedObjectRef>;
  downloadVersion(object: VersionedObjectRef, destination: string, maximumBytes: number): Promise<{ byteLength: number; checksumSha256: string }>;
  presignGet(object: VersionedObjectRef, expiresSeconds: number, range?: string): Promise<string>;
}

export class AwsS3Gateway implements S3Gateway {
  constructor(private readonly client = new S3Client({})) {}
  async presignPost(upload: UploadRecord, bounds: PostPolicyBounds): Promise<PresignedPostResult> {
    const checksumBase64 = Buffer.from(upload.declaration.checksumSha256, "hex").toString("base64");
    const tagging = `uploadId=${encodeURIComponent(upload.uploadId)}&retentionClass=media90&expiry=eligible`;
    const fields = {
      key: upload.key, "Content-Type": upload.declaration.contentType,
      "x-amz-checksum-algorithm": "SHA256", "x-amz-checksum-sha256": checksumBase64,
      "x-amz-server-side-encryption": "aws:kms", "x-amz-server-side-encryption-aws-kms-key-id": bounds.kmsKeyArn,
      "x-amz-tagging": tagging,
    };
    const Conditions = [
      ["eq", "$key", upload.key], ["content-length-range", 1, bounds.maximumBytes],
      ["eq", "$Content-Type", upload.declaration.contentType], ["eq", "$x-amz-checksum-algorithm", "SHA256"],
      ["eq", "$x-amz-checksum-sha256", checksumBase64], ["eq", "$x-amz-server-side-encryption", "aws:kms"],
      ["eq", "$x-amz-server-side-encryption-aws-kms-key-id", bounds.kmsKeyArn], ["eq", "$x-amz-tagging", tagging],
    ];
    const signed = await createPresignedPost(this.client, { Bucket: upload.bucket, Key: upload.key, Fields: fields,
      Conditions: Conditions as never, Expires: bounds.expiresSeconds });
    return { url: signed.url, fields: signed.fields };
  }
  async headVersion(upload: UploadRecord): Promise<VersionedObjectRef> {
    const response = await this.client.send(new HeadObjectCommand({ Bucket: upload.bucket, Key: upload.key, ChecksumMode: "ENABLED" }));
    if (response.ContentLength === undefined || response.ContentType === undefined || response.VersionId === undefined || response.ChecksumSHA256 === undefined) {
      throw new Error("UPLOAD_OBJECT_FACTS_INCOMPLETE");
    }
    return { bucket: upload.bucket, key: upload.key, versionId: response.VersionId,
      checksumSha256: Buffer.from(response.ChecksumSHA256, "base64").toString("hex"),
      byteLength: response.ContentLength, contentType: response.ContentType as RawContentType };
  }
  async downloadVersion(object: VersionedObjectRef, destination: string, maximumBytes: number): Promise<{ byteLength: number; checksumSha256: string }> {
    const response = await this.client.send(new GetObjectCommand({ Bucket: object.bucket, Key: object.key, VersionId: object.versionId,
      ChecksumMode: "ENABLED" }));
    if (response.Body === undefined) throw new Error("UPLOAD_OBJECT_BODY_MISSING");
    const hash = createHash("sha256"); let byteLength = 0; const output = createWriteStream(destination, { flags: "wx", mode: 0o600 });
    try {
      for await (const value of response.Body as AsyncIterable<Uint8Array>) {
        const chunk = Buffer.from(value); byteLength += chunk.length;
        if (byteLength > maximumBytes) throw new Error("UPLOAD_OBJECT_TOO_LARGE");
        hash.update(chunk);
        if (!output.write(chunk)) await once(output, "drain");
      }
      output.end(); await once(output, "finish");
      return { byteLength, checksumSha256: hash.digest("hex") };
    } catch (error) { output.destroy(); throw error; }
  }
  async presignGet(object: VersionedObjectRef, expiresSeconds: number, range?: string): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: object.bucket, Key: object.key, VersionId: object.versionId,
      ...(range === undefined ? {} : { Range: range }) }), { expiresIn: expiresSeconds });
  }
}
