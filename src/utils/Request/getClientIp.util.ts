/**
 * @brief Resolves the client IP from request headers using a trusted-proxy chain.
 *
 * @description
 * Shared by the Redis rate limiter and the invite-code attempt limiter so both
 * layers agree on who the caller is. When no trustworthy IP header is present,
 * a stable fingerprint derived from client hints is used instead.
 */

const LOCAL_IPS: string[] = [
  "::1",
  "127.0.0.1",
  "localhost",
  "0:0:0:0:0:0:0:1",
  "::ffff:127.0.0.1",
];

const IPV4_REGEX =
  /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;

const IPV6_REGEX = /^([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}$/;

const PROXY_IP_HEADERS = [
  "cf-connecting-ip", // Cloudflare
  "x-vercel-forwarded-for", // Vercel edge
  "x-real-ip", // Nginx, Apache
  "x-forwarded-for", // Standard proxy header
  "x-client-ip", // Custom headers
] as const;

/**
 * @brief Validates a single header value and strips an optional port.
 */
function getValidIp(ip: string): string | null {
  if (!ip) return null;

  if (LOCAL_IPS.includes(ip.toLowerCase())) return null;

  const cleanIp = ip.split(":")[0];

  if (IPV4_REGEX.test(cleanIp)) return cleanIp;
  if (IPV6_REGEX.test(cleanIp)) return cleanIp;

  return null;
}

function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36).substring(0, 10);
}

function generateFingerprint(headers: Headers): string {
  const components = [
    headers.get("user-agent") || "unknown",
    headers.get("accept-language") || "unknown",
    headers.get("accept-encoding") || "unknown",
    headers.get("sec-ch-ua-platform") || "unknown",
  ];

  const fingerprint = components.join("|");
  return `ip_fingerprint_${simpleHash(fingerprint)}`;
}

/**
 * @brief Returns a normalized client identifier derived from the request headers.
 *
 * @param headers - The incoming request headers.
 * @param trustProxy - When true, trust the standard proxy IP headers. Defaults to true.
 * @returns A lower-cased IP address, or a stable `ip_fingerprint_*` fallback.
 */
export function getClientIpFromHeaders(
  headers: Headers,
  trustProxy = true,
): string {
  if (trustProxy) {
    for (const header of PROXY_IP_HEADERS) {
      const value = headers.get(header);
      if (!value) continue;

      // x-forwarded-for can contain a chain: "client, proxy1, proxy2".
      // The left-most entry can be supplied by the client, so use the
      // right-most valid entry (added by the closest trusted proxy).
      if (header === "x-forwarded-for" || header === "x-vercel-forwarded-for") {
        const ips = value.split(",").map((ip) => ip.trim());
        for (let i = ips.length - 1; i >= 0; i--) {
          const validIp = getValidIp(ips[i]);
          if (validIp) return validIp.toLowerCase();
        }
        continue;
      }

      const validIp = getValidIp(value);
      if (validIp) return validIp.toLowerCase();
    }
  }

  return generateFingerprint(headers);
}
