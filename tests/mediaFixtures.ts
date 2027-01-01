export function wav(bytes: number) {
  const data = Buffer.alloc(44 + bytes)
  data.write('RIFF')
  data.writeUInt32LE(data.length - 8, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(1, 22)
  data.writeUInt32LE(8000, 24)
  data.writeUInt32LE(16000, 28)
  data.writeUInt16LE(2, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(bytes, 40)
  return data
}

// 只模拟 MP4 容器的层级与长度，供扫描、同步和模拟 OBS 测试使用，不含编码视频。
export function mp4(payload: Buffer | string) {
  function box(type: string, data: Buffer) {
    const header = Buffer.alloc(8)
    header.writeUInt32BE(8 + data.length)
    header.write(type, 4)
    return Buffer.concat([header, data])
  }
  return Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\0\0isom')),
    box('moov', box('mvhd', Buffer.alloc(100))),
    box('mdat', Buffer.from(payload))
  ])
}
