'use strict';

const os = require('node:os');
const dns = require('node:dns');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const {
  isValidIPv4,
  prefixToMask,
  maskToPrefix,
  isPrivateIPv4
} = require('../lib/validate');

const runFile = promisify(execFile);

function emptyInfo(platform) {
  return {
    platform,
    interfaceName: '',
    connectionName: '',
    ip: '',
    netmask: '',
    prefix: null,
    gateway: '',
    dns: [],
    mode: 'unknown'
  };
}

function systemDns() {
  try {
    return [...new Set(dns.getServers().filter((server) => isValidIPv4(server)))];
  } catch {
    return [];
  }
}

/** nmcli -t 输出会把字段内的冒号转义为 "\:"，这里按转义规则拆分。 */
function splitNmcliLine(line) {
  const parts = [];
  let current = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      current += line[i + 1];
      i += 1;
    } else if (ch === ':') {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function pickPrimaryAddress() {
  const interfaces = os.networkInterfaces();
  let fallback = null;
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses || []) {
      const isV4 = address.family === 'IPv4' || address.family === 4;
      if (!isV4 || address.internal) continue;
      const cidrPrefix = address.cidr ? Number(String(address.cidr).split('/')[1]) : null;
      const candidate = {
        name,
        address: address.address,
        netmask: address.netmask || '',
        prefix: Number.isInteger(cidrPrefix) ? cidrPrefix : maskToPrefix(address.netmask || '')
      };
      if (!fallback) fallback = candidate;
      if (isPrivateIPv4(address.address)) return candidate;
    }
  }
  return fallback;
}

/**
 * 本机网络读取 + 修改。真实修改仅在 dryRun=false 时执行，且所有命令都使用
 * execFile 参数数组（不经过 shell），参数来自严格校验后的配置。
 */
class NetworkService {
  constructor(options = {}) {
    this.platform = options.platform || process.platform;
    this.dryRun = options.dryRun !== false;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.now = options.now || Date.now;
    this.cache = null;
    // Windows 下主程序以普通用户运行，写网络配置交给高权限计划任务。
    this.helper = options.helper || null;
  }

  async run(command, args) {
    const { stdout } = await runFile(command, args, {
      timeout: this.timeoutMs,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8'
    });
    return stdout;
  }

  async getInfo(options = {}) {
    const fresh = options.fresh === true;
    if (!fresh && this.cache && this.now() - this.cache.at < 5000) {
      return this.cache.value;
    }

    let info;
    try {
      if (this.platform === 'win32') info = await this.#windowsInfo();
      else if (this.platform === 'linux') info = await this.#linuxInfo();
      else info = this.#genericInfo();
    } catch (err) {
      info = this.#genericInfo();
      info.error = err.message;
    }

    this.cache = { at: this.now(), value: info };
    return info;
  }

