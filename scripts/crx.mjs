// CRX3 打包与校验，只使用 Node 内置模块。格式见 Chromium 的 components/crx_file/crx3.proto。
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';

/** files：[路径, 内容][]。时间固定为 1980-01-01，相同内容得到相同结果。 */
export function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const [path, data] of files.toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    const name = Buffer.from(path), body = deflateRawSync(data, { level: 9 });
    const meta = Buffer.alloc(26); // 本地文件头与中央目录共用的部分
    meta.writeUInt16LE(20, 0); meta.writeUInt16LE(0x0800, 2); meta.writeUInt16LE(8, 4); meta.writeUInt16LE(0x21, 8);
    meta.writeUInt32LE(crc32(data), 10); meta.writeUInt32LE(body.length, 14); meta.writeUInt32LE(data.length, 18); meta.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), meta, name, body]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), meta, tail, name]));
    parts.push(local);
    offset += local.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(18);
  end.writeUInt16LE(files.length, 4); end.writeUInt16LE(files.length, 6); end.writeUInt32LE(dir.length, 8); end.writeUInt32LE(offset, 12);
  return Buffer.concat([...parts, dir, Buffer.from('PK\x05\x06'), end]);
}

const varint = (n) => { const b = []; for (; n > 127; n = Math.floor(n / 128)) b.push((n % 128) | 128); return Buffer.from([...b, n]); };
const field = (no, data) => Buffer.concat([varint(no * 8 + 2), varint(data.length), data]);
/** 读取 protobuf 中的长度分隔字段。 */
function fields(buf) {
  const out = [];
  let i = 0;
  const num = () => { let v = 0, m = 1, b; do { b = buf[i++]; v += (b & 127) * m; m *= 128; } while (b & 128); return v; };
  while (i < buf.length) { const tag = num(); if (tag % 8 !== 2) throw new Error('CRX 头格式不符'); const n = num(); out.push([Math.floor(tag / 8), buf.subarray(i, i + n)]); i += n; }
  return out;
}
const idBytes = (der) => createHash('sha256').update(der).digest().subarray(0, 16);
const toId = (b) => b.toString('hex').replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
const publicDer = (pem) => createPublicKey(createPrivateKey(pem)).export({ type: 'spki', format: 'der' });
export const extensionId = (pem) => toId(idBytes(publicDer(pem)));

const payload = (signedData, archive) => { const len = Buffer.alloc(4); len.writeUInt32LE(signedData.length); return Buffer.concat([Buffer.from('CRX3 SignedData\0'), len, signedData, archive]); };
export function packCrx(archive, pem) {
  const der = publicDer(pem), signedData = field(1, idBytes(der));
  const signature = sign('sha256', payload(signedData, archive), createPrivateKey(pem));
  const header = Buffer.concat([field(2, Buffer.concat([field(1, der), field(2, signature)])), field(10000, signedData)]);
  const head = Buffer.alloc(12);
  head.write('Cr24'); head.writeUInt32LE(3, 4); head.writeUInt32LE(header.length, 8);
  return Buffer.concat([head, header, archive]);
}
/** 校验签名并返回插件 ID 与压缩包；不通过则报错。 */
export function verifyCrx(crx) {
  if (crx.toString('latin1', 0, 4) !== 'Cr24' || crx.readUInt32LE(4) !== 3) throw new Error('不是 CRX3 文件');
  const end = 12 + crx.readUInt32LE(8), header = fields(crx.subarray(12, end)), archive = crx.subarray(end);
  const signedData = header.find(([n]) => n === 10000)[1], id = fields(signedData)[0][1];
  const ok = header.filter(([n]) => n === 2).some(([, p]) => {
    const [[, der], [, sig]] = fields(p);
    return idBytes(der).equals(id) && verify('sha256', payload(signedData, archive), createPublicKey({ key: der, format: 'der', type: 'spki' }), sig);
  });
  if (!ok) throw new Error('CRX 签名无效');
  return { id: toId(id), archive };
}

const xml = (s) => s.replace(/[&<>'"]/g, (c) => `&#${c.charCodeAt(0)};`);
export const updateXml = ({ id, version, codebase, minChrome }) => `<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='${xml(id)}'>
    <updatecheck codebase='${xml(codebase)}' version='${xml(version)}' prodversionmin='${xml(minChrome)}' />
  </app>
</gupdate>
`;
/** a > b 时为正。 */
export const compareVersions = (a, b) => { const [x, y] = [a, b].map((v) => v.split('.').map(Number)); for (let i = 0; i < 4; i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; } return 0; };
