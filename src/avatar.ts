const MAX_LENGTH = 16 * 1024;
// フロントエンドは必ず96×96に描き直す。小さいファイルでも縦横が大きいと、
// 表示する端末のメモリを使い切らせることができるため、これより大きいものは受け付けない。
const MAX_SIZE_PX = 96;
// 画像の本体より前に来る区切りは、普通は数個(VP8X・ICCP・ALPHなど)。
// 空の区切りを大量に詰めてCPU時間を使わせられないよう、数を抑える。
const MAX_WEBP_CHUNKS = 16;

// SVGはスクリプトを含められるため、WebPとJPEGだけを受け付ける。
const DATA_URL_PATTERN = /^data:image\/(webp|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;

function isAllowedSize(width: number, height: number): boolean {
  return width >= 1 && width <= MAX_SIZE_PX && height >= 1 && height <= MAX_SIZE_PX;
}

function ascii(view: DataView, offset: number): string {
  return String.fromCharCode(...[0, 1, 2, 3].map((i) => view.getUint8(offset + i)));
}

function uint24(view: DataView, offset: number): number {
  return view.getUint16(offset, true) | (view.getUint8(offset + 2) << 16);
}

// https://developers.google.com/speed/webp/docs/riff_container
function isAllowedWebp(view: DataView): boolean {
  if (ascii(view, 0) !== 'RIFF' || ascii(view, 8) !== 'WEBP') {
    return false;
  }

  let offset = 12;
  for (let count = 0; count < MAX_WEBP_CHUNKS; count++) {
    const type = ascii(view, offset);
    const size = view.getUint32(offset + 4, true);
    const data = offset + 8;

    if (type === 'VP8 ') {
      const hasStartCode = uint24(view, data + 3) === 0x2a019d;
      const width = view.getUint16(data + 6, true) & 0x3fff;
      const height = view.getUint16(data + 8, true) & 0x3fff;
      return hasStartCode && isAllowedSize(width, height);
    }
    if (type === 'VP8L') {
      const bits = view.getUint32(data + 1, true);
      return view.getUint8(data) === 0x2f && isAllowedSize((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    // コマ数で負荷を増やせるため、動く画像は受け付けない。
    if (type === 'ANIM' || type === 'ANMF') {
      return false;
    }
    if (type === 'VP8X' && !isAllowedSize(uint24(view, data + 4) + 1, uint24(view, data + 7) + 1)) {
      return false;
    }
    offset = data + size + (size % 2);
  }
  return false;
}

function isAllowedJpeg(view: DataView): boolean {
  if (view.getUint16(0) !== 0xffd8) {
    return false;
  }

  for (let offset = 2; ; ) {
    if (view.getUint8(offset) !== 0xff) {
      return false;
    }
    const marker = view.getUint8(offset + 1);

    // SOF0〜SOF15。同じ範囲にあるDHT(C4)・JPG(C8)・DAC(CC)は縦横を持たない。
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return isAllowedSize(view.getUint16(offset + 7), view.getUint16(offset + 5));
    }
    // 長さを持たない区切り(RST・SOI・EOIなど)や詰め物のFFは、ブラウザと読む位置がずれて
    // 本当の縦横を隠せるため拒否する。縦横が分からないまま画像の本体(SOS)に来たものも拒否する。
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xda) || marker === 0xff) {
      return false;
    }
    offset += 2 + view.getUint16(offset + 2);
  }
}

export function isValidAvatar(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_LENGTH) {
    return false;
  }

  const [, type, base64] = value.match(DATA_URL_PATTERN) ?? [];
  if (base64 === undefined) {
    return false;
  }

  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    // 引き継ぎでは合計1MBほどの画像を1回で確かめる。Uint8Array.from に関数を渡す書き方は
    // 数十倍遅く、WorkersのCPU時間の上限(無料枠は10ms)を超えるため、ループで写す。
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const view = new DataView(bytes.buffer);
    return type === 'webp' ? isAllowedWebp(view) : isAllowedJpeg(view);
  } catch {
    // base64として読めないものと、縦横が分かる前にデータが終わるもの。
    return false;
  }
}
