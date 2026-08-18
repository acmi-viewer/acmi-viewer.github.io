// Container sniffing for ACMI sources. A recording arrives as plain text, as
// Tacview's .zip.acmi, or gzipped; all three are recognised from the first few
// bytes and pushed through as a byte stream, so nothing is ever unpacked whole.

import { Unzip, UnzipInflate, Gunzip } from "../../vendor/fflate.js";

/**
 * @param {Uint8Array} head first bytes of the stream (>= 4)
 * @param {(bytes:Uint8Array)=>void} onBytes
 * @param {(err:any)=>void} onError
 */
export function makeDecompressor(head, onBytes, onError) {
  const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
  const isGzip = head[0] === 0x1f && head[1] === 0x8b;

  if (isZip) {
    const unzip = new Unzip();
    unzip.register(UnzipInflate);
    let picked = false;
    unzip.onfile = (file) => {
      // A Tacview .zip.acmi holds exactly one text entry; ignore anything else.
      if (picked || /\/$/.test(file.name)) return;
      picked = true;
      file.ondata = (err, data) => {
        if (err) return onError(err);
        if (data && data.length) onBytes(data);
      };
      file.start();
    };
    return { kind: "zip", push: (chunk, final) => unzip.push(chunk, final) };
  }

  if (isGzip) {
    const gunzip = new Gunzip();
    gunzip.ondata = (data) => { if (data && data.length) onBytes(data); };
    return { kind: "gzip", push: (chunk, final) => gunzip.push(chunk, final) };
  }

  return { kind: "text", push: (chunk) => { if (chunk.length) onBytes(chunk); } };
}

/** Async-iterate a ReadableStream as byte chunks. */
export async function* readStream(stream) {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}
