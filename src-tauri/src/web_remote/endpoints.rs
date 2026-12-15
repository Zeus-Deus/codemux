use serde::Serialize;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Endpoint {
    pub kind: String,
    pub group: String,
    pub host: String,
    pub port: u16,
    pub url: String,
    pub secure: bool,
    pub recommended: bool,
    pub label: String,
}

const GROUP_THIS_DEVICE: &str = "this_device";
const GROUP_LOCAL_NETWORK: &str = "local_network";
const GROUP_TAILSCALE: &str = "tailscale";
const GROUP_PUBLIC: &str = "public_internet";
const GROUP_OTHER: &str = "other";
/// The from-anywhere iroh transport's group. New to the UI's fixed set; the
/// frontend grouping helper degrades an unrecognised group to `other`, so this
/// never renders blank while the browser side is still catching up.
const GROUP_RELAY: &str = "relay";

/// Build the iroh transport's endpoint entry, surfaced only when relay mode is
/// on. The `host` is the device's `node_id` — the address a browser dials over
/// iroh — and the URL uses an `iroh://` scheme rather than `http://`. Unlike the
/// HTTP endpoints this is an E2E-encrypted, mutually-authenticated QUIC
/// transport (not a browser origin), so it is always `secure`. Appended after
/// [`mark_recommended`] so it never displaces the HTTP "from anywhere" hint.
pub fn iroh_endpoint(node_id: &str) -> Endpoint {
    Endpoint {
        kind: "iroh".to_string(),
        group: GROUP_RELAY.to_string(),
        host: node_id.to_string(),
        port: 0,
        url: format!("iroh://{node_id}"),
        secure: true,
        recommended: false,
        label: "Reach from anywhere (end-to-end encrypted, by node id)".to_string(),
    }
}

fn is_virtual_iface(name: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "docker", "br-", "veth", "virbr", "cni", "flannel", "cali", "kube", "vboxnet", "vmnet",
        "zt", "tailscale",
    ];
    let n = name.to_ascii_lowercase();
    PREFIXES.iter().any(|p| n.starts_with(p))
}

fn is_tailnet_v4(addr: Ipv4Addr) -> bool {
    let o = addr.octets();
    o[0] == 100 && (0x40..=0x7f).contains(&o[1])
}

pub(super) fn is_local_peer(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback()),
    }
}

/// RFC 1918 private IPv4 ranges (plus 169.254/16 link-local, which is still
/// LAN-reachable on the local segment). Excludes the tailnet range (checked
/// earlier). Used to decide *whether* a v4 address is surfaced at all; its
/// display group is refined by `v4.is_private()` vs link-local.
fn is_lan_v4(addr: Ipv4Addr) -> bool {
    addr.is_private() || addr.is_link_local()
}

fn is_global_v4(addr: Ipv4Addr) -> bool {
    let o = addr.octets();
    !(addr.is_private()
        || addr.is_loopback()
        || addr.is_link_local()
        || addr.is_broadcast()
        || addr.is_documentation()
        || addr.is_unspecified()
        || addr.is_multicast()
        || is_tailnet_v4(addr)
        || o[0] == 0
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        || (o[0] == 198 && (o[1] & 0xfe) == 18)
        || o[0] >= 240)
}

fn is_global_v6(addr: Ipv6Addr) -> bool {
    let s = addr.segments();
    let is_v4_mapped = s[0..5].iter().all(|x| *x == 0) && s[5] == 0xffff;
    !(addr.is_loopback()
        || addr.is_unspecified()
        || addr.is_multicast()
        || (s[0] & 0xffc0) == 0xfe80
        || (s[0] & 0xfe00) == 0xfc00
        || (s[0] == 0x2001 && s[1] == 0x0db8)
        || is_v4_mapped)
}

const PUBLIC_LABEL: &str = "Public address (plain HTTP — reachable from the internet)";

