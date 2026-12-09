// The Android app sandbox denies Go's net.Interfaces() (the netlink RTM_GETLINK dump) — tailscale's own
// netmon documents it ("Android SDK 30 no longer permits Go's net.Interfaces to work … as Android does to
// app UIDs") and exports netmon.RegisterInterfaceGetter exactly so an app can replace that enumeration.
// The official Android client feeds netmon from the connectivity manager; we have no such system hook, so
// this file feeds netmon from libc's getifaddrs — the C call Java's own NetworkInterface is built on, and
// one app processes are allowed. Same data, allowed door.
//
// Without this, tsnet.Up dies at the first netlink read with EPERM (verified on a real phone, 2026-12-08);
// with it, the join proceeds and the netlink *watch* — which is not fatal — falls back to polling on its
// own (netmon_linux.go).
package main

/*
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/types.h>
#include <sys/socket.h>
#include <sys/ioctl.h>
#include <net/if.h>
#include <ifaddrs.h>
#include <netinet/in.h>
#include <arpa/inet.h>

// Emits, newline-delimited, one record per line (caller frees the result with free()):
//   I <name> <index> <flags> <mtu> <hwaddr-hex-or-dash>   one per interface
//   A <name> <4|6> <dotted-ip> <prefixlen>                one per address
// Empty string (non-NULL, zero length) when there are no interfaces; NULL on getifaddrs failure.
char *ts_ifaddrs_dump(void) {
    struct ifaddrs *ifa0 = NULL, *ifa = NULL;
    if (getifaddrs(&ifa0) != 0) return NULL;
    const size_t cap = (size_t)1 << 20;
    char *out = malloc(cap);
    if (!out) { freeifaddrs(ifa0); return NULL; }
    size_t n = 0;
    int sock = socket(AF_INET, SOCK_DGRAM, 0);
    char seen[64][16];
    int seenCount = 0;

    for (ifa = ifa0; ifa != NULL; ifa = ifa->ifa_next) {
        if (ifa->ifa_name == NULL || ifa->ifa_name[0] == '\0') continue;

        // interface record, once per name
        int emitted = 0;
        for (int i = 0; i < seenCount; i++) if (strcmp(seen[i], ifa->ifa_name) == 0) { emitted = 1; break; }
        if (!emitted && seenCount < 64) {
            int index = 0, flags = 0, mtu = 0;
            char hw[20] = "-";
            if (sock >= 0) {
                struct ifreq ifr;
                memset(&ifr, 0, sizeof ifr);
                strncpy(ifr.ifr_name, ifa->ifa_name, IFNAMSIZ - 1);
                if (ioctl(sock, SIOCGIFFLAGS, &ifr) == 0) flags = ifr.ifr_flags;
                memset(&ifr, 0, sizeof ifr);
                strncpy(ifr.ifr_name, ifa->ifa_name, IFNAMSIZ - 1);
                if (ioctl(sock, SIOCGIFMTU, &ifr) == 0) mtu = ifr.ifr_mtu;
                memset(&ifr, 0, sizeof ifr);
                strncpy(ifr.ifr_name, ifa->ifa_name, IFNAMSIZ - 1);
                if (ioctl(sock, SIOCGIFHWADDR, &ifr) == 0) {
                    const unsigned char *a = (const unsigned char *)ifr.ifr_hwaddr.sa_data;
                    snprintf(hw, sizeof hw, "%02x:%02x:%02x:%02x:%02x:%02x", a[0], a[1], a[2], a[3], a[4], a[5]);
                }
            }
            index = (int)if_nametoindex(ifa->ifa_name);
            int w1 = snprintf(out + n, cap - n, "I %s %d %d %d %s\n", ifa->ifa_name, index, flags, mtu, hw);
            // snprintf returns the length it WOULD have written: on truncation, adding it blindly walks n
            // past the buffer and the next write lands out of bounds. Clamp and stop instead.
            if (w1 < 0 || (size_t)w1 >= cap - n) { n = cap - 1; break; }
            n += (size_t)w1;
            strcpy(seen[seenCount], ifa->ifa_name);
            seenCount++;
        }

        if (ifa->ifa_addr && (ifa->ifa_addr->sa_family == AF_INET || ifa->ifa_addr->sa_family == AF_INET6)) {
            char ip[INET6_ADDRSTRLEN];
            ip[0] = '\0';
            int plen = 0;
            if (ifa->ifa_addr->sa_family == AF_INET) {
                struct sockaddr_in *s4 = (struct sockaddr_in *)ifa->ifa_addr;
                inet_ntop(AF_INET, &s4->sin_addr, ip, sizeof ip);
                plen = 32;
                if (ifa->ifa_netmask) {
                    const unsigned char *mk = (const unsigned char *)&((struct sockaddr_in *)ifa->ifa_netmask)->sin_addr;
                    plen = 0;
                    for (int b = 0; b < 4; b++) for (int bit = 7; bit >= 0; bit--) if (mk[b] & (1 << bit)) plen++;
                }
            } else {
                struct sockaddr_in6 *s6 = (struct sockaddr_in6 *)ifa->ifa_addr;
                inet_ntop(AF_INET6, &s6->sin6_addr, ip, sizeof ip);
                plen = 128;
                if (ifa->ifa_netmask) {
                    const unsigned char *mk = (const unsigned char *)&((struct sockaddr_in6 *)ifa->ifa_netmask)->sin6_addr;
                    plen = 0;
                    for (int b = 0; b < 16; b++) for (int bit = 7; bit >= 0; bit--) if (mk[b] & (1 << bit)) plen++;
                }
            }
            int w2 = snprintf(out + n, cap - n, "A %s %d %s %d\n", ifa->ifa_name,
                              ifa->ifa_addr->sa_family == AF_INET ? 4 : 6, ip, plen);
            if (w2 < 0 || (size_t)w2 >= cap - n) { n = cap - 1; break; }
            n += (size_t)w2;
        }
        if (n + 512 > cap) break; // out of room: stop rather than truncate mid-record
    }
    if (sock >= 0) close(sock);
    freeifaddrs(ifa0);
    out[n] = '\0';
    return out;
}
*/
import "C"

