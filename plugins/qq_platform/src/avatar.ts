import { open, readdir } from 'node:fs/promises';
import { basename } from 'node:path';
import sharp from 'sharp';
import { resolveLibraryImage } from './normalize.ts';

const imageName = /\.(?:png|jpe?g|gif|webp)$/i;

export async function listAvatarImages(dir: string, offset: number) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const names = entries.filter(entry => entry.isFile() && imageName.test(entry.name))
    .map(entry => entry.name).sort();
  return { files: names.slice(offset, offset + 50), total: names.length,
    next_offset: offset + 50 < names.length ? offset + 50 : null };
}

export async function readAvatarImage(dir: string, name: unknown): Promise<Buffer> {
  if (typeof name !== 'string' || /[\\/:\0]/.test(name) || !imageName.test(name)) throw new Error('请选择目录中的完整图片文件名。');
  const path = resolveLibraryImage(name, [dir]);
  if (!path || basename(path) !== name) throw new Error('在所选目录中找不到这张图片。');
  const handle = await open(path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('头像源文件须为 8 MiB 以内的图片。');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('头像源文件读取不完整。');
      offset += bytesRead;
    }
    return bytes;
  } finally { await handle.close(); }
}

export async function avatarFile(bytes: Uint8Array): Promise<string> {
  const image = sharp(bytes, { animated: false, limitInputPixels: 64 * 1024 * 1024 });
  const { format } = await image.metadata();
  if (!['jpeg', 'png', 'gif', 'webp'].includes(format ?? '')) throw new Error('头像支持 JPEG、PNG、GIF 和 WebP。');
  const jpeg = await image.rotate().resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' }).jpeg({ quality: 92 }).toBuffer();
  return 'base64://' + jpeg.toString('base64');
}