  #genericInfo() {
    const primary = pickPrimaryAddress();
    return {
      ...emptyInfo(this.platform),
      interfaceName: primary ? primary.name : '',
      ip: primary ? primary.address : '',
      netmask: primary ? primary.netmask : '',
      prefix: primary ? primary.prefix : null,
      dns: systemDns()
    };
  }

  #linuxInfo() {
    return this.#linuxInfoAsync();
  }

  async #linuxInfoAsync() {
    const primary = pickPrimaryAddress();
    if (!primary) {
      return { ...emptyInfo(this.platform), dns: systemDns() };
    }

    let gateway = '';
    let interfaceName = primary.name;
    try {
      const route = await this.run('ip', ['-4', 'route', 'show', 'default']);
      const match = route.match(/default\s+via\s+(\S+)\s+dev\s+(\S+)/);
      if (match) {
        gateway = match[1];
        interfaceName = match[2];
      }
    } catch {
      /* 无 ip 命令或路由为空 */
    }

    let mode = 'unknown';
    let connectionName = '';
    try {
      const active = await this.run('nmcli', ['-t', '-f', 'NAME,DEVICE', 'connection', 'show', '--active']);
      for (const line of active.split('\n')) {
        if (!line.includes(':')) continue;
        const [name, device] = splitNmcliLine(line);
        if (device === interfaceName && name && name !== 'lo') {
          connectionName = name;
          break;
        }
      }
      if (connectionName) {
        const method = (await this.run('nmcli', ['-g', 'ipv4.method', 'connection', 'show', connectionName])).trim();
        if (method === 'auto') mode = 'dhcp';
        else if (method === 'manual') mode = 'static';
      }
    } catch {
      /* 无 NetworkManager 时保持 unknown */
    }

    return {
      ...emptyInfo(this.platform),
      interfaceName,
      connectionName,
      ip: primary.address,
      netmask: primary.netmask,
      prefix: primary.prefix,
      gateway,
      dns: systemDns(),
      mode
    };
  }

  async #windowsAlias(ip) {
    const base = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];
    try {
      if (ip && isValidIPv4(ip)) {
        const script = "(Get-NetIPAddress -AddressFamily IPv4 -IPAddress '" + ip + "' -ErrorAction SilentlyContinue | Select-Object -First 1).InterfaceAlias";
        const alias = (await this.run('powershell.exe', [...base, script])).trim();
        if (alias) return alias;
      }
      const fallback = "(Get-NetAdapter | Where-Object { $_.Status -eq 'Up' } | Select-Object -First 1).Name";
      return (await this.run('powershell.exe', [...base, fallback])).trim();
    } catch {
      return '';
    }
  }

  async #windowsInfo() {
    const primary = pickPrimaryAddress();
    let gateway = '';
    try {
      const route = await this.run('route', ['print', '-4']);
      const line = route.split(/\r?\n/).find((row) => /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+/.test(row));
      if (line) {
        const columns = line.trim().split(/\s+/);
        if (isValidIPv4(columns[2])) gateway = columns[2];
      }
    } catch {
      /* route 命令不可用时忽略 */
    }

    const alias = await this.#windowsAlias(primary ? primary.address : '');
    let mode = 'unknown';
    let dnsServers = systemDns();

    if (alias) {
      try {
        const output = await this.run('netsh', ['interface', 'ipv4', 'show', 'config', 'name=' + alias]);
        if (/DHCP enabled:\s+Yes/i.test(output)) mode = 'dhcp';
        else if (/DHCP enabled:\s+No/i.test(output)) mode = 'static';

        if (!gateway) {
          const match = output.match(/Default Gateway:\s+([0-9.]+)/i);
          if (match && isValidIPv4(match[1])) gateway = match[1];
        }

        const parsedDns = [];
        const dnsPattern = /(?:DNS servers configured through DHCP|Statically Configured DNS Servers):\s*([0-9.\s,]+)/gi;
        let dnsMatch;
        while ((dnsMatch = dnsPattern.exec(output))) {
          for (const value of dnsMatch[1].split(/[\s,]+/)) {
            if (isValidIPv4(value)) parsedDns.push(value);
          }
        }
        if (parsedDns.length) dnsServers = [...new Set(parsedDns)];
      } catch {
        /* netsh 读取失败时保留 unknown */
      }
    }

    return {
      ...emptyInfo(this.platform),
      interfaceName: alias || (primary ? primary.name : ''),
      connectionName: alias,
      ip: primary ? primary.address : '',
      netmask: primary ? primary.netmask : '',
      prefix: primary ? primary.prefix : null,
      gateway,
      dns: dnsServers,
      mode
    };
  }

  /**
   * 应用网络配置。dryRun 时只回显目标配置，不执行任何系统命令。
   * @param {{mode: 'dhcp'|'static', ip?: string, prefix?: number, gateway?: string, dns1?: string, dns2?: string}} config
   */
  async apply(config) {
    if (!config || (config.mode !== 'dhcp' && config.mode !== 'static')) {
      throw new Error('无效的网络配置');
    }

    if (this.dryRun) {
      const info = await this.getInfo({ fresh: true }).catch(() => emptyInfo(this.platform));
      return { simulated: true, target: config, interfaceName: info.interfaceName || '' };
    }

    if (this.platform === 'linux') return this.#applyLinux(config);
    if (this.platform === 'win32') {
      if (this.helper && this.helper.enabled) return this.#applyWindowsHelper(config);
      return this.#applyWindows(config);
    }
    throw new Error('暂不支持在 ' + this.platform + ' 上修改网络');
  }

  async #applyWindowsHelper(config) {
    const info = await this.getInfo({ fresh: true });
    const alias = info.connectionName || info.interfaceName;
    if (!alias) throw new Error('无法确定 Windows 网络接口名称');

    const result = await this.helper.call('network.apply', {
      mode: config.mode,
      ip: config.ip || '',
      prefix: config.prefix,
      gateway: config.gateway || '',
      dns1: config.dns1 || '',
      dns2: config.dns2 || '',
      alias
    });

    this.cache = null;
    return {
      applied: config,
      interfaceName: alias,
      viaHelper: true,
      ...result
    };
  }

  async #applyLinux(config) {
    const info = await this.getInfo({ fresh: true });
    const connectionName = info.connectionName;
    if (!connectionName) {
      throw new Error('未找到活动的 NetworkManager 连接（需要安装并使用 nmcli）');
    }

    const args = ['connection', 'modify', connectionName, 'ipv4.method', config.mode === 'static' ? 'manual' : 'auto'];
    if (config.mode === 'static') {
      const dnsList = [config.dns1, config.dns2].filter(Boolean).join(' ');
      args.push(
        'ipv4.addresses', config.ip + '/' + config.prefix,
        'ipv4.gateway', config.gateway,
        'ipv4.dns', dnsList
      );
    } else {
      args.push('ipv4.addresses', '', 'ipv4.gateway', '', 'ipv4.dns', '');
    }

    await this.run('nmcli', args);
    await this.run('nmcli', ['connection', 'up', connectionName]);
    this.cache = null;
    return { applied: config, interfaceName: info.interfaceName, connectionName };
  }

  async #applyWindows(config) {
    const info = await this.getInfo({ fresh: true });
    const alias = info.connectionName || info.interfaceName;
    if (!alias) throw new Error('无法确定 Windows 网络接口名称');

    if (config.mode === 'dhcp') {
      await this.run('netsh', ['interface', 'ipv4', 'set', 'address', 'name=' + alias, 'source=dhcp']);
      await this.run('netsh', ['interface', 'ipv4', 'set', 'dnsservers', 'name=' + alias, 'source=dhcp']);
    } else {
      const mask = prefixToMask(config.prefix);
      await this.run('netsh', [
        'interface', 'ipv4', 'set', 'address',
        'name=' + alias, 'source=static',
        'address=' + config.ip, 'mask=' + mask, 'gateway=' + config.gateway
      ]);
      if (config.dns1) {
        await this.run('netsh', [
          'interface', 'ipv4', 'set', 'dnsservers',
          'name=' + alias, 'source=static', 'address=' + config.dns1,
          'register=primary', 'validate=no'
        ]);
        if (config.dns2) {
          await this.run('netsh', [
            'interface', 'ipv4', 'add', 'dnsservers',
            'name=' + alias, 'address=' + config.dns2, 'index=2', 'validate=no'
          ]);
        }
      }
    }

    this.cache = null;
    return { applied: config, interfaceName: alias };
  }
}

module.exports = { NetworkService, pickPrimaryAddress, splitNmcliLine };
