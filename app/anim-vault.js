'use strict';
/**
 * 动画素材保险库（打包时加密 / 运行时内存解密）。
 *
 * 为什么需要：assets/animation* 下的 31 段 webm 是精修素材，直接打进 app.asar 时
 * 任何人用 `asar extract` / 7-Zip 就能拿到原始视频，拿去投喂视频模型或二次分发。
 * 现在打包阶段（scripts/seal-anim.js）会把每个 webm 用 AES-256-GCM 加密成
 * `*.webm.enc` 并删掉明文；运行时宿主（app/host.js）只在内存里解密，再经本地 HTTP
 * 以 video/webm 喂给渲染端，并且禁止 Chromium 把响应落盘缓存。
 *
 * 诚实边界：客户端必须能自己解密，所以密钥必然随程序走。这层保护提高的是
 * 「解包即得 / 随手拖进 AI 工具」的门槛，挡不住录屏、抓帧或有心人的逆向工程。
 *
 * 文件格式：MAGIC(6) + IV(12) + TAG(16) + ciphertext。
 */
const crypto = require('node:crypto');

const MAGIC = Buffer.from('YBENC1', 'utf8');
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + IV_LEN + TAG_LEN;

// 密钥碎片：与运行时/打包脚本共用同一模块，避免密钥以明文常量形式躺在代码里。
// 两段随机数组按索引错位异或后再哈希，派生出 32 字节 AES 密钥。
const SHARD_A = [
  13, 43, 114, 190, 22, 66, 200, 0, 253, 146, 126, 168, 122, 179, 165, 184,
  214, 202, 48, 135, 227, 98, 152, 57, 6, 181, 243, 196, 247, 119, 66, 142,
];
const SHARD_B = [
  150, 213, 62, 21, 199, 46, 139, 31, 49, 45, 35, 223, 116, 207, 9, 144,
  187, 231, 122, 116, 210, 64, 246, 15, 245, 117, 126, 112, 221, 126, 82, 33,
];
const SALT = 'yangbiao-anim-vault:2026-12:9f3a7c1e';

let cachedKey = null;

function vaultKey() {
  if (cachedKey) return cachedKey;
  const raw = Buffer.alloc(32);
  for (let i = 0; i < 32; i += 1) {
    raw[i] = (SHARD_A[i] ^ SHARD_B[(i * 5 + 3) % 32] ^ ((i * 37 + 11) & 0xff)) & 0xff;
  }
  cachedKey = crypto.createHash('sha256').update(SALT, 'utf8').update(raw).digest();
  return cachedKey;
}

/**
 * 加密一段明文（打包脚本用）。
 * @param {Buffer} plain
 * @returns {Buffer}
 */
function encryptBuffer(plain) {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', vaultKey(), iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, iv, tag, body]);
}

/**
 * 解密一个 .enc 文件（宿主运行时用）。格式不对或标签校验失败会抛错。
 * @param {Buffer} blob
 * @returns {Buffer}
 */
function decryptBuffer(blob) {
  if (!Buffer.isBuffer(blob) || blob.length < HEADER_LEN || !blob.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('anim-vault: 不是有效的加密动画文件');
  }
  const iv = blob.subarray(MAGIC.length, MAGIC.length + IV_LEN);
  const tag = blob.subarray(MAGIC.length + IV_LEN, HEADER_LEN);
  const body = blob.subarray(HEADER_LEN);
  const decipher = crypto.createDecipheriv('aes-256-gcm', vaultKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

/** 判断一个 Buffer 是否带保险库文件头（用于打包体检） */
function looksSealed(blob) {
  return Buffer.isBuffer(blob) && blob.length >= HEADER_LEN && blob.subarray(0, MAGIC.length).equals(MAGIC);
}

module.exports = {
  MAGIC,
  encryptBuffer,
  decryptBuffer,
  looksSealed,
};
