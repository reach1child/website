import { NextResponse } from "next/server";
import { dbPool } from "@/lib/auth";
import { cleanCmsText, getCmsActor } from "@/lib/cms";
import sharp from "sharp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const allowed = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_DIMENSION = 8000;
const MAX_PIXELS = 40_000_000;

function readImageDimensions(bytes: Buffer, mime: string): { width: number; height: number } | null {
  if (mime === "image/png") {
    if (bytes.length < 24) return null;
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (mime === "image/gif") {
    if (bytes.length < 10) return null;
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  if (mime === "image/webp") {
    if (bytes.length < 30 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP") return null;
    const chunk = bytes.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
    }
    if (chunk === "VP8 ") {
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L" && bytes.length >= 25) {
      const b1 = bytes[21], b2 = bytes[22], b3 = bytes[23], b4 = bytes[24];
      return { width: 1 + (((b2 & 0x3f) << 8) | b1), height: 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6)) };
    }
    return null;
  }
  if (mime === "image/jpeg") {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 4 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset++; continue; }
      const marker = bytes[offset + 1];
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.length) return null;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) return null;
      if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
        if (length < 7) return null;
        return { height: bytes.readUInt16BE(offset + 3), width: bytes.readUInt16BE(offset + 5) };
      }
      offset += length;
    }
  }
  return null;
}

function matchesSignature(bytes: Buffer, mime: string): boolean {
  if (mime === "image/jpeg") return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === "image/png") return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (mime === "image/gif") return bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6));
  if (mime === "image/webp") return bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  return false;
}

export async function GET(request: Request) {
  const actor = await getCmsActor();
  if (!actor) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  try {
    const folder = new URL(request.url).searchParams.get("folder") || "";
    const values: string[] = [];
    let where = "";
    if (folder) { values.push(folder); where = "WHERE folder=$1"; }
    const result = await dbPool.query(
      "SELECT id,filename,mime_type,byte_size,alt_text,folder,created_at FROM public.cms_media " + where + " ORDER BY created_at DESC LIMIT 300",
      values
    );
    const folders = await dbPool.query("SELECT DISTINCT folder FROM public.cms_media ORDER BY folder");
    return NextResponse.json({ media: result.rows, folders: folders.rows.map(row => row.folder) });
  } catch (error) {
    console.error("CMS media listing failed", error);
    return NextResponse.json({ error: "The media library is unavailable." }, { status: 503 });
  }
}

export async function POST(request: Request) {
  const actor = await getCmsActor();
  if (!actor) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  try {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return NextResponse.json({ error: "Choose an image to upload." }, { status: 400 });
    if (!allowed.has(file.type)) return NextResponse.json({ error: "Use a JPG, PNG, WebP or GIF image." }, { status: 415 });
    if (file.size === 0 || file.size > MAX_BYTES) return NextResponse.json({ error: "Images must be between 1 byte and 4 MB. Resize large photographs before uploading." }, { status: 413 });
    const bytes = Buffer.from(await file.arrayBuffer());
    if (!matchesSignature(bytes, file.type)) return NextResponse.json({ error: "The image content does not match its declared file type." }, { status: 415 });
    const dimensions = readImageDimensions(bytes, file.type);
    if (!dimensions || dimensions.width < 1 || dimensions.height < 1) return NextResponse.json({ error: "This image is incomplete or has invalid dimensions." }, { status: 415 });
    if (dimensions.width > MAX_DIMENSION || dimensions.height > MAX_DIMENSION || dimensions.width * dimensions.height > MAX_PIXELS) {
      return NextResponse.json({ error: "Image dimensions are too large. Use an image no larger than 8,000 pixels per side or 40 megapixels." }, { status: 413 });
    }

    // Decode and re-encode uploads before storage. This strips EXIF and other
    // ancillary metadata and ensures stored bytes are a fresh image encoding.
    let safeBytes: Buffer;
    try {
      const metadata = await sharp(bytes, { animated: file.type === "image/gif", limitInputPixels: MAX_PIXELS }).metadata();
      const pages = metadata.pages ?? 1;
      const pageHeight = metadata.pageHeight ?? metadata.height ?? dimensions.height;
      const totalPixels = (metadata.width ?? dimensions.width) * pageHeight * pages;
      if (pages > 100 || totalPixels > MAX_PIXELS) {
        return NextResponse.json({ error: "Animated images may contain no more than 100 frames or 40 megapixels in total." }, { status: 413 });
      }
      const processor = sharp(bytes, { animated: file.type === "image/gif", limitInputPixels: MAX_PIXELS }).rotate();
      if (file.type === "image/jpeg") safeBytes = await processor.jpeg({ quality: 85, mozjpeg: true }).toBuffer();
      else if (file.type === "image/png") safeBytes = await processor.png({ compressionLevel: 9 }).toBuffer();
      else if (file.type === "image/webp") safeBytes = await processor.webp({ quality: 85 }).toBuffer();
      else safeBytes = await processor.gif().toBuffer();
    } catch {
      return NextResponse.json({ error: "The image could not be safely decoded. Please upload a valid JPG, PNG, WebP or GIF." }, { status: 415 });
    }
    if (safeBytes.length === 0 || safeBytes.length > MAX_BYTES) {
      return NextResponse.json({ error: "The processed image must be no larger than 4 MB." }, { status: 413 });
    }

    const folder = cleanCmsText(form.get("folder"), 80) || "Uncategorised";
    const alt = cleanCmsText(form.get("altText"), 240);
    const filename = file.name.replace(/[\\/\\u0000-\\u001f\\u007f]/g, "").slice(0, 180) || "uploaded-image";
    const result = await dbPool.query(
      "INSERT INTO public.cms_media (filename,mime_type,byte_size,data,alt_text,folder,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id,filename,mime_type,byte_size,alt_text,folder,created_at",
      [filename, file.type, safeBytes.length, safeBytes, alt, folder, actor.email]
    );
    return NextResponse.json({ media: result.rows[0] }, { status: 201 });
  } catch (error) {
    console.error("CMS image upload failed", error);
    return NextResponse.json({ error: "Image upload failed. Please try again." }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  const actor = await getCmsActor();
  if (!actor) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  try {
    const body = await request.json();
    const id = cleanCmsText(body.id, 64);
    const result = await dbPool.query(
      "UPDATE public.cms_media SET alt_text=$2,folder=$3 WHERE id=$1 RETURNING id,filename,mime_type,byte_size,alt_text,folder,created_at",
      [id,cleanCmsText(body.altText,240),cleanCmsText(body.folder,80) || "Uncategorised"]
    );
    if (!result.rowCount) return NextResponse.json({ error: "Image not found." }, { status: 404 });
    return NextResponse.json({ media: result.rows[0] });
  } catch {
    return NextResponse.json({ error: "Unable to update image details." }, { status: 500 });
  }
}
