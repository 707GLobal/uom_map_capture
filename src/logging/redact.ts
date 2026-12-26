/**
 * 日志脱敏。调用方本来就不应传入敏感字段，这里是最后一道防线。
 */

const SENSITIVE_KEY =
  /(?:token|ticket|cookie|authorization|password|passwd|secret|captcha|smscode|dcode|icode|auth\.json|image|base64|pubusername)/i;
// 这些是布尔/枚举/时间戳等诊断元数据，不是凭据本身；必须保留其值。
const SAFE_METADATA_KEY =
  /^(?:has[A-Za-z0-9_]*(?:Token|Session)|mapAuthorization|(?:session|pub|map)Token(?:Ready|ExpiresAt|TtlSeconds)|authorization(?:State|Status))$/;

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7) return '****';
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
}

export function redactString(value: string): string {
  return value
    .replace(/([?&](?:token|ticket|cookie|authorization|password|secret|smscode|captcha)=)[^&#\s]*/gi, '$1[已隐藏]')
    .replace(/((?:token|ticket|cookie|authorization|password|secret|smscode|captcha)\s*[=:]\s*)(?!\[已隐藏\])[^\s&,;，；"'<>]+/gi, '$1[已隐藏]')
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [已隐藏]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, (phone) => maskPhone(phone))
    .replace(/data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/g, '[图片已隐藏]');
}

export function redactValue(value: unknown, key = ''): unknown {
  if (key && SENSITIVE_KEY.test(key)) {
    if (SAFE_METADATA_KEY.test(key)) return value;
    if (/token/i.test(key)) return value ? '[已配置]' : '[未配置]';
    if (/has|is|ready|expires|ttl|timeout/i.test(key)) return value;
    return '[已隐藏]';
  }
  if (key && /^(phone|phoneNumber|mobile|mobileNum)$/i.test(key)) {
    return typeof value === 'string' ? maskPhone(value) : '[已隐藏]';
  }
  if (typeof value === 'string') return redactString(value).slice(0, 2000);
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => redactValue(item));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v, k);
    }
    return out;
  }
  return value;
}