import (
	"errors"
	"net"
	"strings"
	"unsafe"

	"tailscale.com/net/netmon"
)

// registerInterfaceGetter hands netmon the getifaddrs-backed enumeration before tsnet.Up runs, so the
// denied netlink read is never made. Must run before the first Up; idempotent enough (last registration
// wins) and harmless on platforms where net.Interfaces would have worked.
func registerInterfaceGetter() {
	netmon.RegisterInterfaceGetter(func() ([]netmon.Interface, error) {
		dump := C.ts_ifaddrs_dump()
		if dump == nil {
			return nil, errors.New("getifaddrs failed")
		}
		defer C.free(unsafe.Pointer(dump))

		byName := map[string]*netmon.Interface{}
		var order []string
		for _, line := range strings.Split(C.GoString(dump), "\n") {
			f := strings.Fields(line)
			if len(f) < 2 {
				continue
			}
			switch f[0] {
			case "I":
				if len(f) < 6 {
					continue
				}
				var hw net.HardwareAddr
				if f[5] != "-" {
					if b, err := net.ParseMAC(f[5]); err == nil {
						hw = b
					}
				}
				it := &netmon.Interface{Interface: &net.Interface{
					Name:         f[1],
					Index:        atoi(f[2]),
					Flags:        net.Flags(atoi(f[3])),
					MTU:          atoi(f[4]),
					HardwareAddr: hw,
				}}
				byName[f[1]] = it
				order = append(order, f[1])
			case "A":
				if len(f) < 5 {
					continue
				}
				it := byName[f[1]]
				if it == nil {
					continue
				}
				bits := 32
				if f[2] == "6" {
					bits = 128
				}
				ip := net.ParseIP(f[3])
				if ip == nil {
					continue
				}
				plen := atoi(f[4])
				if plen < 0 || plen > bits {
					continue
				}
				m := net.CIDRMask(plen, bits)
				var addr net.Addr = &net.IPNet{IP: ip.Mask(m), Mask: m}
				// AltAddrs only: on the embedded *net.Interface, Addrs is the promoted METHOD, and
				// netmon returns AltAddrs in preference whenever it is non-nil.
				it.AltAddrs = append(it.AltAddrs, addr)
			}
		}
		ret := make([]netmon.Interface, 0, len(order))
		for _, name := range order {
			ret = append(ret, *byName[name])
		}
		return ret, nil
	})
}

func atoi(s string) int {
	n := 0
	neg := false
	for i := 0; i < len(s); i++ {
		if s[i] == '-' {
			neg = true
			continue
		}
		if s[i] < '0' || s[i] > '9' {
			return 0
		}
		n = n*10 + int(s[i]-'0')
	}
	if neg {
		return -n
	}
	return n
}