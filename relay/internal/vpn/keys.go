package vpn

import (
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
)

// MinTokenLength: every key comes from the token, and a recorded handshake lets an attacker test
// guesses offline, so a short one is refused (`openssl rand -hex 24` gives 48 characters).
const MinTokenLength = 24

// CheckToken says why a VPN token can't be used, or nil. The token is also a URL path segment.
func CheckToken(token, relayToken string) error {
	switch {
	case len(token) < MinTokenLength:
		return fmt.Errorf("vpn: the VPN token must be at least %d characters (openssl rand -hex 24)", MinTokenLength)
	case strings.Trim(token, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~-") != "":
		return errors.New("vpn: the VPN token may only hold A-Z a-z 0-9 . _ ~ -")
	case token == relayToken:
		return errors.New("vpn: the VPN token must differ from the relay token")
	}
	return nil
}

// keyPair derives a WireGuard key pair from the token. Nothing is stored: the same token gives the
// same keys, so configs keep working after the relay moves to a new machine.
func keyPair(token, role string) (*ecdh.PrivateKey, error) {
	seed, err := hkdf.Key(sha256.New, []byte(token), nil, "webtor-relay vpn v1 "+role, 32)
	if err != nil {
		return nil, err
	}
	// X25519 clamps the scalar itself; WireGuard shows it clamped, which gives the same public key.
	seed[0] &= 248
	seed[31] = seed[31]&127 | 64
	return ecdh.X25519().NewPrivateKey(seed)
}

func deviceRole(n int) string { return "device " + strconv.Itoa(n) }

// deviceAddrs are the tunnel addresses of device n (1-based).
func deviceAddrs(n int) (v4, v6 netip.Addr) {
	return netip.AddrFrom4([4]byte{10, 86, 0, byte(n + 1)}),
		netip.AddrFrom16([16]byte{0xfd, 0x86, 0x77, 0x65, 0x62, 0x74, 0x6f, 0x72, 15: byte(n + 1)})
}

// deviceConfig is the wg-quick file of one device, for the WireGuard apps.
func deviceConfig(token string, n int, endpointHost string, port int, dns string) (string, error) {
	server, err := keyPair(token, "server")
	if err != nil {
		return "", err
	}
	dev, err := keyPair(token, deviceRole(n))
	if err != nil {
		return "", err
	}
	v4, v6 := deviceAddrs(n)
	b64 := base64.StdEncoding.EncodeToString
	return fmt.Sprintf(`[Interface]
PrivateKey = %s
Address = %s/32, %s/128
DNS = %s
MTU = %d

[Peer]
PublicKey = %s
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = %s
PersistentKeepalive = 25
`, b64(dev.Bytes()), v4, v6, dns, mtu, b64(server.PublicKey().Bytes()),
		net.JoinHostPort(endpointHost, strconv.Itoa(port))), nil
}

// uapiConfig configures the server's side: its key, port and every device as a peer.
func uapiConfig(token string, port int) (string, error) {
	server, err := keyPair(token, "server")
	if err != nil {
		return "", err
	}
	var b strings.Builder
	fmt.Fprintf(&b, "private_key=%s\nlisten_port=%d\nreplace_peers=true\n", hex.EncodeToString(server.Bytes()), port)
	for n := 1; n <= Devices; n++ {
		dev, err := keyPair(token, deviceRole(n))
		if err != nil {
			return "", err
		}
		v4, v6 := deviceAddrs(n)
		fmt.Fprintf(&b, "public_key=%s\nallowed_ip=%s/32\nallowed_ip=%s/128\n", hex.EncodeToString(dev.PublicKey().Bytes()), v4, v6)
	}
	return b.String(), nil
}
