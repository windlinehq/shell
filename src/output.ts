import { open } from "node:fs/promises";
import { join } from "node:path";

export async function readOutput(dir: string, offset: number, limit: number, page = false) {
  const file = await open(join(dir, "out.log"), "r").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!file) return { output: "", nextOffset: 0, size: 0 };
  try {
    const { size } = await file.stat();
    const start = Math.min(offset, size);
    const read = async (position: number, count: number) => {
      const buffer = Buffer.allocUnsafe(count);
      const { bytesRead } = await file.read(buffer, 0, count, position);
      return buffer.subarray(0, bytesRead).toString();
    };
    if (page || size - start <= limit) {
      const length = Math.min(size - start, limit);
      return { output: await read(start, length), nextOffset: start + length, size };
    }
    const head = Math.min(2048, Math.floor(limit / 4));
    const tail = limit - head;
    const [headText, tailText] = await Promise.all([read(start, head), read(size - tail, tail)]);
    const output = headText + `\n[… ${size - start - limit} bytes omitted. Use process_log …]\n` + tailText;
    return { output, nextOffset: size, size };
  } finally { await file.close(); }
}
