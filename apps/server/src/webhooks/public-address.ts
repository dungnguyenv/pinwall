import { BlockList, isIP } from 'node:net';

/** What IANA's special-purpose registry and RFC 1918 keep off the public IPv4 internet. */
const IPV4_BLOCKED: readonly [string, number][] = [
  ['0.0.0.0', 8], // this network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // shared, carrier-grade NAT; also cluster and VPN addresses
  ['127.0.0.0', 8], // loopback
  ['168.63.129.16', 32], // Azure's own services, inside every virtual machine there
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relays
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarks
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
];

/** The parts of 2000::/3, the only global unicast range, that are not plain public addresses. */
const IPV6_BLOCKED: readonly [string, number][] = [
  ['2001::', 23], // protocol assignments, Teredo included
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4: carries an IPv4 address, perhaps a private one
  ['3fff::', 20], // documentation
];

const blocked4 = new BlockList();
for (const [net, prefix] of IPV4_BLOCKED) blocked4.addSubnet(net, prefix, 'ipv4');

const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const blocked6 = new BlockList();
for (const [net, prefix] of IPV6_BLOCKED) blocked6.addSubnet(net, prefix, 'ipv6');

/**
 * Whether `address` is an ordinary address on the public internet. In IPv6 that is an allow list,
 * so IPv4-mapped (`::ffff:`), NAT64 (`64:ff9b::`), unique local and link-local addresses are all
 * refused without being named. Text that is not an address is not public.
 */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !blocked4.check(address, 'ipv4');
    case 6:
      return global6.check(address, 'ipv6') && !blocked6.check(address, 'ipv6');
    default:
      return false;
  }
}
