// IPv6は1人で/64のアドレスをまるごと使えるため、先頭64ビットを1つの相手とみなす。
function ipv6Prefix64(ip: string): string {
  const [head = '', tail] = ip.split('::');
  const headGroups = head === '' ? [] : head.split(':');
  const tailGroups = tail ? tail.split(':') : [];
  const omitted = tail === undefined ? 0 : Math.max(0, 8 - headGroups.length - tailGroups.length);
  const groups = [...headGroups, ...Array<string>(omitted).fill('0'), ...tailGroups];

  const prefix = groups.slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, ''));
  return `${prefix.join(':')}::/64`;
}

export function clientKey(request: Request): string {
  const ip = request.headers.get('CF-Connecting-IP');
  if (!ip) {
    return 'unknown';
  }
  return ip.includes(':') ? ipv6Prefix64(ip) : ip;
}

export async function isRateLimited(request: Request, limiter: RateLimit): Promise<boolean> {
  const { success } = await limiter.limit({ key: clientKey(request) });
  return !success;
}
