'use strict';

/**
 * 纯函数校验模块（不依赖 Electron），便于单元测试。
 * 安全原则：只接受白名单形状的数据，错误信息可直接展示给维护人员。
 */

const PIN_PATTERN = /^\d{6}$/;

function hasControlOrSpace(input) {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}


function isValidIPv4(value) {
  if (typeof value !== 'string') return false;
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function ipToInt(ip) {
  return ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
}

function intToIp(value) {
  const n = value >>> 0;
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function prefixToMask(prefix) {
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  if (prefix === 0) return '0.0.0.0';
  return intToIp((0xffffffff << (32 - prefix)) >>> 0);
}

function maskToPrefix(mask) {
  if (!isValidIPv4(mask)) return null;
  const n = ipToInt(mask) >>> 0;
  let prefix = 0;
  let seenZero = false;
  for (let i = 31; i >= 0; i -= 1) {
    const bit = (n >>> i) & 1;
    if (bit === 1) {
      if (seenZero) return null; // 非连续掩码
      prefix += 1;
    } else {
      seenZero = true;
    }
  }
  return prefix;
}

function isPrivateIPv4(ip) {
  if (!isValidIPv4(ip)) return false;
  const n = ipToInt(ip);
  return (
    (n >= ipToInt('10.0.0.0') && n <= ipToInt('10.255.255.255')) ||
    (n >= ipToInt('172.16.0.0') && n <= ipToInt('172.31.255.255')) ||
    (n >= ipToInt('192.168.0.0') && n <= ipToInt('192.168.255.255'))
  );
}

function sameSubnet(ipA, ipB, prefix) {
  if (!isValidIPv4(ipA) || !isValidIPv4(ipB)) return false;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return ((ipToInt(ipA) & mask) >>> 0) === ((ipToInt(ipB) & mask) >>> 0);
}

function isValidPinFormat(pin) {
  return typeof pin === 'string' && PIN_PATTERN.test(pin);
}

/**
 * 判断两个 http(s) 地址是否属于同一站点。
 * 同源直接通过；额外允许 http <-> https 的标准端口切换（常见于跳转升级）。
 * 用于限制展台页面只能停留在配置的服务器站点内。
 */
function isSameSiteUrl(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    const httpOnly = (u) => u.protocol === 'http:' || u.protocol === 'https:';
    if (!httpOnly(ua) || !httpOnly(ub)) return false;
    if (ua.origin === ub.origin) return true;
    // URL 会把默认端口归一化为空字符串，因此 http://host 与 https://host
    // 在这里端口相同，允许证书升级/跳转；非默认端口必须完全一致。
    return ua.hostname === ub.hostname && ua.port === ub.port;
  } catch {
    return false;
  }
}

/**
 * 只允许 http/https，禁止内嵌用户名密码与空白/控制字符。
 * @returns {{ok: true, url: string} | {ok: false, error: string}}
 */
function validateServerUrl(raw) {
  if (typeof raw !== 'string') return { ok: false, error: '地址必须是字符串' };
  const input = raw.trim();
  if (!input) return { ok: false, error: '地址不能为空' };
  if (input.length > 2048) return { ok: false, error: '地址过长（最多 2048 字符）' };
  if (hasControlOrSpace(input)) {
    return { ok: false, error: '地址不能包含空白或控制字符' };
  }

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return { ok: false, error: '不是合法的 URL' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '只允许 http:// 或 https://' };
  }
  if (!parsed.hostname) return { ok: false, error: '缺少主机名' };
  if (parsed.username || parsed.password) {
    return { ok: false, error: '地址中不能包含用户名或密码' };
  }
  return { ok: true, url: parsed.href };
}

/**
 * 静态网络配置校验：私有 IPv4、网关同网段、非网络/广播地址、DNS 可选。
 * @returns {{ok: true, value: object} | {ok: false, errors: string[]}}
 */
function validateNetworkConfig(input) {
  if (!input || typeof input !== 'object') {
    return { ok: false, errors: ['参数无效'] };
  }
  const mode = input.mode;
  if (mode !== 'dhcp' && mode !== 'static') {
    return { ok: false, errors: ['模式必须是 dhcp 或 static'] };
  }
  if (mode === 'dhcp') {
    return { ok: true, value: { mode: 'dhcp' } };
  }

  const errors = [];
  const ip = typeof input.ip === 'string' ? input.ip.trim() : '';
  const gateway = typeof input.gateway === 'string' ? input.gateway.trim() : '';
  const dns1 = typeof input.dns1 === 'string' ? input.dns1.trim() : '';
  const dns2 = typeof input.dns2 === 'string' ? input.dns2.trim() : '';
  const prefix = Number(input.prefix);

  if (!Number.isInteger(prefix) || prefix < 8 || prefix > 30) {
    errors.push('前缀长度需为 8–30 的整数');
  }
  if (!ip) {
    errors.push('静态模式必须填写 IP 地址');
  } else if (!isValidIPv4(ip)) {
    errors.push('IP 地址格式不正确');
  } else if (!isPrivateIPv4(ip)) {
    errors.push('只允许私有网段（10/8、172.16/12、192.168/16）');
  }

  if (!gateway) {
    errors.push('静态模式必须填写网关');
  } else if (!isValidIPv4(gateway)) {
    errors.push('网关格式不正确');
  } else if (!isPrivateIPv4(gateway)) {
    errors.push('网关必须位于私有网段');
  }

  if (dns1 && !isValidIPv4(dns1)) errors.push('DNS1 格式不正确');
  if (dns2 && !isValidIPv4(dns2)) errors.push('DNS2 格式不正确');
  if (dns1 && dns2 && dns1 === dns2) errors.push('DNS1 与 DNS2 不能相同');

  if (
    isValidIPv4(ip) &&
    Number.isInteger(prefix) &&
    prefix >= 8 &&
    prefix <= 30 &&
    isValidIPv4(gateway)
  ) {
    if (ip === gateway) errors.push('IP 地址不能与网关相同');
    if (!sameSubnet(ip, gateway, prefix)) errors.push('网关必须与 IP 位于同一网段');

    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    const network = (ipToInt(ip) & mask) >>> 0;
    const broadcast = (network | (~mask >>> 0)) >>> 0;
    const ipNum = ipToInt(ip);
    if (ipNum === network) errors.push('IP 不能是网络地址');
    if (ipNum === broadcast) errors.push('IP 不能是广播地址');
  }

  if (errors.length) return { ok: false, errors: [...new Set(errors)] };
  return {
    ok: true,
    value: {
      mode: 'static',
      ip,
      prefix,
      gateway,
      dns1,
      dns2
    }
  };
}

module.exports = {
  isValidIPv4,
  ipToInt,
  intToIp,
  prefixToMask,
  maskToPrefix,
  isPrivateIPv4,
  sameSubnet,
  isValidPinFormat,
  isSameSiteUrl,
  validateServerUrl,
  validateNetworkConfig
};