fn url_host(host: &str, is_v6: bool) -> String {
    if is_v6 {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

fn make_endpoint(
    kind: &str,
    group: &str,
    host: String,
    port: u16,
    secure: bool,
    label: &str,
    is_v6: bool,
) -> Endpoint {
    let url = format!("http://{}:{}", url_host(&host, is_v6), port);
    Endpoint {
        kind: kind.to_string(),
        group: group.to_string(),
        host,
        port,
        url,
        secure,
        recommended: false,
        label: label.to_string(),
    }
}

pub fn list(port: u16) -> Vec<Endpoint> {
    let mut out: Vec<Endpoint> = Vec::new();

    out.push(make_endpoint(
        "loopback",
        GROUP_THIS_DEVICE,
        "127.0.0.1".to_string(),
        port,
        true,
        "This device only (secure context)",
        false,
    ));

    let tailscale = tailscale_status();
    let tailscale_ips: Vec<IpAddr> = tailscale
        .iter()
        .flat_map(|status| status.ips.iter())
        .filter_map(|ip| ip.parse().ok())
        .collect();

    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        let pairs: Vec<(String, IpAddr)> = ifaces
            .into_iter()
            .map(|i| {
                let ip = i.ip();
                (i.name, ip)
            })
            .collect();
        push_interface_endpoints(&pairs, port, &tailscale_ips, &mut out);
    }

    if let Some(status) = tailscale {
        for ip in status.ips {
            if let Ok(IpAddr::V4(v4)) = ip.parse::<IpAddr>() {
                push_unique(
                    &mut out,
                    make_endpoint(
                        "tailnet",
                        GROUP_TAILSCALE,
                        v4.to_string(),
                        port,
                        false,
                        "Over your tailnet",
                        false,
                    ),
                );
            } else if let Ok(IpAddr::V6(v6)) = ip.parse::<IpAddr>() {
                push_unique(
                    &mut out,
                    make_endpoint(
                        "tailnet",
                        GROUP_TAILSCALE,
                        v6.to_string(),
                        port,
                        false,
                        "Over your tailnet",
                        true,
                    ),
                );
            }
        }
        if let Some(dns) = status.dns_name {
            let host = dns.trim_end_matches('.').to_string();
            if !host.is_empty() {
                push_unique(
                    &mut out,
                    make_endpoint(
                        "magicdns",
                        GROUP_TAILSCALE,
                        host,
                        port,
                        false,
                        "MagicDNS name (enable Tailscale's HTTPS serve for a trusted certificate)",
                        false,
                    ),
                );
            }
        }
    }

    mark_recommended(&mut out);
    out
}

pub fn tailnet_ips() -> Vec<IpAddr> {
    list(0)
        .into_iter()
        .filter(|e| e.kind == "tailnet")
        .filter_map(|e| e.host.parse::<IpAddr>().ok())
        .collect()
}

fn push_interface_endpoints(
    ifaces: &[(String, IpAddr)],
    port: u16,
    tailscale_ips: &[IpAddr],
    out: &mut Vec<Endpoint>,
) {
    for (name, ip) in ifaces {
        if is_virtual_iface(name) {
            continue;
        }
        if ip.is_loopback() {
            continue;
        }
        match ip {
            IpAddr::V4(v4) => {
                if is_tailnet_v4(*v4) {
                    let (kind, group, label) = if tailscale_ips.contains(ip) {
                        ("tailnet", GROUP_TAILSCALE, "Over your tailnet")
                    } else {
                        ("lan", GROUP_OTHER, "Other network address (plain HTTP)")
                    };
                    push_unique(
                        out,
                        make_endpoint(kind, group, v4.to_string(), port, false, label, false),
                    );
                } else if is_lan_v4(*v4) {
                    // RFC1918 is a genuine local-network endpoint; 169.254
                    // link-local is marginal, so it lands in "other".
                    let group = if v4.is_private() {
                        GROUP_LOCAL_NETWORK
                    } else {
                        GROUP_OTHER
                    };
                    push_unique(
                        out,
                        make_endpoint(
                            "lan",
                            group,
                            v4.to_string(),
                            port,
                            false,
                            "Local network (plain HTTP)",
                            false,
                        ),
                    );
                } else if is_global_v4(*v4) {
                    push_unique(
                        out,
                        make_endpoint(
                            "public",
                            GROUP_PUBLIC,
                            v4.to_string(),
                            port,
                            false,
                            PUBLIC_LABEL,
                            false,
                        ),
                    );
                }
            }
            IpAddr::V6(v6) => {
                if (v6.segments()[0] & 0xffc0) == 0xfe80 {
                    continue;
                }
                let (kind, group, label) = if is_global_v6(*v6) {
                    ("public", GROUP_PUBLIC, PUBLIC_LABEL)
                } else {
                    ("lan", GROUP_OTHER, "Other network address (plain HTTP)")
                };
                push_unique(
                    out,
                    make_endpoint(kind, group, v6.to_string(), port, false, label, true),
                );
            }
        }
    }
}

pub(super) fn mark_recommended(out: &mut [Endpoint]) {
    for endpoint in out.iter_mut() {
        endpoint.recommended = false;
    }
    let idx = out
        .iter()
        .position(|e| e.kind == "magicdns")
        .or_else(|| out.iter().position(|e| e.group == GROUP_TAILSCALE))
        .or_else(|| out.iter().position(|e| e.group == GROUP_LOCAL_NETWORK))
        .or_else(|| out.iter().position(|e| e.kind == "public"));
    if let Some(i) = idx {
        out[i].recommended = true;
    }
}

fn push_unique(out: &mut Vec<Endpoint>, ep: Endpoint) {
    if !out.iter().any(|e| e.host == ep.host && e.kind == ep.kind) {
        out.push(ep);
    }
}

struct TailscaleStatus {
    ips: Vec<String>,
    dns_name: Option<String>,
}

/// Locate the Tailscale CLI. The macOS app does not put it on `PATH`, so its
/// bundled binary is the fallback there.
fn tailscale_binary() -> Option<std::path::PathBuf> {
    if let Ok(path) = which::which("tailscale") {
        return Some(path);
    }
    #[cfg(target_os = "macos")]
    {
        let bundled = std::path::PathBuf::from("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    None
}

fn tailscale_status() -> Option<TailscaleStatus> {
    let output = std::process::Command::new(tailscale_binary()?)
        .args(["status", "--json"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    let self_node = value.get("Self")?;
    let ips = self_node
        .get("TailscaleIPs")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let dns_name = self_node
        .get("DNSName")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .filter(|s| !s.is_empty());
    Some(TailscaleStatus { ips, dns_name })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_this_machine_counts_as_a_local_peer() {
        for ip in ["127.0.0.1", "::1", "::ffff:127.0.0.1"] {
            assert!(is_local_peer(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["192.168.1.5", "10.0.0.2", "203.0.113.9", "fe80::1", "100.101.102.103", "fd7a:115c:a1e0::1", "::ffff:192.168.1.5"] {
            assert!(!is_local_peer(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn tailnet_range_detection() {
        assert!(is_tailnet_v4("100.64.0.1".parse().unwrap()));
        assert!(is_tailnet_v4("100.100.100.100".parse().unwrap()));
        assert!(is_tailnet_v4("100.127.255.255".parse().unwrap()));
        assert!(!is_tailnet_v4("100.63.255.255".parse().unwrap()));
        assert!(!is_tailnet_v4("100.128.0.0".parse().unwrap()));
        assert!(!is_tailnet_v4("192.168.1.5".parse().unwrap()));
        assert!(!is_tailnet_v4("8.8.8.8".parse().unwrap()));
    }

    #[test]
    fn lan_range_detection() {
        assert!(is_lan_v4("192.168.1.5".parse().unwrap()));
        assert!(is_lan_v4("10.0.0.7".parse().unwrap()));
        assert!(is_lan_v4("172.16.4.4".parse().unwrap()));
        assert!(!is_lan_v4("8.8.8.8".parse().unwrap()));
    }

    #[test]
    fn global_v4_detection() {
        assert!(is_global_v4("203.0.114.9".parse().unwrap()));
        assert!(is_global_v4("8.8.8.8".parse().unwrap()));
        assert!(is_global_v4("45.79.12.34".parse().unwrap()));
        for special in [
            "192.168.1.5",
            "10.0.0.7",
            "172.16.4.4",
            "127.0.0.1",
            "169.254.5.5",
            "100.100.100.100",
            "0.1.2.3",
            "192.0.0.8",
            "192.0.2.7",
            "198.51.100.7",
            "203.0.113.7",
            "198.19.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "224.0.0.1",
        ] {
            assert!(
                !is_global_v4(special.parse().unwrap()),
                "{special} should not count as a public address"
            );
        }
    }

    #[test]
    fn global_v6_detection() {
        assert!(is_global_v6("2a01:4f8:1c1c:1::1".parse().unwrap()));
        for special in [
            "::1",
            "::",
            "fe80::1",
            "fd00::5",
            "fd7a:115c:a1e0::1",
            "2001:db8::1",
            "ff02::1",
            "::ffff:192.168.1.5",
        ] {
            assert!(
                !is_global_v6(special.parse().unwrap()),
                "{special} should not count as a public address"
            );
        }
    }

    #[test]
    fn public_v4_is_surfaced_and_grouped() {
        let ifaces = vec![("eth0".to_string(), "203.0.114.9".parse().unwrap())];
        let mut out = Vec::new();
        push_interface_endpoints(&ifaces, 4377, &[], &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].kind, "public");
        assert_eq!(out[0].group, GROUP_PUBLIC);
        assert_eq!(out[0].url, "http://203.0.114.9:4377");
        assert!(!out[0].secure, "a public address is still plain HTTP");
        assert!(
            out[0].label.contains("internet"),
            "the label must warn that the address is internet-reachable: {}",
            out[0].label
        );
    }

    #[test]
    fn public_v6_is_grouped_with_public_v4_and_bracketed() {
        let ifaces = vec![
            ("eth0".to_string(), "2a01:4f8:1c1c:1::1".parse().unwrap()),
            ("eth0".to_string(), "fd00::5".parse().unwrap()),
        ];
        let mut out = Vec::new();
        push_interface_endpoints(&ifaces, 4377, &[], &mut out);
        let public = out.iter().find(|e| e.kind == "public").unwrap();
        assert_eq!(public.group, GROUP_PUBLIC);
        assert_eq!(public.url, "http://[2a01:4f8:1c1c:1::1]:4377");
        let ula = out.iter().find(|e| e.host == "fd00::5").unwrap();
        assert_eq!(ula.kind, "lan");
        assert_eq!(ula.group, GROUP_OTHER);
    }

    #[test]
    fn public_addresses_on_virtual_ifaces_are_still_skipped() {
        let ifaces = vec![
            ("docker0".to_string(), "203.0.114.9".parse().unwrap()),
            ("veth1234".to_string(), "8.8.8.8".parse().unwrap()),
            ("tailscale0".to_string(), "2a01:4f8:1c1c:1::1".parse().unwrap()),
            ("eth0".to_string(), "203.0.114.10".parse().unwrap()),
        ];
        let mut out = Vec::new();
        push_interface_endpoints(&ifaces, 4377, &[], &mut out);
        assert_eq!(out.len(), 1, "only the real interface's address survives");
        assert_eq!(out[0].host, "203.0.114.10");
    }

    #[test]
    fn virtual_iface_names_are_detected() {
        for n in [
            "docker0",
            "br-1a2b3c4d",
            "veth9f8e21",
            "virbr0",
            "cni0",
            "flannel.1",
            "cali7c1d2e",
            "kube-ipvs0",
            "vboxnet0",
            "vmnet8",
            "zt5u4d2i8n",
            "tailscale0",
        ] {
            assert!(is_virtual_iface(n), "{n} should be treated as virtual");
        }
        for n in ["eth0", "wlan0", "en0", "enp3s0", "lo", "br0", "bond0"] {
            assert!(!is_virtual_iface(n), "{n} should be treated as real");
        }
    }

    #[test]
    fn docker_and_virtual_ifaces_are_skipped() {
        let ifaces = vec![
            ("docker0".to_string(), "172.17.0.1".parse().unwrap()),
            ("br-1a2b3c4d".to_string(), "172.18.0.1".parse().unwrap()),
            ("veth1234".to_string(), "169.254.10.1".parse().unwrap()),
            ("eth0".to_string(), "192.168.1.50".parse().unwrap()),
        ];
        let mut out = Vec::new();
        push_interface_endpoints(&ifaces, 4377, &[], &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].host, "192.168.1.50");
        assert_eq!(out[0].group, GROUP_LOCAL_NETWORK);
        assert!(
            !out.iter().any(|e| e.host.starts_with("172.")),
            "no Docker 172.x address should be surfaced as a LAN endpoint"
        );
    }

    #[test]
    fn group_assignment_by_address_class() {
        let ifaces = vec![
            ("eth0".to_string(), "192.168.68.58".parse().unwrap()),
            ("eth0".to_string(), "100.119.27.64".parse().unwrap()),
            ("eth0".to_string(), "169.254.5.5".parse().unwrap()),
            ("eth0".to_string(), "fd00::5".parse().unwrap()),
        ];
        let mut out = Vec::new();
        push_interface_endpoints(&ifaces, 4377, &[], &mut out);
        let group_of = |host: &str| {
            out.iter()
                .find(|e| e.host == host)
                .map(|e| e.group.as_str())
        };
        assert_eq!(group_of("192.168.68.58"), Some(GROUP_LOCAL_NETWORK));
        assert_eq!(group_of("100.119.27.64"), Some(GROUP_OTHER));
        assert_eq!(group_of("169.254.5.5"), Some(GROUP_OTHER));
        assert_eq!(group_of("fd00::5"), Some(GROUP_OTHER));
        assert_eq!(
            out.iter().find(|e| e.host == "fd00::5").unwrap().url,
            "http://[fd00::5]:4377"
        );
    }

    #[test]
    fn shared_address_space_is_tailnet_only_when_tailscale_reports_it() {
        let ifaces = vec![
            ("wwan0".to_string(), "100.72.1.9".parse().unwrap()),
            ("utun4".to_string(), "100.64.0.2".parse().unwrap()),
        ];
        let reported: Vec<IpAddr> = vec!["100.64.0.2".parse().unwrap()];
        let mut out = Vec::new();
        push_interface_endpoints(&ifaces, 4377, &reported, &mut out);
        let kind_of = |host: &str| out.iter().find(|e| e.host == host).map(|e| e.kind.as_str());
        assert_eq!(kind_of("100.64.0.2"), Some("tailnet"));
        assert_eq!(kind_of("100.72.1.9"), Some("lan"));
    }

    #[test]
    fn exactly_one_endpoint_is_recommended_by_reachability() {
        let loopback = ("loopback", GROUP_THIS_DEVICE, "127.0.0.1");
        let lan = ("lan", GROUP_LOCAL_NETWORK, "192.168.1.5");
        let tailnet = ("tailnet", GROUP_TAILSCALE, "100.64.0.1");
        let magicdns = ("magicdns", GROUP_TAILSCALE, "box.ts.net");
        let public = ("public", GROUP_PUBLIC, "203.0.114.9");
        let other = ("lan", GROUP_OTHER, "169.254.5.5");
        for (candidates, expected) in [
            (vec![loopback, lan, tailnet, magicdns], Some("box.ts.net")),
            (vec![loopback, lan, tailnet], Some("100.64.0.1")),
            (vec![loopback, lan], Some("192.168.1.5")),
            (vec![loopback], None),
            (vec![loopback, public], Some("203.0.114.9")),
            (vec![loopback, public, tailnet], Some("100.64.0.1")),
            (vec![loopback, public, lan], Some("192.168.1.5")),
            (vec![loopback, other], None),
        ] {
            let mut out: Vec<Endpoint> = candidates
                .iter()
                .map(|(kind, group, host)| {
                    make_endpoint(kind, group, host.to_string(), 4377, *kind == "loopback", "", false)
                })
                .collect();
            mark_recommended(&mut out);
            let recommended: Vec<&str> = out.iter().filter(|e| e.recommended).map(|e| e.host.as_str()).collect();
            assert_eq!(recommended, expected.into_iter().collect::<Vec<_>>(), "{candidates:?}");
        }
    }

    #[test]
    fn public_only_host_yields_a_public_pairing_endpoint_end_to_end() {
        let mut out = vec![make_endpoint(
            "loopback",
            GROUP_THIS_DEVICE,
            "127.0.0.1".into(),
            4377,
            true,
            "This device only (secure context)",
            false,
        )];
        push_interface_endpoints(
            &[("eth0".to_string(), "203.0.114.9".parse().unwrap())],
            4377,
            &[],
            &mut out,
        );
        mark_recommended(&mut out);
        let chosen = out
            .iter()
            .find(|e| e.recommended)
            .or_else(|| out.first())
            .unwrap();
        assert_eq!(chosen.url, "http://203.0.114.9:4377");
    }

    #[test]
    fn list_always_includes_loopback_first_and_secure() {
        let eps = list(4377);
        assert_eq!(eps[0].kind, "loopback");
        assert_eq!(eps[0].group, GROUP_THIS_DEVICE);
        assert!(eps[0].secure, "loopback must be a secure context");
        assert_eq!(eps[0].url, "http://127.0.0.1:4377");
        for ep in eps.iter().filter(|e| e.kind != "loopback") {
            assert!(!ep.secure, "{} should not be secure over HTTP", ep.host);
        }
        assert!(eps.iter().filter(|e| e.recommended).count() <= 1);
    }
}
