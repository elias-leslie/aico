import { BlockList, isIP } from 'node:net'

// Node applies IPv4 subnet rules to IPv4-mapped IPv6 addresses as well.
const unicastV6 = new BlockList()
unicastV6.addSubnet('2000::', 3, 'ipv6')
unicastV6.addSubnet('::ffff:0:0', 96, 'ipv6')
const special = new BlockList()
special.addSubnet('0.0.0.0', 8)
special.addSubnet('10.0.0.0', 8)
special.addSubnet('100.64.0.0', 10)
special.addSubnet('127.0.0.0', 8)
special.addSubnet('169.254.0.0', 16)
special.addSubnet('172.16.0.0', 12)
special.addSubnet('192.0.0.0', 24)
special.addSubnet('192.0.2.0', 24)
special.addSubnet('192.88.99.0', 24)
special.addSubnet('192.168.0.0', 16)
special.addSubnet('198.18.0.0', 15)
special.addSubnet('198.51.100.0', 24)
special.addSubnet('203.0.113.0', 24)
special.addSubnet('224.0.0.0', 3) // multicast and reserved
special.addSubnet('2001::', 23, 'ipv6') // IETF protocol assignments, including benchmarks
special.addSubnet('2001:db8::', 32, 'ipv6')
special.addSubnet('2002::', 16, 'ipv6') // 6to4
special.addSubnet('3ffe::', 16, 'ipv6')
special.addSubnet('3fff::', 20, 'ipv6')

export function isGlobalIp(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !special.check(address)
  return (
    family === 6 &&
    !address.includes('%') &&
    unicastV6.check(address, 'ipv6') &&
    !special.check(address, 'ipv6')
  )
}
