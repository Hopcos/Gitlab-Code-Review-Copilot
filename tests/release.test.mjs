import { generateKeyPairSync } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { compareVersions, extensionId, packCrx, updateXml, verifyCrx, zip } from '../scripts/crx.mjs';

const key = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
describe('安装包', () => {
  const pem = key(), files = [['b/中文.txt', Buffer.from('内容')], ['a.json', Buffer.from('{}')]];
  it('签名可校验，ID 由私钥决定', () => {
    const z = zip(files), r = verifyCrx(packCrx(z, pem));
    expect(r.id).toBe(extensionId(pem));
    expect(r.id).toMatch(/^[a-p]{32}$/);
    expect(r.archive.equals(z)).toBe(true);
    expect(extensionId(key())).not.toBe(r.id);
  });
  it('内容被改动后校验失败', () => {
    const crx = packCrx(zip(files), pem);
    crx[crx.length - 30] ^= 1;
    expect(() => verifyCrx(crx)).toThrow('签名无效');
    expect(() => verifyCrx(Buffer.from('PK\x03\x04 not a crx'))).toThrow('不是 CRX3');
  });
  it('压缩包内容正确且可重复生成', () => {
    const z = zip(files), n = z.readUInt16LE(26);
    expect(z.toString('utf8', 30, 30 + n)).toBe('a.json');
    expect(inflateRawSync(z.subarray(30 + n, 30 + n + z.readUInt32LE(18))).toString()).toBe('{}');
    expect(zip(files.toReversed()).equals(z)).toBe(true);
  });
  it('升级清单转义特殊字符', () => expect(updateXml({ id: 'x', version: '1.0', codebase: "http://h/a'&b", minChrome: '123' })).toContain("codebase='http://h/a&#39;&#38;b' version='1.0' prodversionmin='123'"));
  it('按数字比较版本', () => { expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0); expect(compareVersions('1.0', '1.0.0')).toBe(0); expect(compareVersions('0.4.1', '0.5')).toBeLessThan(0); });
});
