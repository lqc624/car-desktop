/**
 * zb21-1（F-P3 编码嗅探）单测——ConsoleDecoder（write/end 同 StringDecoder 接口）
 *
 * 锚点：win32 cmd.exe GBK 错误消息真实字节（.NET cp936 生成，2026-11-30）——
 * 「'ls' 不是内部或外部命令，也不是可运行的程序或批处理文件。」57B。
 * 痛点复现：固定 utf8 解码 = U+FFFD 方块流（2026-11-30 截图 61B 读取面不可辨）。
 * 已知边界（登记）：utf8 lead 挂起后接合法 continuation 形态的 GBK 对（如 E8 B2 BB）
 * 存在编码歧义——嗅探本质不可判定场景，按首判 utf8 落（控制台整段同编码为主流形态）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConsoleDecoder } from '../src/host-core/bashTasks.ts'

/** 「'ls' 不是内部或外部命令，也不是可运行的程序或批处理文件。」GBK（cp936）真实字节 */
const GBK_LS_ERROR = Buffer.from(
  '27 6c 73 27 20 b2 bb ca c7 c4 da b2 bf bb f2 cd e2 b2 bf c3 fc c1 ee a3 ac d2 b2 b2 bb ca c7 bf c9 d4 cb d0 d0 b5 c4 b3 cc d0 f2 bb f2 c5 fa b4 a6 c0 ed ce c4 bc fe a1 a3'.replaceAll(' ', ''),
  'hex',
)
const EXPECTED = `'ls' 不是内部或外部命令，也不是可运行的程序或批处理文件。`

/** 拼接分段 decode 结果（模拟 onChunk 环形缓冲 push + close flush） */
function decodeAll(chunks: Buffer[]): string {
  const d = new ConsoleDecoder()
  let out = ''
  for (const c of chunks) out += d.write(c)
  return out + d.end()
}

test('zb21-1: GBK 错误消息锚——固定 utf8 旧路径必乱码，嗅探后完整中文', () => {
  // 痛点复现：旧固定 utf8 解码 = 方块流（有牙——锚点字节确属 GBK 语义）
  const legacy = new TextDecoder('utf-8').decode(GBK_LS_ERROR)
  assert.ok(legacy.includes('\uFFFD'), '锚点字节按 utf8 必出替换符（痛点存在性）')
  // F-P3：嗅探解码 = 完整中文
  const out = decodeAll([GBK_LS_ERROR])
  assert.equal(out, EXPECTED)
})

test('zb21-1: utf8 中文直通（合法 utf8 语义不变）', () => {
  const s = '目录列表：\nsrc/\ndist/\n完成 exit=0'
  assert.equal(decodeAll([Buffer.from(s, 'utf8')]), s)
})

test('zb21-1: GBK 跨 chunk 不规则拆分（1B/1B/剩余——流式无损）', () => {
  const out = decodeAll([GBK_LS_ERROR.subarray(0, 6), GBK_LS_ERROR.subarray(6, 7), GBK_LS_ERROR.subarray(7)])
  assert.equal(out, EXPECTED)
})

test('zb21-1: utf8 多字节跨 chunk（既有 L-1 语义保持）', () => {
  const s = '输出完成——尾部窗口已脱敏'
  const b = Buffer.from(s, 'utf8')
  const mid = 5 // 切在多字节序列中间
  assert.equal(decodeAll([b.subarray(0, mid), b.subarray(mid)]), s)
})

test('zb21-1: 探测挂起——纯 ASCII 分片不误判，end() flush 全量', () => {
  const d = new ConsoleDecoder()
  const a = d.write(Buffer.from('dir /b > _ls'))
  assert.equal(a, '', 'cap 内挂起返回空串')
  const b = d.write(Buffer.from('.txt 2>&1 & echo done\r\n'))
  assert.equal(b, '', '仍挂起（<4KB）')
  const tail = d.end()
  assert.equal(a + b + tail, 'dir /b > _ls.txt 2>&1 & echo done\r\n')
})

test('zb21-1: 超 sniff cap 强制 utf8 终判（大输出零延迟）', () => {
  const d = new ConsoleDecoder()
  const big = Buffer.alloc(5000, 0x61) // 'a' ×5000
  const out = d.write(big)
  assert.equal(out.length, 5000, '超 cap 即判 utf8 全量吐出')
  assert.equal(out, 'a'.repeat(5000))
})

test('zb21-1: ASCII 前缀 + GBK 混合分片——首判 GBK 后续流式保持', () => {
  const asciiPart = Buffer.from('exit=0 ', 'ascii') // ASCII 区间两编码同义
  const gbkPart = Buffer.from([0xb2, 0xbb, 0x26, 0x0a]) // 「不」+ '&' + '\n'
  const out = decodeAll([asciiPart, gbkPart.subarray(0, 1), gbkPart.subarray(1)])
  assert.ok(out.startsWith('exit=0 '), 'ASCII 前缀无损')
  assert.ok(out.includes('不'), 'GBK 部分解出中文')
  assert.ok(!out.includes('\uFFFD'), '无替换符残留')
})
