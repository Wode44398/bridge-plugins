import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Transform, PassThrough } from 'node:stream';
import { toFsPath, yieldLoop } from './utils.mjs';

export const BBAK_MAGIC = Buffer.from('BBAK01', 'ascii');
export const KDF_PARAMS = { name: 'scrypt', N: 16384, r: 8, p: 1, keyLen: 32 };

function deriveKeyAsync(passphrase, saltBuf, params = KDF_PARAMS) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      Buffer.from(String(passphrase), 'utf8'),
      saltBuf,
      params.keyLen || 32,
      { N: params.N || 16384, r: params.r || 8, p: params.p || 1 },
      (err, key) => (err ? reject(err) : resolve(key))
    );
  });
}

function uint32BE(n) {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function uint64BE(n) {
  const b = Buffer.allocUnsafe(8);
  b.writeBigUInt64BE(BigInt(n), 0);
  return b;
}

/**
 * Write a stream of backup entries into a single `.bbackup` file.
 * Entries: [{ archivePath, bucket, relPath, absPath, buffer?, size, mtimeMs, transformed? }]
 * Uses gzip + optional AES-256-GCM (with scrypt KDF), zero third-party deps, constant RAM.
 */
export async function writeBackupArchive({
  outputPath,
  entries,
  mode = 'encrypted',
  passphrase = '',
  manifestSummary = {},
  signal = null,
  onProgress = null,
}) {
  const isEncrypted = mode === 'encrypted';
  if (isEncrypted && (!passphrase || String(passphrase).length < 4)) {
    throw new Error('加密模式需要至少 4 位口令');
  }

  let saltBuf = null;
  let ivBuf = null;
  let keyBuf = null;
  if (isEncrypted) {
    saltBuf = crypto.randomBytes(32);
    ivBuf = crypto.randomBytes(12);
    keyBuf = await deriveKeyAsync(passphrase, saltBuf, KDF_PARAMS);
  }

  const headerObj = {
    format: 'bridge-core-backup',
    version: 1,
    mode: isEncrypted ? 'encrypted' : 'sanitized',
    createdAt: Date.now(),
    compression: 'gzip',
    ...(isEncrypted
      ? {
          kdf: { ...KDF_PARAMS, salt: saltBuf.toString('hex') },
          cipher: { name: 'aes-256-gcm', iv: ivBuf.toString('hex') },
        }
      : {}),
  };

  const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const prefixBuf = Buffer.concat([BBAK_MAGIC, uint32BE(headerBuf.length), headerBuf]);

  const tmpPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.mkdir(toFsPath(path.dirname(outputPath)), { recursive: true });

  const outStream = fs.createWriteStream(toFsPath(tmpPath));
  const fileHash = crypto.createHash('sha256');
  const innerHash = crypto.createHash('sha256');

  const writeRawToFile = (chunk) =>
    new Promise((resolve, reject) => {
      fileHash.update(chunk);
      if (outStream.write(chunk)) resolve();
      else outStream.once('drain', resolve).once('error', reject);
    });

  await writeRawToFile(prefixBuf);

  // Build transform pipeline: plainPass -> gzip -> [cipher] -> hashTap -> outStream (manual end so we append GCM authTag!)
  const plainPass = new PassThrough();
  const gzip = zlib.createGzip({ level: 6 });
  const cipher = isEncrypted ? crypto.createCipheriv('aes-256-gcm', keyBuf, ivBuf) : null;

  const hashTap = new Transform({
    transform(chunk, _enc, cb) {
      fileHash.update(chunk);
      cb(null, chunk);
    },
  });

  const pipePromise = (async () => {
    if (cipher) {
      await pipeline(plainPass, gzip, cipher, hashTap, outStream, { end: false });
    } else {
      await pipeline(plainPass, gzip, hashTap, outStream, { end: false });
    }
  })();

  const writePlain = (buf) =>
    new Promise((resolve, reject) => {
      innerHash.update(buf);
      if (plainPass.write(buf)) resolve();
      else plainPass.once('drain', resolve).once('error', reject);
    });

  let writtenFiles = 0;
  let writtenRawBytes = 0;
  const skipped = [];

  try {
    for (let i = 0; i < entries.length; i++) {
      if (signal?.aborted) throw new Error('备份已取消');
      const ent = entries[i];

      let dataBuf = null;
      let mtimeMs = ent.mtimeMs || Date.now();
      try {
        if (Buffer.isBuffer(ent.buffer)) {
          dataBuf = ent.buffer;
        } else {
          const st = await fsp.stat(toFsPath(ent.absPath));
          mtimeMs = st.mtimeMs || mtimeMs;
          dataBuf = await fsp.readFile(toFsPath(ent.absPath));
        }
      } catch (e) {
        skipped.push({ path: ent.archivePath, error: e?.code || e?.message || '读取失败' });
        continue;
      }

      const entrySha = crypto.createHash('sha256').update(dataBuf).digest('hex');
      const metaObj = {
        path: ent.archivePath,
        bucket: ent.bucket,
        relPath: ent.relPath,
        size: dataBuf.length,
        mtimeMs: Math.round(mtimeMs),
        sha256: entrySha,
        ...(ent.pluginId ? { pluginId: ent.pluginId } : {}),
        ...(ent.transformed ? { transformed: true } : {}),
      };
      const metaBuf = Buffer.from(JSON.stringify(metaObj), 'utf8');

      await writePlain(uint32BE(metaBuf.length));
      await writePlain(metaBuf);
      await writePlain(uint64BE(dataBuf.length));
      if (dataBuf.length > 0) {
        await writePlain(dataBuf);
      }

      writtenFiles++;
      writtenRawBytes += dataBuf.length;

      if (onProgress && (i % 15 === 0 || i === entries.length - 1)) {
        onProgress({
          processedFiles: i + 1,
          totalFiles: entries.length,
          writtenBytes: writtenRawBytes,
          currentPath: ent.archivePath,
        });
      }
      if (i % 20 === 0 || dataBuf.length >= 2 * 1024 * 1024) {
        await yieldLoop();
      }
    }

    // Write end-of-entries sentinel (metaLen = 0) + footer JSON
    const footerObj = {
      fileCount: writtenFiles,
      rawBytes: writtenRawBytes,
      skippedCount: skipped.length,
      summary: manifestSummary,
    };
    const footerBuf = Buffer.from(JSON.stringify(footerObj), 'utf8');
    await writePlain(uint32BE(0));
    await writePlain(uint32BE(footerBuf.length));
    await writePlain(footerBuf);

    plainPass.end();
    await pipePromise;

    if (cipher) {
      const authTag = cipher.getAuthTag();
      await writeRawToFile(authTag);
    }

    await new Promise((resolve, reject) => {
      outStream.end(() => resolve());
      outStream.once('error', reject);
    });

    await fsp.rename(toFsPath(tmpPath), toFsPath(outputPath));
    const finalStat = await fsp.stat(toFsPath(outputPath));

    return {
      outputPath,
      archiveBytes: finalStat.size,
      rawBytes: writtenRawBytes,
      fileCount: writtenFiles,
      skipped,
      fileSha256: fileHash.digest('hex'),
      innerSha256: innerHash.digest('hex'),
      header: headerObj,
    };
  } catch (e) {
    try { plainPass.destroy(); } catch {}
    try { outStream.destroy(); } catch {}
    try { await fsp.rm(toFsPath(tmpPath), { force: true }); } catch {}
    throw e;
  }
}

/**
 * Read only the unencrypted header from a `.bbackup` file.
 */
export async function readBackupHeader(archivePath) {
  const fh = await fsp.open(toFsPath(archivePath), 'r');
  try {
    const stat = await fh.stat();
    if (stat.size < 16) throw new Error('无效的备份文件（体积过小）');
    const pre = Buffer.alloc(10);
    await fh.read(pre, 0, 10, 0);
    if (!pre.subarray(0, 6).equals(BBAK_MAGIC)) {
      throw new Error('文件头不匹配，不是有效的 Bridge 核心备份包（BBAK01）');
    }
    const headerLen = pre.readUInt32BE(6);
    if (headerLen <= 0 || headerLen > 1024 * 1024 || 10 + headerLen > stat.size) {
      throw new Error('备份文件头长度异常');
    }
    const hBuf = Buffer.alloc(headerLen);
    await fh.read(hBuf, 0, headerLen, 10);
    const header = JSON.parse(hBuf.toString('utf8'));
    return {
      header,
      bodyStart: 10 + headerLen,
      fileSize: stat.size,
    };
  } finally {
    await fh.close();
  }
}

/**
 * Streaming reader & verifier for `.bbackup` files.
 * Calls `onEntry(meta, dataBuf)` if provided; always verifies AES-GCM authTag + every file's SHA-256.
 */
export async function readAndVerifyBackupArchive(archivePath, passphrase = '', onEntry = null) {
  const { header, bodyStart, fileSize } = await readBackupHeader(archivePath);
  const isEncrypted = header.mode === 'encrypted';
  let decipher = null;
  let bodyEnd = fileSize;

  if (isEncrypted) {
    if (!passphrase) throw new Error('该备份包已加密，请输入还原口令');
    if (fileSize - bodyStart < 17) throw new Error('加密备份包已截断损坏');
    bodyEnd = fileSize - 16;

    const fh = await fsp.open(toFsPath(archivePath), 'r');
    const authTag = Buffer.alloc(16);
    try {
      await fh.read(authTag, 0, 16, bodyEnd);
    } finally {
      await fh.close();
    }

    const saltBuf = Buffer.from(header.kdf.salt, 'hex');
    const ivBuf = Buffer.from(header.cipher.iv, 'hex');
    const keyBuf = await deriveKeyAsync(passphrase, saltBuf, header.kdf);
    decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, ivBuf);
    decipher.setAuthTag(authTag);
  }

  const rs = fs.createReadStream(toFsPath(archivePath), {
    start: bodyStart,
    end: bodyEnd - 1,
  });
  const gunzip = zlib.createGunzip();

  // Frame parser state machine
  let buf = Buffer.alloc(0);
  let state = 'metaLen';
  let need = 4;
  let currentMeta = null;
  let verifiedFiles = 0;
  let verifiedBytes = 0;
  let footer = null;
  const entriesMeta = [];

  const innerHash = crypto.createHash('sha256');

  const processChunks = async () => {
    while (buf.length >= need) {
      if (state === 'metaLen') {
        const metaLen = buf.readUInt32BE(0);
        buf = buf.subarray(4);
        if (metaLen === 0) {
          state = 'footerLen';
          need = 4;
        } else {
          if (metaLen > 4 * 1024 * 1024) throw new Error('备份包条目头损坏');
          state = 'meta';
          need = metaLen;
        }
      } else if (state === 'meta') {
        currentMeta = JSON.parse(buf.subarray(0, need).toString('utf8'));
        buf = buf.subarray(need);
        state = 'dataLen';
        need = 8;
      } else if (state === 'dataLen') {
        const dataLenBig = buf.readBigUInt64BE(0);
        buf = buf.subarray(8);
        const dataLen = Number(dataLenBig);
        if (!Number.isSafeInteger(dataLen) || dataLen < 0) throw new Error('备份包数据长度异常');
        state = 'data';
        need = dataLen;
      } else if (state === 'data') {
        const dataBuf = need > 0 ? Buffer.from(buf.subarray(0, need)) : Buffer.alloc(0);
        buf = buf.subarray(need);

        const actualSha = crypto.createHash('sha256').update(dataBuf).digest('hex');
        if (currentMeta.sha256 && actualSha !== currentMeta.sha256) {
          throw new Error(`文件校验失败（SHA-256 不一致）：${currentMeta.path}`);
        }
        verifiedFiles++;
        verifiedBytes += dataBuf.length;
        entriesMeta.push(currentMeta);
        if (onEntry) {
          await onEntry(currentMeta, dataBuf);
        }
        currentMeta = null;
        state = 'metaLen';
        need = 4;
        if (verifiedFiles % 25 === 0) await yieldLoop();
      } else if (state === 'footerLen') {
        const fLen = buf.readUInt32BE(0);
        buf = buf.subarray(4);
        if (fLen <= 0 || fLen > 16 * 1024 * 1024) throw new Error('备份包尾注长度异常');
        state = 'footer';
        need = fLen;
      } else if (state === 'footer') {
        footer = JSON.parse(buf.subarray(0, need).toString('utf8'));
        buf = buf.subarray(need);
        state = 'done';
        need = Infinity;
      }
    }
  };

  const sink = new Transform({
    async transform(chunk, _enc, cb) {
      try {
        innerHash.update(chunk);
        buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
        await processChunks();
        cb();
      } catch (err) {
        cb(err);
      }
    },
  });

  try {
    if (decipher) {
      await pipeline(rs, decipher, gunzip, sink);
    } else {
      await pipeline(rs, gunzip, sink);
    }
  } catch (err) {
    const msg = String(err?.message || err);
    if (isEncrypted && /Unsupported state|unable to authenticate|bad decrypt|incorrect header check/i.test(msg)) {
      throw new Error('口令错误或备份包已损坏（AES-256-GCM 认证失败）');
    }
    throw err;
  }

  if (state !== 'done' || !footer) {
    throw new Error('备份包未完整结束，可能已被截断');
  }
  if (footer.fileCount !== verifiedFiles) {
    throw new Error(`文件数量校验失败：期望 ${footer.fileCount}，实际 ${verifiedFiles}`);
  }

  return {
    ok: true,
    header,
    footer,
    verifiedFiles,
    verifiedBytes,
    innerSha256: innerHash.digest('hex'),
    entriesMeta,
  };
}

// ─── Pure-Node Standard PKZIP Builder (UTF-8 filenames, zero deps) ───
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosTimeDate(date) {
  const d = date instanceof Date ? date : new Date();
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const dosDate = (((Math.max(1980, d.getFullYear()) - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Pack an array of `{ name, absPath, compress }` into a standard `.zip` Buffer.
 * Uses STORE for already-compressed `.bbackup` files and DEFLATE for text/scripts.
 */
export async function buildZipFromFiles(fileSpecs) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const spec of fileSpecs) {
    const raw = await fsp.readFile(toFsPath(spec.absPath));
    const st = await fsp.stat(toFsPath(spec.absPath));
    const nameBuf = Buffer.from(String(spec.name).replace(/\\/g, '/'), 'utf8');
    const crc = crc32(raw);
    const useDeflate = spec.compress !== false && raw.length > 64;
    const body = useDeflate ? zlib.deflateRawSync(raw, { level: 6 }) : raw;
    const method = useDeflate ? 8 : 0;
    const { dosTime, dosDate } = dosTimeDate(new Date(st.mtimeMs || Date.now()));

    // Local File Header (30 bytes + name)
    const lfh = Buffer.allocUnsafe(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);        // version needed
    lfh.writeUInt16LE(0x0800, 6);    // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(body.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);        // extra len

    localParts.push(lfh, nameBuf, body);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.allocUnsafe(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);        // version made by
    cdh.writeUInt16LE(20, 6);        // version needed
    cdh.writeUInt16LE(0x0800, 8);    // UTF-8 filename flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(body.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);        // extra len
    cdh.writeUInt16LE(0, 32);        // comment len
    cdh.writeUInt16LE(0, 34);        // disk start
    cdh.writeUInt16LE(0, 36);        // internal attr
    cdh.writeUInt32LE(0, 38);        // external attr
    cdh.writeUInt32LE(offset, 42);   // local header offset

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + body.length;
    await yieldLoop();
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(fileSpecs.length, 8);
  eocd.writeUInt16LE(fileSpecs.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}
